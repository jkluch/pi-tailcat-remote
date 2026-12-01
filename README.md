# pi-tailcat-remote

Use a Pi on another machine as a remote sub-agent, over a [Tailcat](https://github.com/tailscale/tailcat) tunnel.

> **Status:** alpha. The `hello` wire protocol is versioned but may still change.

No Tailscale account, no open ports, no SSH keys, no port forwarding. The remote sub-agent
machine runs `/tailcat serve` and prints a short address. The local machine runs
`/tailcat connect <address>` and can then delegate work to the remote sub-agent with the
`remote_pi` tool.

```
  local agent                                       remote sub-agent
  ┌──────────────────────┐                      ┌──────────────────────┐
  │ remote_pi tool       │   Tailcat tunnel     │ TCP bridge :43117    │
  │  └ RemoteSession ────┼─── WireGuard/P2P ────┤  └ pi --mode rpc     │
  │     (tailcat client) │   (DERP fallback)    │     (one per session)│
  └──────────────────────┘                      └──────────────────────┘
```

## Terminology

Two Pi instances are involved, and the rest of this document uses these names for them.

| Term | What it is |
|---|---|
| **local agent** | The Pi you are sitting at. Its model calls `remote_pi`, and it opens the tunnel. |
| **remote sub-agent** | The Pi on the other machine that does the work. One tunnel connection is one remote sub-agent session. |
| **bridge** | The TCP listener on the sub-agent machine that spawns one `pi --mode rpc` process per connection. |

## How it works

Tailcat gives us a point-to-point, WireGuard-encrypted TCP tunnel between two processes
without a control plane. Pi's `--mode rpc` gives us a JSONL control channel that exposes
the whole agent: prompts, streaming events, sessions, model selection, and tool runs.

This extension glues them together:

- **Remote sub-agent**: `/tailcat serve` starts a small TCP bridge on `127.0.0.1:43117` and
  exposes it with `tailcat serve 43117`. Each inbound tunnel connection gets its own
  `pi --mode rpc` child process.
- **Local agent**: `/tailcat connect <addr>` starts `tailcat <addr> 43117`, whose
  stdin/stdout *is* a Pi RPC stream. A `hello` record negotiates the remote working
  directory, model, and trust before the first Pi command.
- **Tool**: `remote_pi` sends a prompt, streams progress, waits for `agent_settled`, and
  returns the remote assistant's text plus model/token/session metadata.

One connection is one remote Pi, which is one remote session. That is deliberate:
a single Pi process has exactly one *active* session (`new_session`/`switch_session`
replace it), so real concurrency comes from more connections. `session: "new"` on the
tool opens another tunnel connection.

## Setup

Install the extension:

```
pi install git:github.com/jkluch/pi-tailcat-remote
```

Or copy this directory into `~/.pi/agent/extensions/`. Pi picks it up on start or `/reload`.

### 1. Install tailcat

```
/tailcat install
```

Downloads the official release for your platform into `~/.pi/agent/bin`, verifying the
published SHA-256. Or install it yourself:

| Platform | Command |
|---|---|
| Windows | `scoop install tailcat` |
| macOS | `brew install tailscale/tap/tailcat` |
| Any (with Go) | `go install github.com/tailscale/tailcat/cmd/tailcat@latest` |
| Linux | `.deb` / `.rpm` / `.tar.gz` from the releases page |

Check both sides with `/tailcat doctor`.

### 2. On the remote sub-agent machine

```
/tailcat serve
# Tailcat server ready.
# On the other machine, in Pi:  /tailcat connect tcomFwWCAXPfjin0...
```

`/tailcat serve [--port 43117] [--cwd <dir>]`

The printed address is a **credential**: it embeds an ephemeral WireGuard pre-shared key.
Anyone who has it can run an agent on that machine. Share it only over a private channel.

### 3. On the local agent machine

```
/tailcat connect tcomFwWCAXPfjin0...
```

If the bridge on the sub-agent machine could not use port 43117 it prints `address@port` instead; pass that
whole string to `connect`.

A tailcat address is longer than a terminal line, so copying it out of the notification gives
you a wrapped multi-line block, and the editor only accepts the first line. Don't paste it:
copy it, then run `/tailcat connect` with no argument and it reads the address from your
clipboard.

A single-line paste still works too — whitespace is stripped from the address, so stray
padding or line breaks are tolerated when they do make it through.

Then either talk to the agent yourself:

```
/tailcat ask run the test suite and summarise failures
```

or let your local model delegate:

> Ask the remote sub-agent to build the project and report any compiler errors.

The model calls `remote_pi`, and you watch the remote sub-agent's progress inline.

## Commands

| Command | Purpose |
|---|---|
| `/tailcat serve [--port N] [--cwd DIR]` | Serve this machine as a remote sub-agent |
| `/tailcat connect <addr[@port]> [--cwd DIR] [--model M] [--thinking L]` | Connect to a remote sub-agent |
| `/tailcat ask <prompt>` | One turn on the default remote session |
| `/tailcat status` | What is serving, what is connected, live sessions |
| `/tailcat stop` | Tear down the tunnel, all remote sessions, and forget the address |
| `/tailcat doctor` | Check the tailcat binary, Pi launch command, node, ports |
| `/tailcat install` | Download the official tailcat release |

## The `remote_pi` tool

| Parameter | Meaning |
|---|---|
| `prompt` | Task or question for the remote sub-agent |
| `session` | Session name. Omit for the default; `"new"` for an independent parallel session |
| `cwd` | Working directory **on the sub-agent machine** (only when creating the session) |
| `model` / `thinking` | Remote model and thinking level (only when creating the session) |
| `ephemeral` | Do not persist the remote session to disk |
| `timeoutMs` | Turn timeout (default 15 min; on expiry the remote turn is aborted) |

The result includes the remote's final text plus the remote model, token count, transcript
path, and elapsed time. Parallel calls with different `session` names run concurrently on
the sub-agent machine.

## Configuration

Optional: `~/.pi/agent/pi-tailcat-remote.json`

```json
{
  "bridgePort": 43117,
  "remoteUi": "ask",
  "remoteTrust": "approve",
  "promptTimeoutMs": 900000,
  "helloTimeoutMs": 60000,
  "tailcatBin": "C:/path/to/tailcat.exe",
  "piBin": "C:/path/to/pi/dist/cli.js",
  "extraPiArgs": ["--tools", "bash,read,edit,write"]
}
```

| Key | Default | Notes |
|---|---|---|
| `bridgePort` | `43117` | Bridge port on the sub-agent machine. Falls back to an ephemeral port if busy (printed as `addr@port`) |
| `remoteUi` | `ask` | How to answer the remote's dialogs: `ask`, `allow`, `deny` |
| `remoteTrust` | `approve` | `--approve` / `--no-approve` / `inherit` for the remote sub-agent |
| `promptTimeoutMs` | 15 min | Default `remote_pi` turn timeout |
| `helloTimeoutMs` | 60 s | Tunnel handshake budget (raise it on slow links) |
| `tailcatBin` / `piBin` | auto | Explicit binaries when discovery picks the wrong one |
| `extraPiArgs` | `[]` | Extra argv for every remote sub-agent launch |
| `persistTarget` | `false` | Remember the address on disk so it survives a Pi restart, not just `/new` |
| `watchdogIdleMs` | `90000` | Probe a silent remote sub-agent after this long. `0` disables the watchdog |
| `watchdogTimeoutMs` | `30000` | Kill the remote sub-agent if a probe goes unanswered this long |
| `logLevel` | `info` | `quiet` (failures only), `info` (lifecycle), `debug` (everything) |
| `logMaxBytes` | `2000000` | Rotate the log at this size. `0` keeps one unbounded file |
| `logKeep` | `1` | Rotated files to keep. `0` deletes the old file instead |

Environment variables: `PI_TAILCAT_BIN`, `PI_TAILCAT_REMOTE_PI_BIN`, `PI_TAILCAT_REMOTE_ADDR`,
`PI_TAILCAT_REMOTE_PORT`, `PI_TAILCAT_REMOTE_UI`, `PI_TAILCAT_REMOTE_CONFIG`.

Setting `PI_TAILCAT_REMOTE_ADDR` lets the tool connect on demand without `/tailcat connect`.

## Remote dialogs

The remote agent runs headless, but its extensions can still ask questions
(`ctx.ui.confirm`, `select`, `input`, `editor`). Those arrive as `extension_ui_request`
records and this extension answers them:

- `remoteUi: "ask"` (default) shows the dialog locally, prefixed with `Remote:`.
  You approve the remote sub-agent's actions from your own terminal.
- `"deny"` cancels everything that asks (use for fully unattended sub-agents).
- `"allow"` approves `confirm`/`select` automatically; `input`/`editor` still ask.

Every dialog is answered exactly once, so a remote turn can never hang on a prompt.

## Security notes

- **The address is the credential.** Default runs use an ephemeral key, so the address
  dies with the server process. For a stable address use `tailcat genkey` plus
  `tailcat serve --allow=nodekey:…` (see the Tailcat README), or run a private DERP relay.
- **`remoteTrust: "approve"`** trusts project-local config in the remote working
  directory, including `.pi` extensions. That is what makes remote runs unattended. If you
  point `cwd` at untrusted repositories, set `"remoteTrust": "no-approve"` or `"inherit"`.
- **Anything the remote agent can do, you have delegated.** It has that machine's shell,
  files, and credentials.
- Traffic is WireGuard-encrypted end to end; DERP relays only see ciphertext. Tailscale's
  public relays are rate-limited and best-effort — `tailcat ping --until-direct <addr>`
  tells you whether you have a direct path.

## Session scope

Remote sub-agents behave like ordinary sub-agents: **they belong to the local agent session
that started them.**

| Event on the local agent | Remote sub-agent sessions | Endpoint address |
|---|---|---|
| Another `remote_pi` turn | reused, context kept | unchanged |
| `session: "new"` | an extra, independent session | unchanged |
| `/new`, `/resume`, `/fork`, `/reload` | **destroyed**, and the remote Pi is shut down | remembered |
| `/tailcat stop` | destroyed | forgotten |
| Pi exits | destroyed | forgotten (unless `persistTarget`) |

Nothing reattaches to a long-running remote sub-agent from a different local agent session. The address
survives `/new` because it belongs to the Pi *process*, not to the conversation, so you do
not have to re-paste it — the next `remote_pi` connects and starts a fresh remote session.

Teardown is graceful rather than a kill: the extension half-closes the tunnel, the bridge
sees EOF and shuts the remote Pi down, and only then is the client process reaped. Killing
the tailcat client directly leaves the server-side proxy alive until a TCP timeout, which
would strand a Pi process on the sub-agent machine.

## Logs

One file, `~/.pi/agent/logs/tailcat-remote/tailcat-remote.log`, appended by every Pi process
that uses the extension (each line carries the process id, so two sessions sharing a machine
are distinguishable).

It is capped. When the file reaches `logMaxBytes` (2 MB) it is rotated to
`tailcat-remote.log.1` and a fresh file is started; with the default `logKeep: 1` that is a
**hard 4 MB ceiling** on disk. Set `logKeep: 0` to discard instead of keeping one previous
file, or `logMaxBytes: 0` to disable rotation entirely.

What goes in depends on `logLevel`:

| Level | Contents |
|---|---|
| `quiet` | failures only: watchdog kills, spawn errors, command and UI failures |
| `info` (default) | the above plus lifecycle: load, connect, serve address, session spawn/exit, remote sub-agent stderr, tunnel disconnects |
| `debug` | the above plus routine noise: every watchdog probe, socket resets, uncorrelated RPC records |

Routine events are deliberately not logged at `info`. In particular the watchdog probe is
`debug` only: an idle tunnel probes every 90 s forever, and logging each one would add
~40 MB/year of lines nobody reads. A watchdog *kill* is still an error, so a stuck remote
is never silent.

Individual lines are clipped at 1500 characters so one pathological stack trace cannot
consume the whole budget.

## Stuck sessions

If the local agent dies without closing the tunnel (`kill -9`, power loss, a wedged
network path), the tunnel can stay "open" from the sub-agent's point of view and the
remote sub-agent would linger until a TCP timeout.

The bridge therefore watches each child: if the remote sub-agent has been silent for
`watchdogIdleMs`, the bridge sends it a `get_state` probe. A live Pi answers immediately
even mid-turn, because RPC command handling runs alongside the agent. If the probe goes
unanswered for `watchdogTimeoutMs`, the session is considered dead: the child is killed and
the connection dropped, which unblocks the local agent instead of leaving it waiting.

Probe responses are consumed by the bridge and never forwarded, so the agent's RPC stream
sees exactly the records its own Pi produced. Set `watchdogIdleMs: 0` to disable.

## Limitations

- **One active session per Pi process.** Parallel remote sessions are separate processes,
  so each costs a Pi process on the sub-agent machine (~150–250 MB).
- **Same-version caveat.** Both sides speak Pi's RPC protocol; keep Pi versions close.
- **Tailcat is pre-1.0.** Its CLI flags and wire format may change. Pin a version.
- Windows may flag the downloaded release archive as a trojan (Go binaries in a zip
  heuristically). Verify the checksum from `checksums.txt` if your scanner complains.

## Development

```bash
node test/bridge.test.ts    # bridge + RPC protocol with a stub Pi (fast, no network)
node test/real-pi.test.ts   # one real Pi child through the bridge
node test/install.test.ts   # download + verify + install tailcat
node test/tunnel.test.ts    # bridge + tailcat serve + tailcat client + real Pi
node test/e2e.test.ts       # two real Pi processes driven through RPC mode
node test/session-scope.test.ts  # /new destroys remote sub-agents, endpoint survives
node test/watchdog.test.ts       # dead remotes are probed and reaped, live ones survive
node test/log.test.ts            # rotation, level filtering, line clipping
```

`test/tunnel.test.ts <tc-addr[@port]>` also works in client mode against a remote sub-agent you
started by hand, which is the useful form for a real two-machine check.

`bridge`, `watchdog`, `log`, and `real-pi` run offline against a stub Pi. `tunnel`, `e2e`,
and `install` need a real `tailcat` binary, and `install` also needs network access to
GitHub — they are not CI-friendly without a provisioned binary.

Set `PI_TAILCAT_TEST_VERBOSE=1` to echo bridge and tunnel logs in the tests. See
[Logs](#logs) for where the extension writes its own log and how it is bounded.

### Wire protocol

The local agent opens a tunnel connection and sends one JSON line before anything else:

```json
{"id":"hello-1","type":"hello","v":1,"cwd":"/home/me/proj","name":"main",
 "ephemeral":false,"trust":"approve","model":"anthropic/claude-sonnet-4","args":[]}
```

The bridge replies with a normal RPC response (`command: "hello"`), then everything in both
directions is plain Pi RPC. Nothing else is invented, so a raw
`tailcat serve exec -- pi --mode rpc` tunnel is compatible in spirit and useful for debugging.
