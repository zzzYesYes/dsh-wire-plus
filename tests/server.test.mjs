import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FEATURES, VERSION, WirePlusServer } from "../lib/server.js";

/**
 * Minimal cordis-context stub: the server constructor subscribes to cordis
 * events and reads services on demand; we only need get()/on() to exist.
 */
function fakeCtx(services = {}) {
  return {
    inject() {
      return {};
    },
    get(name) {
      return services[name];
    },
    on() {
      return () => {};
    },
    provide() {},
    effect() {},
    root: { fiber: { dispose: async () => {} } },
  };
}

function fakeTransport() {
  return {
    notify() {},
    async request() {
      return null;
    },
    onRequest() {},
    start() {},
    close() {},
    async flush() {},
  };
}

function makeServer(services) {
  return new WirePlusServer(fakeCtx(services), fakeTransport(), {});
}

test("session/cancel aborts the session's active turn", async () => {
  const server = makeServer();
  let cancelled;
  server.sessions.set("s-1", {
    handle: {
      agent: {
        cancel(cause) {
          cancelled = cause;
        },
      },
    },
  });
  const result = await server.handleRequest("session/cancel", { sessionId: "s-1" });
  assert.deepEqual(result, {});
  assert.deepEqual(cancelled, { kind: "user" });
});

test("session/cancel rejects an unknown session", async () => {
  const server = makeServer();
  await assert.rejects(
    server.handleRequest("session/cancel", { sessionId: "nope" }),
    /unknown session "nope"/,
  );
});

test("session/cancel validates params", async () => {
  const server = makeServer();
  await assert.rejects(server.handleRequest("session/cancel", {}), TypeError);
  await assert.rejects(server.handleRequest("session/cancel", { sessionId: "" }), TypeError);
});

test("unhandled methods fall through to the stock server", async () => {
  const server = makeServer();
  // Stock dispatch throws on uninitialized/unknown methods; the point is
  // the call reaches the stock path rather than a wire-plus handler.
  await assert.rejects(server.handleRequest("totally/bogus", {}), (err) => {
    assert.match(err.message, /unknown DeepSeek Harness SDK runtime method/);
    return true;
  });
});

function fakeSession(events) {
  return {
    seq: events.length,
    eventAt(seq) {
      return events[Number(seq)];
    },
  };
}

test("session/history returns the session's event log", async () => {
  const server = makeServer();
  const events = [
    { type: "turn/start", seq: 0, data: { turn: 1 } },
    { type: "turn/end", seq: 1, data: { turn: 1, reason: "complete" } },
  ];
  server.sessions.set("s-1", { handle: { agent: { session: fakeSession(events) } } });
  const result = await server.handleRequest("session/history", { sessionId: "s-1" });
  assert.equal(result.total, 2);
  assert.equal(result.events.length, 2);
  assert.equal(result.events[0].type, "turn/start");
});

test("session/history pages with offset and limit", async () => {
  const server = makeServer();
  const events = [0, 1, 2, 3, 4].map((i) => ({ type: "e", seq: i, data: { i } }));
  server.sessions.set("s-1", { handle: { agent: { session: fakeSession(events) } } });
  const page = await server.handleRequest("session/history", { sessionId: "s-1", offset: 2, limit: 2 });
  assert.equal(page.total, 5);
  assert.deepEqual(
    page.events.map((e) => e.data.i),
    [2, 3],
  );
});

test("session/history rejects unknown sessions and bad params", async () => {
  const server = makeServer();
  await assert.rejects(server.handleRequest("session/history", {}), TypeError);
  await assert.rejects(server.handleRequest("session/history", { sessionId: "nope" }), /unknown session/);
});

test("session/grant-writable-root registers a grant for the session", async () => {
  const grants = [];
  const server = new WirePlusServer(
    Object.assign(fakeCtx(), {
      get(name) {
        if (name === "sandboxPolicy") {
          return {
            registerWritableRoot(session, dir) {
              grants.push({ session, dir });
              return () => {};
            },
          };
        }
        return undefined;
      },
    }),
    fakeTransport(),
    {},
  );
  const session = { id: "s-1" };
  server.sessions.set("s-1", { handle: { agent: { session } } });
  const result = await server.handleRequest("session/grant-writable-root", {
    sessionId: "s-1",
    directory: "/tmp/work",
  });
  assert.deepEqual(result, {});
  assert.deepEqual(grants, [{ session, dir: "/tmp/work" }]);
});

