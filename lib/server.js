import { HarnessSdkJsonRpcServer } from "@deepseek-ai/dsh-sdk-jsonrpc-server";
import { SessionSeq } from "@deepseek-ai/dsh-session";
import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";

/**
 * The stock SDK server plus the wire methods it lacks. Everything not
 * handled here falls through to the stock implementation unchanged.
 *
 * v0.4: session/cancel, session/history, session/grant-writable-root,
 * session/set_model.
 */
export class WirePlusServer extends HarnessSdkJsonRpcServer {
  async handleRequest(method, params) {
    if (method === "session/cancel") {
      return this.cancelSession(params);
    }
    if (method === "session/history") {
      return this.history(params);
    }
    if (method === "session/grant-writable-root") {
      return this.grantWritableRoot(params);
    }
    if (method === "session/set_model") {
      return this.setModel(params);
    }
    return super.handleRequest(method, params);
  }

  /**
   * Abort the active turn of one session. Mirrors the stock server's
   * param-validation style: TypeError on bad params, Error on unknown state.
   * @param {{ sessionId?: unknown }} params
   */
  async cancelSession(params) {
    const sessionId = params?.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new TypeError("session/cancel requires a non-empty sessionId string");
    }
    const rec = this.sessions.get(sessionId);
    if (!rec) {
      throw new Error(`session/cancel: unknown session "${sessionId}"`);
    }
    // AgentCancelCause { kind: "user" }: a caller-initiated interrupt. The
    // turn settles as turn/end with a cancel reason on the wire.
    rec.handle.agent.cancel({ kind: "user" });
    return {};
  }

  /**
   * Read a session's durable event log, paged. Clients rebuild their
   * transcript by replaying these through their own projection.
   * @param {{ sessionId?: unknown, offset?: unknown, limit?: unknown }} params
   */
  async history(params) {
    const sessionId = params?.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new TypeError("session/history requires a non-empty sessionId string");
    }
    const rec = this.sessions.get(sessionId);
    if (!rec) {
      throw new Error(`session/history: unknown session "${sessionId}"`);
    }
    const session = rec.handle.agent.session;
    const offset = typeof params?.offset === "number" && params.offset >= 0 ? params.offset : 0;
    const limit = typeof params?.limit === "number" && params.limit > 0 ? params.limit : 500;
    const total = Number(session.seq);
    const events = [];
    for (let seq = offset; seq < Math.min(total, offset + limit); seq++) {
      events.push(session.eventAt(SessionSeq(seq)));
    }
    return { events, total };
  }

  /**
   * Grant one session write access under a directory, in addition to its
   * (immutable) header cwd — for clients that move a session's working
   * directory with session/working-directory/set. Grants are runtime-only
   * per the sandbox contract; callers re-register after resume.
   * @param {{ sessionId?: unknown, directory?: unknown }} params
   */
  async grantWritableRoot(params) {
    const sessionId = params?.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new TypeError("session/grant-writable-root requires a non-empty sessionId string");
    }
    const directory = params?.directory;
    if (typeof directory !== "string" || !directory.startsWith("/")) {
      throw new TypeError("session/grant-writable-root requires an absolute directory path");
    }
    const rec = this.sessions.get(sessionId);
    if (!rec) {
      throw new Error(`session/grant-writable-root: unknown session "${sessionId}"`);
    }
    const policy = this.ctx.get("sandboxPolicy");
    if (!policy) {
      throw new Error("session/grant-writable-root: sandbox policy service unavailable");
    }
    // The disposer intentionally dropped: the registration lives for the
    // plugin's lifetime (runtime lifetime), per session.
    policy.registerWritableRoot(rec.handle.agent.session, directory);
    return {};
  }

  /**
   * Switch the runtime route live: validate the new route, update the
   * server defaults so future sessions use it, then re-select on every live
   * agent (harness accessors apply to future steps; a running turn finishes
   * on the old route). Clients should keep their restart-based fallback for
   * stock runtimes.
   * @param {{ provider?: unknown, model?: unknown, reasoningEffort?: unknown }} params
   */
  async setModel(params) {
    const provider = params?.provider;
    const model = params?.model;
    if (typeof provider !== "string" || provider.length === 0 || typeof model !== "string" || model.length === 0) {
      throw new TypeError("session/set_model requires non-empty provider and model strings");
    }
    if (!this.initialized) throw new Error("SDK server is not initialized");
    const reasoningEffort =
      typeof params?.reasoningEffort === "string" && params.reasoningEffort.length > 0
        ? ReasoningEffortId(params.reasoningEffort)
        : undefined;
    // Validate the route resolves before committing anything.
    await this.ctx.get("llm").resolveCallConfig({
      provider,
      model,
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
    });
    this.provider = provider;
    this.model = model;
    this.reasoningEffort = reasoningEffort;
    const selection = {
      provider,
      model,
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
    };
    for (const rec of this.sessions.values()) {
      rec.handle.agent.model.select(selection);
    }
    return {};
  }
}
