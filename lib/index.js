import { JsonRpcLineTransport } from "@deepseek-ai/dsh-sdk-protocol";
import { WirePlusServer } from "./server.js";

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
  // This only sets the in-memory series flag -- the projection itself does
  // the rewrite with valid turn/step events. Do not append prompt-surface
  // replacements here: pre-step runs before step/start, and a system/message
  // written there makes the persisted log fail validation on the next resume.
  ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next();
    if (decision?.kind === "enter" && server.consumeSeriesRestart(payload.agent)) {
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
