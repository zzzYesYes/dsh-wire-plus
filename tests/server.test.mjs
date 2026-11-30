import assert from "node:assert/strict";
import { test } from "node:test";
import { WirePlusServer } from "../lib/server.js";

/**
 * Minimal cordis-context stub: the server constructor subscribes to cordis
 * events and reads services on demand; we only need get()/on() to exist.
 */
function fakeCtx() {
  return {
    inject() {
      return {};
    },
    get() {
      return undefined;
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

function makeServer() {
  return new WirePlusServer(fakeCtx(), fakeTransport(), {});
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
