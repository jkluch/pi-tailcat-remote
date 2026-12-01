import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import net from "node:net";
import type { PiLaunch } from "./pi-bin.ts";
import type { LogSink } from "./log.ts";
import { LineDecoder } from "./rpc.ts";
import {
	helloFailure,
	helloSuccess,
	PROTOCOL_VERSION,
	sanitizeRemoteArgs,
	type HelloRequest,
} from "./protocol.ts";

const MAX_HELLO_BYTES = 64 * 1024;

export interface BridgeOptions {
	/** Interface to bind. Default 127.0.0.1. */
	host?: string;
	/** Local port to bind. Default 0 (ephemeral). */
	port?: number;
	/** How to start the remote-side Pi. */
	launch: PiLaunch;
	/** Extra argv applied to every child Pi. */
	extraArgs?: string[];
	/** Default working directory when the local agent does not ask for one. */
	defaultCwd: string;
	helloTimeoutMs: number;
	/**
	 * Detect a remote Pi that stopped responding (dead tunnel, wedged agent).
	 * A silent child is probed with `get_state`; an unanswered probe means the
	 * session is gone, so the child is killed and the connection dropped.
	 */
	watchdog?: { intervalMs: number; idleMs: number; timeoutMs: number } | false;
	log: LogSink;
}

export interface BridgeHandle {
	port: number;
	sessionCount: () => number;
	close: () => Promise<void>;
}

/**
 * A tiny TCP bridge that turns each inbound tunnel connection into one
 * `pi --mode rpc` child process.
 *
 * The local agent sends a JSON `hello` record first; everything after it is a plain
 * Pi RPC stream in both directions. One connection is one remote session, which
 * is what gives us real concurrency: Pi itself only has one active session per
 * process.
 */
