import { HarnessSdkJsonRpcServer } from "@deepseek-ai/dsh-sdk-jsonrpc-server";
import { SessionSeq } from "@deepseek-ai/dsh-session";
import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";

/** Advertised extension version and features, read by clients at initialize. */
export const VERSION = "0.5.5";
export const FEATURES = [
  "session/cancel",
  "session/history",
  "session/grant-writable-root",
  "session/set_model",
  "session/set_model#session",
  "session/set_default_model",
  "session/query#route",
  "session/set_permission",
  "session/permission_catalog",
  "session/set_approval",
];

/**
 * The stock SDK server plus the wire methods it lacks. Everything not
 * handled here falls through to the stock implementation unchanged.
 *
 * v0.5: session/cancel, session/history, session/grant-writable-root,
 * session/set_model (runtime-wide or per-session), session/set_default_model,
 * and per-session routes on the first session/query.
 */
export class WirePlusServer extends HarnessSdkJsonRpcServer {
  /**
   * Agents whose next accepted pre-step must start a new request series.
   * A route change leaves the session's FIRST system message holding the
   * old model name; in-history routes only append updates, so the model can
   * still read the stale leading prompt. A series start re-baselines that
   * first system node with the new model.
   * @type {WeakSet<object>}
   */
  seriesRestarts = new WeakSet();

  /** @param {object} agent */
  markSeriesRestart(agent) {
    this.seriesRestarts.add(agent);
  }

  /**
   * Consume the pending restart for one agent (first accepted step wins).
   * @param {object} agent
   * @returns {boolean}
   */
  consumeSeriesRestart(agent) {
    if (!this.seriesRestarts.has(agent)) return false;
    this.seriesRestarts.delete(agent);
    return true;
  }

  /**
   * Handshake plus the extension marker. Clients fall back to stock
   * behavior when the marker is absent (or lacks a feature).
   * @param {object} params
   */
  async initialize(params) {
    const result = await super.initialize(params);
    return { ...result, ndshWirePlus: { version: VERSION, features: [...FEATURES] } };
  }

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
    if (method === "session/set_default_model") {
      return this.setDefaultModel(params);
    }
    if (method === "session/set_permission") {
      return this.setPermission(params);
    }
    if (method === "session/permission_catalog") {
      return this.permissionCatalog(params);
    }
    if (method === "session/set_approval") {
      return this.setApproval(params);
    }
    if (method === "session/query") {
      return this.queryWithRoute(params);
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
   * Route-aware session/query: a client that chose a route before the first
   * prompt sends provider/model/reasoningEffort alongside it. The stock
   * handler rejects unknown keys, so the selection is applied to the
   * (newly opened) session here and the query forwarded unchanged.
   * @param {{ sessionId?: unknown, contentBlocks?: unknown, provider?: unknown, model?: unknown, reasoningEffort?: unknown }} params
   */
  async queryWithRoute(params) {
    // Plain queries go straight through: only clients that already hold a
    // per-session route add the extra fields.
    if (params?.provider === undefined && params?.model === undefined && params?.reasoningEffort === undefined) {
      return super.handleRequest("session/query", params);
    }
    const provider = params?.provider;
    const model = params?.model;
    if (typeof provider !== "string" || provider.length === 0 || typeof model !== "string" || model.length === 0) {
      throw new TypeError("session/query route requires non-empty provider and model strings");
    }
    const sessionId = params?.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new TypeError("session/query route requires a non-empty sessionId string");
    }
    if (!this.initialized) throw new Error("SDK server is not initialized");
    const reasoningEffort =
      typeof params?.reasoningEffort === "string" && params.reasoningEffort.length > 0
        ? ReasoningEffortId(params.reasoningEffort)
        : undefined;
    const selection = {
      provider,
      model,
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
    };
    // Resolve before opening anything so a bad route fails the request
    // without creating a session.
    await this.ctx.get("llm").resolveCallConfig(selection);
    const rec = await this.getOrCreateSession(sessionId);
    const previous = rec.handle.agent.model.current();
    rec.handle.agent.model.select(selection);
    // A route that actually changed must also refresh the leading system
    // prompt (the model name is interpolated there). Same-route prompts and
    // effort-only changes are the normal path and must not churn the request
    // series. A brand-new session has no leading prompt yet.
    if (previous && (previous.provider !== selection.provider || previous.model !== selection.model)) {
      this.markSeriesRestart(rec.handle.agent);
    }
    return super.handleRequest("session/query", {
      sessionId,
      contentBlocks: params.contentBlocks,
    });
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
   * Read the deployment's permission-preset catalog, plus the session's
   * current preset when `sessionId` names a live session. The catalog is
   * process-level; a missing session only omits `current`.
   * @param {{ sessionId?: unknown }} params
   */
  async permissionCatalog(params) {
    const presets = this.ctx.get("permissionPresets");
    if (!presets) {
      throw new Error("session/permission_catalog: permission presets service unavailable");
    }
    const catalog = presets.catalog();
    let current = null;
    const sessionId = params?.sessionId;
    if (typeof sessionId === "string" && sessionId.length > 0) {
      const rec = this.sessions.get(sessionId);
      if (rec) current = presets.current(rec.handle.agent.session);
    }
    return { ...catalog, current };
  }

  /**
   * Switch one session's permission preset (sandbox mode + approval policy)
   * through the harness's preset service. The service appends the
   * permission/preset, sandbox/mode, and approval/policy events, so clients
   * observe the switch through the normal session stream.
   * @param {{ sessionId?: unknown, preset?: unknown }} params
   */
  async setPermission(params) {
    const sessionId = params?.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new TypeError("session/set_permission requires a non-empty sessionId string");
    }
    const preset = params?.preset;
    if (typeof preset !== "string" || preset.length === 0) {
      throw new TypeError("session/set_permission requires a non-empty preset string");
    }
    if (!this.initialized) throw new Error("SDK server is not initialized");
    const presets = this.ctx.get("permissionPresets");
    if (!presets) {
      throw new Error("session/set_permission: permission presets service unavailable");
    }
    // getOrCreateSession (unlike a strict lookup) lets the picker work before
    // the first prompt, matching session/set_model's behavior.
    const rec = await this.getOrCreateSession(sessionId);
    presets.set(rec.handle.agent.session, preset);
    return { preset };
  }

