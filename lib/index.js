import { JsonRpcLineTransport } from "@deepseek-ai/dsh-sdk-protocol";
import { createSystemMessage } from "@deepseek-ai/dsh-llm";
import { WirePlusServer } from "./server.js";

/** Plain text of one system message (system prompts are text-only). */
function systemText(message) {
  return (message?.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}

/**
 * Drop prompt updates appended after the leading system node. A route switch
 * re-baselines the leading prompt, but the projection skips that when the
 * latest surviving node already holds the same rendered text -- exactly the
 * case after switching back to a model that was appended earlier. Emptying
 * the later nodes makes the (possibly stale) head the latest again, so the
 * series start replaces it with the current model's prompt.
 */
function clearStaleSystemNodes(session, turn, step) {
  const nodes = [];
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq);
    if (event?.type !== "system/message") continue;
    nodes.push({ seq, text: systemText(event.data.message) });
  }
  for (const node of nodes.slice(1)) {
    if (node.text === "") continue;
    session.append("system/message", {
      turn,
      step,
      message: createSystemMessage(""),
    }, {
      surfaceOp: { op: "replace", startSeq: node.seq, endSeq: node.seq },
      sourceEventSeqs: [node.seq],
    });
  }
}

/**
 * Cordis plugin form of WirePlusServer. The wiring mirrors the stock
 * sdk-jsonrpc-server plugin: same stdio transport, same lifecycle, same
 * shutdown semantics — only the server class differs. Stdout is reserved
 * for protocol frames.
 *
 * @module ndsh-dsh-wire-plus
 */
const name = "ndsh-wire-plus";
const inject = ["agents", "workingDirectory"];

function apply(ctx, config = {}) {
  const rootFiber = ctx.root.fiber;
  const input = config.input ?? process.stdin;
  const output = config.output ?? process.stdout;
  const exit = config.exit ?? ((code) => {
    process.exit(code);
  });
  const transport = new JsonRpcLineTransport(input, output);
  const server = new WirePlusServer(ctx, transport, config);
  // Route changes must re-baseline the leading system prompt: the model name
  // is interpolated into it, and in-history routes otherwise only append a
  // later update, leaving the old model name at the top of the request.
  ctx.on("agent/pre-step", async (payload, next) => {
    const pending = server.seriesRestarts.has(payload.agent);
    if (pending) {
      try {
        clearStaleSystemNodes(payload.agent.session, payload.turn, payload.step);
      } catch {
        // Never fail a step over prompt-surface cleanup; the series flag
        // below still re-baselines the leading prompt in the common case.
      }
    }
    const decision = await next();
    if (decision?.kind === "enter" && pending) {
      server.consumeSeriesRestart(payload.agent);
      return { ...decision, startsRequestSeries: true };
    }
    return decision;
  });
  ctx.provide("sdkSessionActivation", { ready: true });
  let exitTask;
  const disposeAndExit = () => {
    exitTask ??= (async () => {
      await Promise.allSettled([Promise.resolve().then(() => transport.flush())]);
      await Promise.allSettled([Promise.resolve().then(() => rootFiber.dispose())]);
      exit(0);
    })();
    return exitTask;
  };
  transport.onRequest(async (method, params) => {
    if (method === "initialize") await ctx.get("loader")?.await();
    const result = await server.handleRequest(method, params);
    if (method === "shutdown") setImmediate(() => {
      disposeAndExit();
    });
    return result;
  });
  ctx.effect(() => {
    transport.start();
    return async () => {
      await server.shutdown();
      transport.close();
    };
  }, "jsonrpc.serve");
}

export { WirePlusServer, apply, inject, name };