test("session/grant-writable-root validates params", async () => {
  const server = makeServer();
  await assert.rejects(server.handleRequest("session/grant-writable-root", {}), TypeError);
  await assert.rejects(
    server.handleRequest("session/grant-writable-root", { sessionId: "s-1", directory: "relative" }),
    TypeError,
  );
});

function makeModelServer() {
  const selections = [];
  const agents = [];
  const ctx = Object.assign(fakeCtx(), {
    get(name) {
      if (name === "llm") {
        return {
          async resolveCallConfig() {},
        };
      }
      return undefined;
    },
  });
  const server = new WirePlusServer(ctx, fakeTransport(), {});
  const add = (id) => {
    const agent = {
      model: {
        _current: { provider: "p0", model: "m0" },
        current() {
          return this._current;
        },
        select(sel) {
          selections.push(sel);
          this._current = sel;
        },
      },
    };
    agents.push(agent);
    server.sessions.set(id, { handle: { agent } });
  };
  add("s-1");
  add("s-2");
  server.provider = "p0";
  server.model = "m0";
  server.initialized = true;
  return { server, selections, agents };
}

test("session/set_model re-routes the server default and live agents", async () => {
  const { server, selections } = makeModelServer();
  await server.handleRequest("session/set_model", { provider: "p2", model: "m2" });
  assert.equal(server.provider, "p2");
  assert.equal(server.model, "m2");
  assert.equal(selections.length, 2);
  assert.deepEqual(selections[0], { provider: "p2", model: "m2" });
});

test("session/set_model carries reasoning effort", async () => {
  const { server, selections } = makeModelServer();
  await server.handleRequest("session/set_model", { provider: "p2", model: "m2", reasoningEffort: "high" });
  assert.deepEqual(selections[0], { provider: "p2", model: "m2", reasoningEffort: "high" });
});

test("session/set_model validates params and requires initialize", async () => {
  const { server } = makeModelServer();
  await assert.rejects(server.handleRequest("session/set_model", {}), TypeError);
  server.initialized = false;
  await assert.rejects(server.handleRequest("session/set_model", { provider: "p", model: "m" }), /not initialized/);
});

test("session/set_model with sessionId re-routes only that session", async () => {
  const { server, selections } = makeModelServer();
  await server.handleRequest("session/set_model", { provider: "p2", model: "m2", sessionId: "s-2" });
  assert.deepEqual(selections, [{ provider: "p2", model: "m2" }]);
  // Runtime defaults stay put: a later session keeps the initialize route.
  assert.equal(server.provider, "p0");
  assert.equal(server.model, "m0");
});

test("session/set_model with sessionId rejects unknown sessions", async () => {
  const { server } = makeModelServer();
  await assert.rejects(
    server.handleRequest("session/set_model", { provider: "p2", model: "m2", sessionId: "nope" }),
    /unknown session "nope"/,
  );
});

test("session/set_model schedules a series restart for the changed agent only", async () => {
  const { server, agents } = makeModelServer();
  await server.handleRequest("session/set_model", { provider: "p2", model: "m2", sessionId: "s-2" });
  assert.equal(server.consumeSeriesRestart(agents[1]), true);
  assert.equal(server.consumeSeriesRestart(agents[1]), false);
  assert.equal(server.consumeSeriesRestart(agents[0]), false);
});

test("runtime-wide set_model schedules a series restart for every live agent", async () => {
  const { server, agents } = makeModelServer();
  await server.handleRequest("session/set_model", { provider: "p2", model: "m2" });
  assert.equal(server.consumeSeriesRestart(agents[0]), true);
  assert.equal(server.consumeSeriesRestart(agents[1]), true);
});

test("same-route set_model also refreshes the prompt series", async () => {
  // The resume re-apply uses this path; it must heal a stale leading prompt
  // whose head still names an older model.
  const { server, agents } = makeModelServer();
  await server.handleRequest("session/set_model", {
    provider: "p0",
    model: "m0",
    reasoningEffort: "high",
    sessionId: "s-1",
  });
  assert.equal(server.consumeSeriesRestart(agents[0]), true);
});

test("wire-plus advertises its extension surface", () => {
  assert.equal(VERSION, "0.6.0");
  assert.ok(FEATURES.includes("session/set_model#session"));
  assert.ok(FEATURES.includes("session/set_default_model"));
  assert.ok(FEATURES.includes("session/query#route"));
  assert.ok(FEATURES.includes("session/set_permission"));
  assert.ok(FEATURES.includes("session/permission_catalog"));
  assert.ok(FEATURES.includes("session/set_approval"));
  assert.ok(FEATURES.includes("session/close"));
  assert.ok(FEATURES.includes("session/delete"));
});