  /**
   * Switch one session's approval policy independently of its sandbox preset
   * ("ask" prompts, "never" rejects every ask). Uses the approval service's
   * live switch, which also queues the model-visible policy notice; the
   * permission preset is derived as "custom" when the knobs no longer match.
   * @param {{ sessionId?: unknown, policy?: unknown }} params
   */
  async setApproval(params) {
    const sessionId = params?.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new TypeError("session/set_approval requires a non-empty sessionId string");
    }
    const policy = params?.policy;
    if (policy !== "ask" && policy !== "never") {
      throw new TypeError("session/set_approval requires policy 'ask' or 'never'");
    }
    if (!this.initialized) throw new Error("SDK server is not initialized");
    const approval = this.ctx.get("approval");
    if (!approval) {
      throw new Error("session/set_approval: approval service unavailable");
    }
    const rec = await this.getOrCreateSession(sessionId);
    approval.setPolicy(rec.handle.agent, policy);
    return { policy };
  }

  /**
   * Switch a route live (harness accessors apply to future steps; a running
   * turn finishes on the old route).
   *
   * With `sessionId`, only that session's recorded selection changes. The
   * server defaults are untouched, so new sessions and other live sessions
   * keep their route. Without it, the server defaults are updated and every
   * live agent re-selects (a runtime-wide switch). Clients should keep their
   * restart-based fallback for stock runtimes.
   * @param {{ provider?: unknown, model?: unknown, reasoningEffort?: unknown, sessionId?: unknown }} params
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
    const selection = {
      provider,
      model,
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
    };
    const sessionId = params?.sessionId;
    if (sessionId !== undefined) {
      if (typeof sessionId !== "string" || sessionId.length === 0) {
        throw new TypeError("session/set_model sessionId must be a non-empty string");
      }
      const rec = this.sessions.get(sessionId);
      if (!rec) {
        throw new Error(`session/set_model: unknown session "${sessionId}"`);
      }
      rec.handle.agent.model.select(selection);
      // Always refresh the leading prompt: even a same-route call (the
      // resume re-apply) heals a head left stale by an earlier switch.
      this.markSeriesRestart(rec.handle.agent);
      return {};
    }
    this.provider = provider;
    this.model = model;
    this.reasoningEffort = reasoningEffort;
    for (const rec of this.sessions.values()) {
      rec.handle.agent.model.select(selection);
      this.markSeriesRestart(rec.handle.agent);
    }
    return {};
  }

  /**
   * Update the route used by sessions created AFTER this call, without
   * touching any live agent. Clients that want a runtime-wide effort change
   * to preserve per-session models set the default here, then re-select
   * each session's own route with session/set_model.
   * @param {{ provider?: unknown, model?: unknown, reasoningEffort?: unknown }} params
   */
  async setDefaultModel(params) {
    const provider = params?.provider;
    const model = params?.model;
    if (typeof provider !== "string" || provider.length === 0 || typeof model !== "string" || model.length === 0) {
      throw new TypeError("session/set_default_model requires non-empty provider and model strings");
    }
    if (!this.initialized) throw new Error("SDK server is not initialized");
    const reasoningEffort =
      typeof params?.reasoningEffort === "string" && params.reasoningEffort.length > 0
        ? ReasoningEffortId(params.reasoningEffort)
        : undefined;
    await this.ctx.get("llm").resolveCallConfig({
      provider,
      model,
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
    });
    this.provider = provider;
    this.model = model;
    this.reasoningEffort = reasoningEffort;
    return {};
  }
}
