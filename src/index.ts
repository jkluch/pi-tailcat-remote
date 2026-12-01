import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { startBridge, type BridgeHandle } from "./bridge.ts";
import { copyToClipboardSafely, readClipboardText } from "./clipboard.ts";
import { agentDir, loadConfig, type Config } from "./config.ts";
import { makeLog, withPrefix } from "./log.ts";
import { resolvePiLaunch } from "./pi-bin.ts";
import { RemoteSession, type PromptProgress } from "./remote.ts";
import { extractAddress, joinAddressTokens, parseTarget, preferComplete, shareString, shortAddress, type RemoteTarget } from "./target.ts";
import type { RpcRecord } from "./rpc.ts";
import { installTailcat, resolveTailcatBin, startTailcatServe, TAILCAT_INSTALL_HINT, type TailcatServer } from "./tailcat.ts";

const STATUS_KEY = "tailcat-remote";

interface ServeState {
	port: number;
	address: string;
	bridge: BridgeHandle;
	tailcat: TailcatServer;
}

interface PersistentState {
	lastTarget?: RemoteTarget;
}

/** Minimal POSIX-ish argv splitter: enough for `/tailcat connect "addr" --model x`. */
function splitArgs(input: string): string[] {
	const out: string[] = [];
	let current = "";
	let quote: '"' | "'" | null = null;
	let touched = false;
	for (const char of input) {
		if (quote) {
			if (char === quote) quote = null;
			else current += char;
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			touched = true;
			continue;
		}
		if (/\s/.test(char)) {
			if (current.length > 0 || touched) {
				out.push(current);
				current = "";
				touched = false;
			}
			continue;
		}
		current += char;
	}
	if (current.length > 0 || touched) out.push(current);
	return out;
}

function parseFlags(argv: string[]): { flags: Record<string, string | true>; positional: string[] } {
	const flags: Record<string, string | true> = {};
	const positional: string[] = [];
	for (let index = 0; index < argv.length; index++) {
		const token = argv[index];
		if (token.startsWith("--")) {
			const name = token.slice(2);
			const next = argv[index + 1];
			if (next !== undefined && !next.startsWith("--")) {
				flags[name] = next;
				index++;
			} else {
				flags[name] = true;
			}
			continue;
		}
		positional.push(token);
	}
	return { flags, positional };
}

function flagNumber(flags: Record<string, string | true>, name: string): number | undefined {
	const raw = flags[name];
	if (typeof raw !== "string") return undefined;
	const value = Number(raw);
	return Number.isInteger(value) && value > 0 && value < 65536 ? value : undefined;
}

