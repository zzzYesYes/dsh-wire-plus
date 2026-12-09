# dsh-wire-plus

SDK wire extensions for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh), as a cordis plugin. No fork, no patches to upstream files: the plugin subclasses the stock SDK server and mounts in its place through dsh's own profile composition.

## What it adds

| Wire method | Stock SDK | wire-plus |
|---|---|---|
| `session/cancel { sessionId }` | not exposed | aborts the session's active turn (`agent.cancel`) — enables Esc-to-interrupt in clients |
| `session/close { sessionId }` | not exposed | cancels the active turn and disposes the agent immediately (stops the loop, unregisters it), instead of leaving it running until the runtime exits |
| `session/delete { sessionId }` | not exposed | close semantics plus removal of the persisted store entry: the jsonl backend has no public delete, so the session directory is addressed via the stat snapshot's header cwd and removed directly (works for live and persisted-only sessions) |
| `session/history { sessionId, offset?, limit? }` | not exposed | pages the session's durable event log for client-side replay |
| `session/grant-writable-root { sessionId, directory }` | not exposed | registers an extra writable root for one session |
| `session/set_model { sessionId?, provider, model, reasoningEffort? }` | not exposed | switches a route live (one session, or runtime-wide without `sessionId`) |
| `session/set_default_model { provider, model, reasoningEffort? }` | not exposed | updates the defaults for new sessions |
| `session/query { … , provider?, model?, reasoningEffort? }` | route ignored | first prompt already uses the session's route |
| `session/set_permission { sessionId, preset }` | not exposed | switches one session's sandbox mode + approval policy through the permission-preset service |
| `session/permission_catalog { sessionId? }` | not exposed | returns the preset catalog (and the session's current preset when known) |
| `session/set_approval { sessionId, policy }` | not exposed | switches the approval policy (`ask`/`never`) independently of the sandbox preset |

Everything else on the wire falls through to the stock implementation unchanged. The subclass depends on the server class's internals (`sessions`, `agent.cancel`) and on the jsonl backend's on-disk path layout for `session/delete` (`projectKey`/`encodeSegment`/`_no-cwd`), so it is version-pinned to the dsh release it was built against (currently `0.2.2-rc.5`; re-verify both internals on upgrades).

## Install

Profiles compose plugins from packages, so add it where your dsh profile composes:

```sh
dsh plugin --profile sdk add github:zzzYesYes/dsh-wire-plus#v0.6.0
```

Then mount it in place of the stock server in your profile's `cordis.patch.yml`:

```yaml
- id: sdk-jsonrpc-server
  disabled: true
- insert:
    - id: ndsh-wire-plus
      name: "ndsh-dsh-wire-plus"
```

(The stock server row is disabled, not removed; re-enable to roll back.)

## Develop

```sh
npm install
npm test
```

`lib/server.js` holds the subclass; `lib/index.js` is the cordis plugin (`name`, `inject`, `apply`) wiring it to stdio the same way the stock plugin does.

## Consumers

Built for [ndsh](https://github.com/zzzYesYes/ndsh), the Neovim chat UI for dsh.

## License

MIT