test("session/permission_catalog returns the catalog and current preset", async () => {
  const catalog = {
    options: [{ value: "workspace-write", name: "workspace-write" }],
    defaultOptions: [],
    defaultPreset: "workspace-write",
  };
  const presets = {
    catalog: () => catalog,
    current: () => "workspace-write",
  };
  const server = makeServer({ permissionPresets: presets });
  server.sessions.set("s-1", { handle: { agent: { session: { id: "s-1" } } } });
  const result = await server.handleRequest("session/permission_catalog", { sessionId: "s-1" });
  assert.deepEqual(result.options, catalog.options);
  assert.equal(result.current, "workspace-write");
});

test("session/permission_catalog omits current for an unknown session", async () => {
  const presets = { catalog: () => ({ options: [], defaultOptions: [], defaultPreset: "x" }) };
  const server = makeServer({ permissionPresets: presets });
  const result = await server.handleRequest("session/permission_catalog", { sessionId: "nope" });
  assert.equal(result.current, null);
});

test("session/set_permission switches the preset for one session", async () => {
  const calls = [];
  const presets = {
    set: (session, name) => calls.push({ session, name }),
  };
  const server = makeServer({ permissionPresets: presets });
  server.initialized = true;
  server.getOrCreateSession = async (id) => ({ handle: { agent: { session: { id } } } });
  const result = await server.handleRequest("session/set_permission", {
    sessionId: "s-1",
    preset: "danger-full-access",
  });
  assert.deepEqual(result, { preset: "danger-full-access" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "danger-full-access");
  assert.equal(calls[0].session.id, "s-1");
});

test("session/set_permission validates params and services", async () => {
  const server = makeServer();
  await assert.rejects(server.handleRequest("session/set_permission", {}), TypeError);
  await assert.rejects(
    server.handleRequest("session/set_permission", { sessionId: "s-1", preset: "" }),
    TypeError,
  );
  server.initialized = true;
  await assert.rejects(
    server.handleRequest("session/set_permission", { sessionId: "s-1", preset: "workspace-write" }),
    /permission presets service unavailable/,
  );
});

test("session/set_approval switches the approval policy", async () => {
  const calls = [];
  const approval = {
    setPolicy: (agent, policy) => calls.push({ agent, policy }),
  };
  const server = makeServer({ approval });
  server.initialized = true;
  server.getOrCreateSession = async (id) => ({ handle: { agent: { session: { id } } } });
  const result = await server.handleRequest("session/set_approval", {
    sessionId: "s-1",
    policy: "never",
  });
  assert.deepEqual(result, { policy: "never" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].policy, "never");
  assert.equal(calls[0].agent.session.id, "s-1");
});

test("session/set_approval validates params and services", async () => {
  const server = makeServer();
  await assert.rejects(server.handleRequest("session/set_approval", {}), TypeError);
  await assert.rejects(
    server.handleRequest("session/set_approval", { sessionId: "s-1", policy: "auto" }),
    TypeError,
  );
  server.initialized = true;
  await assert.rejects(
    server.handleRequest("session/set_approval", { sessionId: "s-1", policy: "ask" }),
    /approval service unavailable/,
  );
});

test("session/set_default_model updates defaults without touching agents", async () => {
  const { server, selections } = makeModelServer();
  await server.handleRequest("session/set_default_model", { provider: "p2", model: "m2", reasoningEffort: "low" });
  assert.deepEqual(selections, []);
  assert.equal(server.provider, "p2");
  assert.equal(server.model, "m2");
  assert.equal(server.reasoningEffort, "low");
});

test("session/set_default_model validates params", async () => {
  const { server } = makeModelServer();
  await assert.rejects(server.handleRequest("session/set_default_model", {}), TypeError);
  server.initialized = false;
  await assert.rejects(
    server.handleRequest("session/set_default_model", { provider: "p", model: "m" }),
    /not initialized/,
  );
});

test("session/query route validates provider/model before opening", async () => {
  const { server } = makeModelServer();
  await assert.rejects(
    server.handleRequest("session/query", { sessionId: "s-1", contentBlocks: [], provider: "p2" }),
    /non-empty provider and model/,
  );
  await assert.rejects(
    server.handleRequest("session/query", { sessionId: "", contentBlocks: [], provider: "p2", model: "m2" }),
    /non-empty sessionId/,
  );
});

// ── session/close + session/delete ────────────────────────────────────────

function makeLifecycleHandle(calls) {
  return {
    agent: {
      cancel(cause) {
        calls.cancelled = cause;
      },
    },
    async dispose() {
      calls.disposed = (calls.disposed ?? 0) + 1;
    },
  };
}

test("session/close cancels, disposes and drops the session record", async () => {
  const server = makeServer();
  const calls = {};
  server.sessions.set("s-1", { handle: makeLifecycleHandle(calls) });
  const result = await server.handleRequest("session/close", { sessionId: "s-1" });
  assert.deepEqual(result, {});
  assert.deepEqual(calls.cancelled, { kind: "user" });
  assert.equal(calls.disposed, 1);
  assert.equal(server.sessions.has("s-1"), false);
});

test("session/close rejects unknown sessions and bad params", async () => {
  const server = makeServer();
  await assert.rejects(server.handleRequest("session/close", {}), TypeError);
  await assert.rejects(server.handleRequest("session/close", { sessionId: "" }), TypeError);
  await assert.rejects(server.handleRequest("session/close", { sessionId: "nope" }), /unknown session "nope"/);
});

/** A fake jsonl backend: root on disk plus a stat() snapshot. */
async function makePersistence(rootCwd, sessionId) {
  const root = await mkdtemp(join(tmpdir(), "wire-plus-delete-"));
  const sessionDir = join(root, "--home-user-work-ndsh--", sessionId);
  await mkdir(sessionDir, { recursive: true });
  await writeFile(join(sessionDir, "session.v4.jsonl.zstd"), "fake-log");
  return {
    root,
    dir: sessionDir,
    service: {
      root,
      async stat() {
        return { header: { cwd: rootCwd } };
      },
    },
  };
}

test("session/delete tears down the live agent and removes the persisted entry", async () => {
  const { service, dir } = await makePersistence("/home/user/work/ndsh", "s-1");
  const server = makeServer({ sessionPersistence: service });
  const calls = {};
  server.sessions.set("s-1", { handle: makeLifecycleHandle(calls) });
  const result = await server.handleRequest("session/delete", { sessionId: "s-1" });
  assert.deepEqual(result, {});
  assert.deepEqual(calls.cancelled, { kind: "user" });
  assert.equal(calls.disposed, 1);
  assert.equal(server.sessions.has("s-1"), false);
  // projectKey("/home/user/work/ndsh") = "--home-user-work-ndsh--"
  await assert.rejects(stat(dir), /ENOENT/);
});

test("session/delete removes a persisted-only entry (no live agent)", async () => {
  const { service, dir } = await makePersistence("/home/user/work/ndsh", "s-9");
  const server = makeServer({ sessionPersistence: service });
  const result = await server.handleRequest("session/delete", { sessionId: "s-9" });
  assert.deepEqual(result, {});
  await assert.rejects(stat(dir), /ENOENT/);
});

test("session/delete rejects when neither live nor persisted", async () => {
  const server = makeServer({
    sessionPersistence: {
      root: "/nowhere",
      async stat() {
        return undefined;
      },
    },
  });
  await assert.rejects(server.handleRequest("session/delete", { sessionId: "nope" }), /unknown session "nope"/);
});

test("session/delete without persistence tears down a live session only", async () => {
  const server = makeServer();
  const calls = {};
  server.sessions.set("s-1", { handle: makeLifecycleHandle(calls) });
  const result = await server.handleRequest("session/delete", { sessionId: "s-1" });
  assert.deepEqual(result, {});
  assert.equal(calls.disposed, 1);
  assert.equal(server.sessions.has("s-1"), false);
  await assert.rejects(server.handleRequest("session/delete", { sessionId: "nope" }), /unknown session "nope"/);
});

test("session/delete without a persisted snapshot is close-only", async () => {
  const server = makeServer({
    sessionPersistence: {
      root: "/nowhere",
      async stat() {
        return undefined;
      },
    },
  });
  const calls = {};
  server.sessions.set("s-1", { handle: makeLifecycleHandle(calls) });
  const result = await server.handleRequest("session/delete", { sessionId: "s-1" });
  assert.deepEqual(result, {});
  assert.equal(calls.disposed, 1);
  assert.equal(server.sessions.has("s-1"), false);
});

test("session/delete validates params", async () => {
  const server = makeServer();
  await assert.rejects(server.handleRequest("session/delete", {}), TypeError);
  await assert.rejects(server.handleRequest("session/delete", { sessionId: "" }), TypeError);
});