export async function startBridge(options: BridgeOptions): Promise<BridgeHandle> {
	const sockets = new Set<net.Socket>();
	const children = new Set<ChildProcess>();
	let closing = false;

	const server = net.createServer((socket) => {
		if (closing) {
			socket.destroy();
			return;
		}
		accept(socket);
	});

	await new Promise<void>((resolve, reject) => {
		const onError = (error: Error) => reject(error);
		server.once("error", onError);
		server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => {
			server.off("error", onError);
			resolve();
		});
	});

	const addressInfo = server.address();
	if (!addressInfo || typeof addressInfo === "string") {
		server.close();
		throw new Error("bridge did not bind a TCP port");
	}
	const port = addressInfo.port;
	options.log(`[bridge] listening on 127.0.0.1:${port}`);

	function accept(socket: net.Socket): void {
		sockets.add(socket);
		socket.setNoDelay(true);

		let child: ChildProcess | undefined;
		let buffered: Buffer = Buffer.alloc(0);

		let ackSent = false;
		let ended = false;

		const finish = (message?: string, id?: string) => {
			if (ended) return;
			ended = true;
			clearTimeout(helloTimer);
			if (message !== undefined) {
				try {
					socket.write(helloFailure(id, message));
				} catch {
					// ignore
				}
			}
			socket.end();
			setTimeout(() => socket.destroy(), 1000).unref?.();
		};

		const helloTimer = setTimeout(() => finish("handshake timed out"), options.helloTimeoutMs);

		const detach = () => {
			socket.off("data", onHelloData);
			socket.off("close", onClose);
			socket.off("error", onError);
		};

		const onClose = () => {
			clearTimeout(helloTimer);
			sockets.delete(socket);
			if (child && child.exitCode === null) {
				options.log("[bridge] client disconnected, stopping child");
				killChild(child);
			}
		};

		const onError = (error: Error) => {
			options.log.debug?.(`[bridge] socket error: ${error.message}`);
			onClose();
		};

		const onHelloData = (chunk: Buffer) => {
			buffered = Buffer.concat([buffered, chunk]);
			if (buffered.length > MAX_HELLO_BYTES) {
				finish("hello record too large");
				return;
			}
			const newline = buffered.indexOf(0x0a);
			if (newline === -1) return;

			let line = buffered.subarray(0, newline).toString("utf8");
			if (line.endsWith("\r")) line = line.slice(0, -1);
			const rest = buffered.subarray(newline + 1);
			buffered = Buffer.alloc(0);
			socket.off("data", onHelloData);

			let hello: HelloRequest;
			try {
				hello = JSON.parse(line) as HelloRequest;
			} catch {
				finish("first record must be a JSON hello record");
				return;
			}
			if (hello?.type !== "hello") {
				finish(`expected a hello record, got ${String(hello?.type ?? "nothing")}`, hello?.id);
				return;
			}
			if (hello.v !== PROTOCOL_VERSION) {
				finish(`protocol mismatch: local agent speaks v${String(hello.v)}, remote sub-agent speaks v${PROTOCOL_VERSION}`, hello.id);
				return;
			}

			clearTimeout(helloTimer);


			let launched: { proc: ChildProcess; stopWatchdog: () => void };
			try {
				launched = launchChild(hello);
			} catch (error) {
				finish(error instanceof Error ? error.message : String(error), hello.id);
				return;
			}
			const proc = launched.proc;
			child = proc;
			children.add(proc);

			socket.on("data", (chunk: Buffer) => {
				proc.stdin?.write(chunk);
			});
			if (rest.length > 0) proc.stdin?.write(rest);

			proc.on("exit", (code, signal) => {
				launched.stopWatchdog();
				options.log(`[bridge] remote Pi pid=${proc.pid} exited (code ${code}, signal ${signal})`);
				children.delete(proc);
				socket.end();
			});
			proc.on("error", (error) => {
				options.log(`[bridge] child error: ${error.message}`);
				if (!ackSent) finish(`failed to start remote Pi: ${error.message}`, hello.id);
			});
		};

		function launchChild(hello: HelloRequest): { proc: ChildProcess; stopWatchdog: () => void } {
			const cwd = resolveCwd(hello.cwd);
			const args = [...options.launch.args, "--mode", "rpc"];

			const trust = hello.trust ?? "inherit";
			if (trust === "approve") args.push("--approve");
			if (trust === "no-approve") args.push("--no-approve");
			if (hello.ephemeral) args.push("--no-session");
			if (hello.name) args.push("--name", hello.name);
			if (hello.model) args.push("--model", hello.model);
			if (hello.thinking) args.push("--thinking", hello.thinking);
			args.push(...(options.extraArgs ?? []));
			args.push(...sanitizeRemoteArgs(hello.args));

			const proc = spawn(options.launch.command, args, {
				cwd,
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
				env: { ...process.env },
			});

			proc.on("spawn", () => {
				options.log(`[bridge] spawned remote Pi pid=${proc.pid} cwd=${cwd}`);
				ackSent = true;
				try {
					socket.write(
						helloSuccess(hello.id, {
							pid: proc.pid ?? 0,
							cwd,
							pi: options.launch.description,
							version: PROTOCOL_VERSION,
						}),
					);
				} catch (error) {
					options.log(`[bridge] hello write failed: ${String(error)}`);
				}
			});

			// Forward line by line so the watchdog can swallow its own probe
			// responses instead of leaking them into the local agent's RPC stream.
			const childDecoder = new LineDecoder();
			let lastActivity = Date.now();
			let probeId: string | undefined;
			let probeDeadline = 0;
			let probeSeq = 0;
			let watchdogTimer: ReturnType<typeof setInterval> | undefined;

			const stopWatchdog = () => {
				if (watchdogTimer) clearInterval(watchdogTimer);
				watchdogTimer = undefined;
			};

			proc.stdout?.on("data", (chunk: Buffer) => {
				lastActivity = Date.now();
				for (const line of childDecoder.push(chunk)) {
					if (probeId && line.includes(probeId)) {
						try {
							const record = JSON.parse(line) as { type?: string; id?: string };
							if (record?.type === "response" && record.id === probeId) {
								probeId = undefined;
								continue;
							}
						} catch {
							// Not JSON, or not our probe: fall through and forward.
						}
					}
					if (socket.destroyed) return;
					socket.write(`${line}
`);
				}
			});

			const watchdog = options.watchdog;
			if (watchdog) {
				watchdogTimer = setInterval(() => {
					if (socket.destroyed || proc.exitCode !== null) {
						stopWatchdog();
						return;
					}
					const now = Date.now();
					if (probeId) {
						if (now < probeDeadline) return;
						options.log.error?.(
							`[bridge] watchdog: remote Pi pid=${proc.pid} did not answer a probe within ${watchdog.timeoutMs}ms; killing it`,
						);
						stopWatchdog();
						try {
							proc.kill("SIGKILL");
						} catch {
							// ignore
						}
						socket.destroy();
						return;
					}
					if (now - lastActivity < watchdog.idleMs) return;
					probeId = `bridge-probe-${++probeSeq}`;
					probeDeadline = now + watchdog.timeoutMs;
					options.log.debug?.(`[bridge] watchdog: probing idle remote Pi pid=${proc.pid}`);
					try {
						proc.stdin?.write(`${JSON.stringify({ id: probeId, type: "get_state" })}
`);
					} catch (error) {
						options.log.error?.(`[bridge] watchdog: probe write failed: ${String(error)}`);
					}
				}, watchdog.intervalMs);
				watchdogTimer.unref?.();
			}
			proc.stderr?.on("data", (chunk: Buffer) => {
				const text = chunk.toString("utf8").trim();
				if (text) options.log(`[child] ${text}`);
			});
			proc.stdin?.on("error", () => {
				// The socket closing races with in-flight writes; ignore EPIPE.
			});

			return { proc, stopWatchdog };
		}

		function resolveCwd(requested: string | undefined): string {
			if (requested && typeof requested === "string") {
				try {
					if (statSync(requested).isDirectory()) return requested;
					options.log(`[bridge] requested cwd is not a directory: ${requested}`);
				} catch {
					options.log(`[bridge] requested cwd does not exist: ${requested}`);
				}
			}
			return options.defaultCwd;
		}

		socket.on("data", onHelloData);
		socket.on("close", onClose);
		socket.on("error", onError);
		socket.on("end", () => {
			// The local agent shut its sending side (a graceful disconnect). Ask the
			// remote Pi to shut down; closing stdin is Pi's orderly shutdown.
			options.log("[bridge] local agent half-closed, shutting the child down");
			try {
				child?.stdin?.end();
			} catch {
				// ignore
			}
			socket.end();
		});
	}

	return {
		port,
		sessionCount: () => children.size,
		close: async () => {
			closing = true;
			await new Promise<void>((resolve) => server.close(() => resolve()));
			for (const socket of sockets) {
				try {
					socket.destroy();
				} catch {
					// ignore
				}
			}
			sockets.clear();
			for (const child of children) killChild(child);
			children.clear();
		},
	};
}

function killChild(child: ChildProcess): void {
	try {
		child.kill();
	} catch {
		// ignore
	}
	const timer = setTimeout(() => {
		try {
			child.kill("SIGKILL");
		} catch {
			// ignore
		}
	}, 5000);
	timer.unref?.();
}