function flagString(flags: Record<string, string | true>, name: string): string | undefined {
	const raw = flags[name];
	return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

/** Accept `tcAddr`, `tcAddr@43117`, or a bare DNS name with a TXT record. */
/**
 * Pi rebuilds the extension instance when a session is replaced, so closure
 * state does not survive `/new`. The endpoint is deliberately kept on
 * `globalThis`: the address belongs to the Pi process, while remote sub-agent
 * sessions stay session-scoped and are always torn down.
 */
const ENDPOINT_KEY = Symbol.for("pi-tailcat-remote.endpoint.v1");

function processEndpoint(): RemoteTarget | undefined {
	return (globalThis as Record<symbol, RemoteTarget | undefined>)[ENDPOINT_KEY];
}

function setProcessEndpoint(next: RemoteTarget | undefined): void {
	(globalThis as Record<symbol, RemoteTarget | undefined>)[ENDPOINT_KEY] = next;
}

function statePath(): string {
	return join(agentDir(), "pi-tailcat-remote-state.json");
}

function readState(): PersistentState {
	try {
		if (!existsSync(statePath())) return {};
		return JSON.parse(readFileSync(statePath(), "utf8")) as PersistentState;
	} catch {
		return {};
	}
}

function writeState(state: PersistentState): void {
	try {
		writeFileSync(statePath(), `${JSON.stringify(state, null, 2)}\n`, "utf8");
	} catch {
		// Non-fatal: state is a convenience cache.
	}
}

type UiResponder = (record: RpcRecord, respond: (response: Record<string, unknown>) => void) => void;

export default function tailcatRemote(pi: ExtensionAPI) {
	const cfg: Config = loadConfig();
	const log = makeLog(cfg, "tailcat-remote");

	let serving: ServeState | undefined;
	let target: RemoteTarget | undefined = processEndpoint() ?? (cfg.persistTarget ? readState().lastTarget : undefined);
	let activeCtx: any;
	let sessionCounter = 0;
	const remotes = new Map<string, RemoteSession>();

	function configTarget(): RemoteTarget | undefined {
		if (target) return target;
		const env = process.env.PI_TAILCAT_REMOTE_ADDR;
		if (!env) return undefined;
		try {
			target = parseTarget(env, undefined, cfg.bridgePort);
			return target;
		} catch (error) {
			log(`ignoring PI_TAILCAT_REMOTE_ADDR: ${String(error)}`);
			return undefined;
		}
	}

	/**
	 * The endpoint is part of this Pi process's state, not of a conversation:
	 * it survives `/new` (same process, same closure) but not a restart unless
	 * `persistTarget` is enabled. Remote sub-agent sessions never survive `/new`.
	 */
	function setTarget(next: RemoteTarget | undefined): void {
		target = next;
		setProcessEndpoint(next);
		if (cfg.persistTarget) writeState(next ? { lastTarget: next } : {});
	}

	function requireTailcat(): string {
		const bin = resolveTailcatBin(cfg);
		if (!bin) throw new Error(`tailcat binary not found.\n${TAILCAT_INSTALL_HINT}`);
		return bin;
	}

	function refreshStatus(ctx: any): void {
		if (!ctx?.hasUI) return;
		const parts: string[] = [];
		if (serving) parts.push(`serving ${shortAddress(serving.address)}:${serving.port}`);
		for (const [name, session] of remotes) {
			if (session.isClosed) continue;
			parts.push(`${name}${session.busy ? "*" : ""}`);
		}
		ctx.ui.setStatus(STATUS_KEY, parts.length > 0 ? `tailcat: ${parts.join(" · ")}` : undefined);
	}

	/**
	 * Forward a remote extension dialog to the local user, or apply the
	 * configured policy. The remote agent stays blocked until we answer, so
	 * every dialog path here terminates in exactly one response.
	 */
	function makeUiResponder(): UiResponder {
		return (record, respond) => {
			const ctx = activeCtx;
			const hasUI = Boolean(ctx?.hasUI);
			const policy = hasUI ? cfg.remoteUi : "deny";
			const method = String(record.method ?? "");
			const id = record.id;
			const cancelled = () => respond({ type: "extension_ui_response", id, cancelled: true });

			void (async () => {
				try {
					switch (method) {
						case "notify":
							if (hasUI) ctx.ui.notify(`remote: ${String(record.message ?? "")}`, record.notifyType ?? "info");
							return;
						case "setStatus":
							if (hasUI && typeof record.statusText === "string" && record.statusText) {
								ctx.ui.setStatus(`${STATUS_KEY}-remote`, `remote: ${record.statusText}`);
							}
							return;
						case "confirm": {
							if (policy === "allow") return respond({ type: "extension_ui_response", id, confirmed: true });
							if (policy === "deny") return respond({ type: "extension_ui_response", id, confirmed: false });
							const ok = await ctx.ui.confirm(
								`Remote: ${String(record.title ?? "Confirm")}`,
								String(record.message ?? ""),
								{ timeout: 120_000, blockedKind: "permission" },
							);
							respond({ type: "extension_ui_response", id, confirmed: Boolean(ok) });
							return;
						}
						case "select": {
							const options = Array.isArray(record.options) ? record.options.map(String) : [];
							if (options.length === 0) return cancelled();
							if (policy === "allow") return respond({ type: "extension_ui_response", id, value: options[0] });
							if (policy === "deny") return cancelled();
							const choice = await ctx.ui.select(`Remote: ${String(record.title ?? "Select")}`, options, {
								timeout: 120_000,
							});
							if (choice === undefined) return cancelled();
							respond({ type: "extension_ui_response", id, value: choice });
							return;
						}
						case "input": {
							if (!hasUI) return cancelled();
							const value = await ctx.ui.input(
								`Remote: ${String(record.title ?? "Input")}`,
								String(record.placeholder ?? ""),
								{ timeout: 120_000 },
							);
							if (value === undefined) return cancelled();
							respond({ type: "extension_ui_response", id, value });
							return;
						}
						case "editor": {
							if (!hasUI) return cancelled();
							const value = await ctx.ui.editor(
								`Remote: ${String(record.title ?? "Edit")}`,
								String(record.prefill ?? ""),
							);
							if (value === undefined) return cancelled();
							respond({ type: "extension_ui_response", id, value });
							return;
						}
						default:
							// Fire-and-forget methods we do not render locally.
							return;
					}
				} catch (error) {
					log.error?.(`[ui] failed to answer ${method}: ${String(error)}`);
					cancelled();
				}
			})();
		};
	}

	async function connectSession(
		name: string,
		remoteTarget: RemoteTarget,
		options: { cwd?: string; model?: string; thinking?: string; ephemeral?: boolean } = {},
	): Promise<RemoteSession> {
		const session = await RemoteSession.connect(name, {
			tailcatBin: requireTailcat(),
			address: remoteTarget.address,
			port: remoteTarget.port,
			cwd: options.cwd ?? remoteTarget.cwd,
			name: name === "main" ? undefined : name,
			ephemeral: options.ephemeral,
			model: options.model,
			thinking: options.thinking,
			trust: cfg.remoteTrust,
			helloTimeoutMs: cfg.helloTimeoutMs,
			log: withPrefix(log, `[${name}]`),
			onUiRequest: makeUiResponder(),
		});
		remotes.set(name, session);
		return session;
	}

	async function ensureSession(
		name: string,
		ctx: any,
		options: { cwd?: string; model?: string; thinking?: string; ephemeral?: boolean } = {},
	): Promise<RemoteSession> {
		const existing = remotes.get(name);
		if (existing && !existing.isClosed) return existing;
		const remoteTarget = configTarget();
		if (!remoteTarget) {
			throw new Error(
				"No remote Pi is connected. Run /tailcat connect <tc-addr[@port]> on this machine first, or set PI_TAILCAT_REMOTE_ADDR.",
			);
		}
		const session = await connectSession(name, remoteTarget, options);
		refreshStatus(ctx);
		return session;
	}

	async function teardown(): Promise<void> {
		const sessions = [...remotes.values()];
		remotes.clear();
		await Promise.all(sessions.map((session) => session.close()));
		if (serving) {
			const current = serving;
			serving = undefined;
			current.tailcat.stop();
			await current.bridge.close();
		}
	}

	// ---------------------------------------------------------------- commands

	pi.registerCommand("tailcat", {
		description: "Tailcat tunnel between Pi instances: serve, connect, status, stop, doctor, install, ask",
		getArgumentCompletions: (prefix: string) => {
			const subs = ["serve", "connect", "status", "stop", "doctor", "install", "ask"];
			return subs.filter((sub) => sub.startsWith(prefix)).map((sub) => ({ value: sub, label: sub }));
		},
		handler: async (args: string, ctx: any) => {
			activeCtx = ctx;
			const argv = splitArgs(args ?? "");
			const sub = (argv.shift() ?? "status").toLowerCase();
			const { flags, positional } = parseFlags(argv);

			try {
				switch (sub) {
					case "serve": {
						if (serving) {
							ctx.ui.notify(`Already serving at ${shareString(serving.port, serving.address)}`, "warning");
							return;
						}
						const bin = requireTailcat();
						const launch = resolvePiLaunch(cfg);
						const requestedPort = flagNumber(flags, "port") ?? cfg.bridgePort;
						const serveCwd = flagString(flags, "cwd") ?? ctx.cwd;

						const open = (port: number) =>
							startBridge({
								port,
								launch,
								defaultCwd: serveCwd,
								helloTimeoutMs: cfg.helloTimeoutMs,
								extraArgs: cfg.extraPiArgs,
								watchdog:
									cfg.watchdogIdleMs > 0
										? {
												intervalMs: Math.min(15_000, Math.max(1_000, Math.floor(cfg.watchdogIdleMs / 3))),
												idleMs: cfg.watchdogIdleMs,
												timeoutMs: cfg.watchdogTimeoutMs,
											}
										: false,
								log,
							});

						let bridge: BridgeHandle;
						try {
							bridge = await open(requestedPort);
						} catch (error) {
							log(`bridge on port ${requestedPort} failed (${String(error)}); using an ephemeral port`);
							bridge = await open(0);
						}

						const tailcat = startTailcatServe({ bin, port: bridge.port, log });
						let address: string;
						try {
							address = await tailcat.address;
						} catch (error) {
							tailcat.stop();
							await bridge.close();
							throw error;
						}

						serving = { port: bridge.port, address, bridge, tailcat };
						refreshStatus(ctx);

						const command = `/tailcat connect ${shareString(serving.port, address)}`;
						const copied = await copyToClipboardSafely(command);
						ctx.ui.notify(
							[
								copied ? "Tailcat server ready. The connect command is on your clipboard." : "Tailcat server ready.",
								"",
								command,
								"",
								"Run it on the local agent. The address is a credential — share it only with the machine you want to reach.",
							].join("\n"),
							"info",
						);
						return;
					}

					case "connect": {
						// A wrapped paste arrives as several tokens; rejoin them before
						// anything treats the tail as a port number.
						const joined = joinAddressTokens(positional);
						let raw = joined.raw;
						if (!raw) {
							// Nothing submitted: the address is probably already on the clipboard.
							const clip = readClipboardText();
							const found = clip ? extractAddress(clip) : undefined;
							if (!found) {
								throw new Error(
									"usage: /tailcat connect <tc-addr[@port]> [--model m] [--cwd dir]\n" +
										"Or copy the address first, then run /tailcat connect with no argument to read it from the clipboard.",
								);
							}
							raw = found;
							ctx.ui.notify("Read the address from the clipboard.", "info");
						} else {
							// The paste may still be short even after rejoining, for example if
							// the block was cut off. A clipboard address that extends what was
							// submitted is the complete one.
							const clip = readClipboardText();
							const rescued = preferComplete(raw, clip ? extractAddress(clip) : undefined);
							if (rescued) {
								raw = rescued;
								ctx.ui.notify("The pasted address was incomplete; using the full one from the clipboard.", "warning");
							}
						}
						const parsed = parseTarget(raw, joined.port, cfg.bridgePort);
						parsed.cwd = flagString(flags, "cwd");
						setTarget(parsed);

						const existing = remotes.get("main");
						if (existing) {
							await existing.close();
							remotes.delete("main");
						}

						const session = await connectSession("main", parsed, {
							cwd: parsed.cwd,
							model: flagString(flags, "model"),
							thinking: flagString(flags, "thinking"),
						});
						refreshStatus(ctx);

						const state = (await session.state()) ?? {};
						const model = (state.model as { id?: string } | undefined)?.id;
						ctx.ui.notify(
							[
								`Connected to remote Pi pid=${session.hello.pid} in ${session.hello.cwd}`,
								model ? `model: ${model}` : undefined,
								typeof state.sessionFile === "string" ? `transcript: ${state.sessionFile}` : undefined,
								`Your agent can now run sub-agents on the connected machine via the remote_pi tool, or manually with the /tailcat ask <prompt>.`,
							]
								.filter(Boolean)
								.join("\n"),
							"info",
						);
						return;
					}

					case "status": {
						const lines: string[] = [];
						lines.push(
							serving
								? `serving: ${shareString(serving.port, serving.address)} (${serving.bridge.sessionCount()} live remote session(s))`
								: "serving: no",
						);
						const remoteTarget = configTarget();
						lines.push(
							remoteTarget ? `target: ${shareString(remoteTarget.port, remoteTarget.address)}` : "target: none",
						);
						if (remotes.size === 0) {
							lines.push("sessions: none");
						} else {
							for (const [name, session] of remotes) {
								const state = await session.state();
								const model = (state?.model as { id?: string } | undefined)?.id;
								lines.push(
									`session ${name}: pid=${session.hello.pid} cwd=${session.hello.cwd}${model ? ` model=${model}` : ""}${session.isClosed ? " (closed)" : ""}`,
								);
							}
						}
						ctx.ui.notify(lines.join("\n"), "info");
						return;
					}

					case "stop": {
						await teardown();
						setTarget(undefined);
						refreshStatus(ctx);
						ctx.ui.notify("Tailcat tunnel stopped and the target address was forgotten.", "info");
						return;
					}

					case "doctor": {
						const bin = resolveTailcatBin(cfg);
						let launch: string;
						try {
							launch = resolvePiLaunch(cfg).description;
						} catch (error) {
							launch = `MISSING (${error instanceof Error ? error.message : String(error)})`;
						}
						ctx.ui.notify(
							[
								`tailcat: ${bin ?? "MISSING — run /tailcat install"}`,
								`pi: ${launch}`,
								`node: ${process.version} (${process.platform}/${process.arch})`,
								`bridge port: ${cfg.bridgePort}`,
								`remote UI policy: ${cfg.remoteUi}`,
								`remote trust: ${cfg.remoteTrust}`,
								`logs: ${cfg.logDir}`,
							].join("\n"),
							bin ? "info" : "warning",
						);
						return;
					}

					case "install": {
						ctx.ui.notify("Downloading the official tailcat release…", "info");
						const installed = await installTailcat(log);
						ctx.ui.notify(`Installed tailcat at ${installed}`, "info");
						return;
					}

					case "ask": {
						const message = positional.join(" ").trim();
						if (!message) throw new Error("usage: /tailcat ask <prompt>");
						const session = await ensureSession("main", ctx);
						if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, "tailcat: remote turn running");
						try {
							const result = await session.prompt(message, {
								timeoutMs: cfg.promptTimeoutMs,
								onProgress: (progress: PromptProgress) => {
									if (!ctx.hasUI) return;
									ctx.ui.setStatus(
										STATUS_KEY,
										`tailcat: ${progress.note}${progress.text ? ` · ${progress.text.length} chars` : ""}`,
									);
								},
							});
							ctx.ui.notify(result.text.trim() || "(no assistant text)", "info");
						} finally {
							refreshStatus(ctx);
						}
						return;
					}

					default:
						throw new Error(`unknown subcommand "${sub}". Try: serve, connect, status, stop, doctor, install, ask`);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				log.error?.(`command ${sub} failed: ${message}`);
				ctx.ui.notify(message, "error");
			}
		},
	});

	// ------------------------------------------------------------------- tool

	pi.registerTool({
		name: "remote_pi",
		label: "Remote Pi",
		description:
			"Run a task with a Pi agent on another machine over an established Tailcat tunnel. " +
			"The remote agent has its own shell, filesystem, and models, so use it for work that must happen on that machine. " +
			"Requires a /tailcat connect earlier in this Pi process.",
		promptSnippet: "Delegate a task to a Pi agent on another machine over a Tailcat tunnel",
		promptGuidelines: [
			"Use remote_pi when the user wants work done on the machine connected with /tailcat connect rather than on this machine.",
			'Use remote_pi with session: "new" for independent parallel tasks; omit session to continue the default remote session.',
		],
		parameters: Type.Object({
			prompt: Type.String({ description: "Task or question for the remote Pi agent." }),
			session: Type.Optional(
				Type.String({
					description: 'Remote session name. Omit for the default session; use "new" to start an independent one.',
				}),
			),
			cwd: Type.Optional(
				Type.String({ description: "Working directory on the remote machine. Only used when the session is created." }),
			),
			model: Type.Optional(Type.String({ description: "Remote model, e.g. provider/model. Only used when creating a session." })),
			thinking: Type.Optional(Type.String({ description: "Remote thinking level. Only used when creating a session." })),
			ephemeral: Type.Optional(Type.Boolean({ description: "Do not persist the remote session to disk." })),
			timeoutMs: Type.Optional(Type.Number({ description: "Turn timeout in milliseconds." })),
		}),

		async execute(_toolCallId: string, params: any, signal: any, onUpdate: any, ctx: any) {
			activeCtx = ctx;
			const timeoutMs = Math.min(Math.max(Number(params.timeoutMs) || cfg.promptTimeoutMs, 5_000), 6 * 3_600_000);
			const requested = typeof params.session === "string" ? params.session.trim() : "";
			const name = requested === "new" ? `s${++sessionCounter}` : requested || "main";

			const session = await ensureSession(name, ctx, {
				cwd: typeof params.cwd === "string" ? params.cwd : undefined,
				model: typeof params.model === "string" ? params.model : undefined,
				thinking: typeof params.thinking === "string" ? params.thinking : undefined,
				ephemeral: params.ephemeral === true,
			});

			const startedAt = Date.now();
			let lastUpdateAt = 0;

			try {
				const result = await session.prompt(String(params.prompt ?? ""), {
					timeoutMs,
					signal,
					onProgress: (progress) => {
						const now = Date.now();
						if (now - lastUpdateAt < 400) return;
						lastUpdateAt = now;
						const tail = progress.text.length > 1500 ? `…${progress.text.slice(-1500)}` : progress.text;
						onUpdate?.({
							content: [{ type: "text", text: `remote [${name}] ${progress.note}${tail ? `\n\n${tail}` : ""}` }],
							details: { session: name, note: progress.note },
						});
					},
				});

				const state = (result.state ?? {}) as { model?: { id?: string }; sessionFile?: string };
				const stats = (result.stats ?? {}) as { tokens?: { total?: number }; sessionFile?: string };
				const footer = [
					`remote session ${name}`,
					state.model?.id ? `model ${state.model.id}` : undefined,
					typeof stats.tokens?.total === "number" ? `${stats.tokens.total} tokens` : undefined,
					stats.sessionFile ?? state.sessionFile,
					`${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
				]
					.filter(Boolean)
					.join(" · ");

				const body = result.text.trim() || "(the remote agent produced no text)";
				return {
					content: [{ type: "text", text: `${body}\n\n---\n${footer}` }],
					details: { session: name, remote: session.hello, state: result.state, stats: result.stats },
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				log.error?.(`remote_pi ${name} failed: ${message}`);
				if (session.isClosed) remotes.delete(name);
				throw new Error(`remote_pi [${name}]: ${message}`);
			} finally {
				refreshStatus(ctx);
			}
		},
	});

	// --------------------------------------------------------------- lifecycle

	pi.on("session_shutdown", async () => {
		// Session replacement builds a new extension instance, so always release
		// the tunnels: the old instance cannot be reached again.
		await teardown();
	});

	log(`loaded tailcat=${resolveTailcatBin(cfg) ?? "missing"} bridgePort=${cfg.bridgePort}`);
}
