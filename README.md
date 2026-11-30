# dsh-wire-plus

SDK wire extensions for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh), as a cordis plugin. No fork, no patches to upstream files: the plugin subclasses the stock SDK server and mounts in its place through dsh's own profile composition.

## What it adds

| Wire method | Stock SDK | wire-plus |
|---|---|---|
| `session/cancel { sessionId }` | not exposed | aborts the session's active turn (`agent.cancel`) — enables Esc-to-interrupt in clients |

Everything else on the wire falls through to the stock implementation unchanged. The subclass depends on the server class's internals (`sessions`, `agent.cancel`), so it is version-pinned to the dsh release it was built against (currently `0.2.2-rc.5`).

## Install

Profiles compose plugins from packages, so add it where your dsh profile composes:

```sh
dsh plugin --profile sdk add github:zzzYesYes/dsh-wire-plus#v0.1.0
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
