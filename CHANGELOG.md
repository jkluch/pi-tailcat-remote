# Changelog

## [0.1.0] - 2026-12-01

Initial release.

### Added

- `/tailcat serve` — start a TCP bridge on `127.0.0.1:43117` and expose it over a Tailcat
  tunnel. Each inbound connection gets its own `pi --mode rpc` child.
- `/tailcat connect <addr>` — attach this Pi to a remote bridge; the tunnel's stdio becomes
  a Pi RPC stream after a `hello` negotiation of cwd, model, and trust.
- `/tailcat ask`, `status`, `stop`, `doctor`, and `install` (downloads the official Tailcat
  release, verifying the published SHA-256).
- `remote_pi` tool — send a prompt to the remote Pi, stream progress, and return the
  assistant's text with model, token, and session metadata. `session: "new"` opens an
  additional tunnel connection for concurrency.
- Session scope — remote sub-agent sessions are torn down on `/new`, `/resume`, `/fork`,
  and `/reload`; the target address survives them.
- Watchdog — a silent remote Pi is probed with `get_state` and killed if it does not answer,
  so a dead tunnel cannot hang the agent.
- Bounded logging — size-based rotation (2 MB × 2 files by default), `quiet`/`info`/`debug`
  levels, and line clipping.

### Known limitations

- `tailcat` publishes no prebuilt macOS binary; `/tailcat install` points at Homebrew or
  `go install` instead.
- The printed tunnel address embeds an ephemeral WireGuard pre-shared key. It is a
  credential and must be shared only over a private channel.
