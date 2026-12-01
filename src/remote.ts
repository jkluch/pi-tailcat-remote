import { spawn, type ChildProcess } from "node:child_process";
import { type LogSink, withPrefix } from "./log.ts";
import { deferred, LineDecoder, RpcChannel, withTimeout, type RpcRecord } from "./rpc.ts";
import { PROTOCOL_VERSION, type HelloRequest, type HelloResponseData } from "./protocol.ts";

export interface RemoteConnectOptions {
	tailcatBin: string;
	address: string;
	port: number;
	cwd?: string;
	name?: string;
	ephemeral?: boolean;
	trust?: "approve" | "no-approve" | "inherit";
	model?: string;
	thinking?: string;
	args?: string[];
	helloTimeoutMs: number;
	log: LogSink;
	/** Answer a remote extension dialog. Call `respond` exactly once (or never for fire-and-forget). */
	onUiRequest: (record: RpcRecord, respond: (response: Record<string, unknown>) => void) => void;
}

export interface PromptProgress {
	/** Streaming assistant text so far in this turn. */
	text: string;
	/** Human-readable "what is happening now" note. */
	note: string;
}

export interface PromptOptions {
	timeoutMs: number;
	signal?: AbortSignal;
	onProgress?: (progress: PromptProgress) => void;
}

export interface PromptResult {
	text: string;
	aborted: boolean;
	state: Record<string, unknown> | null;
	stats: Record<string, unknown> | null;
}

interface SettleWaiter {
	seq: number;
	resolve: () => void;
}

/**
 * One remote Pi, reached through one Tailcat client process.
 *
 * Because `pi --mode rpc` owns exactly one active session, a RemoteSession is
 * also one remote session: create more of them for parallel work.
 */
export class RemoteSession {
	readonly id: string;
	readonly address: string;
	readonly port: number;
	readonly hello: HelloResponseData;

	private readonly child: ChildProcess;
	private readonly channel: RpcChannel;
	private readonly log: LogSink;
	private readonly settleWaiters = new Set<SettleWaiter>();
	private settleSeq = 0;
	private tail: Promise<unknown> = Promise.resolve();
	private text = "";
	private note = "";

	private constructor(
		id: string,
		options: RemoteConnectOptions,
		child: ChildProcess,
		channel: RpcChannel,
		hello: HelloResponseData,
	) {
		this.id = id;
		this.address = options.address;
		this.port = options.port;
		this.child = child;
		this.channel = channel;
		this.hello = hello;
		this.log = options.log;
	}

	static async connect(id: string, options: RemoteConnectOptions): Promise<RemoteSession> {
		const child = spawn(options.tailcatBin, [options.address, String(options.port)], {
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});

		let remote: RemoteSession | undefined;

		const channel: RpcChannel = new RpcChannel({
			write: (line) => {
				child.stdin?.write(line);
			},
			onEvent: (record) => {
				remote?.handleEvent(record);
			},
			onUiRequest: (record) => {
				options.onUiRequest(record, (response) => channel.send(response));
			},
			onLog: withPrefix(options.log, "[rpc]"),
			onClose: (error) => {
				options.log(`[rpc] closed${error ? `: ${error.message}` : ""}`);
			},
		});

		const decoder = new LineDecoder();
		const stderrTail: string[] = [];

		child.stderr?.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8").trim();
			if (!text) return;
			stderrTail.push(text);
			if (stderrTail.length > 40) stderrTail.shift();
			options.log(`[tailcat] ${text}`);
		});
		child.stdin?.on("error", () => {
			// EPIPE while tearing down is expected.
		});

		child.stdout?.on("data", (chunk: Buffer) => {
			for (const line of decoder.push(chunk)) channel.handleLine(line);
		});

		const exited = deferred<Error>();
		child.on("error", (error) => {
			const wrapped = new Error(`tailcat client failed: ${error.message}`);
			channel.close(wrapped);
			exited.resolve(wrapped);
		});
		child.on("exit", (code, signal) => {
			const detail = stderrTail.slice(-5).join(" | ");
			const error = new Error(
				`tailcat client exited (code ${code}, signal ${signal})${detail ? `: ${detail}` : ""}`,
			);
			channel.close(error);
			exited.resolve(error);
		});

		const helloRequest: HelloRequest = {
			type: "hello",
			v: PROTOCOL_VERSION,
			cwd: options.cwd,
			name: options.name,
			ephemeral: options.ephemeral,
			trust: options.trust,
			model: options.model,
			thinking: options.thinking,
			args: options.args,
		};

		let hello: HelloResponseData;
		try {
			hello = await Promise.race([
				channel.request<HelloResponseData>("hello", { ...helloRequest }, { timeoutMs: options.helloTimeoutMs }),
				exited.promise.then((error) => {
					throw error;
				}),
			]);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const hint = /timed out/i.test(message)
				? ` — is /tailcat serve still running on the sub-agent machine, and is port ${options.port} the one it printed?`
				: /neither a valid tailcat address nor a DNS name/i.test(message)
					? " — tailcat rejected the address, which usually means the copy lost its last line. Run /tailcat connect with no argument to read the full address from the clipboard."
					: "";
			const wrapped = new Error(
				`could not establish a tunnel to ${options.address.slice(0, 16)}…:${options.port}: ${message}${hint}`,
			);
			channel.close(wrapped);
			try {
				child.kill();
			} catch {
				// ignore
			}
			throw wrapped;
		}

		remote = new RemoteSession(id, options, child, channel, hello);
		options.log(`[session ${id}] connected: pid=${hello.pid} cwd=${hello.cwd} via ${hello.pi}`);
		return remote;
	}

	private handleEvent(record: RpcRecord): void {
		const type = record.type;

		if (type === "agent_settled") {
			this.settleSeq += 1;
			for (const waiter of this.settleWaiters) {
				if (waiter.seq < this.settleSeq) {
					waiter.resolve();
				}
			}
			return;
		}

		if (type === "message_start") {
			const message = record.message as { role?: string } | undefined;
			if (message?.role === "assistant") this.text = "";
			return;
		}

		if (type === "message_update") {
			const update = record.assistantMessageEvent as { type?: string; delta?: string } | undefined;
			if (update?.type === "text_delta" && typeof update.delta === "string") {
				this.text += update.delta;
			}
			return;
		}

		if (type === "tool_execution_start") {
			const tool = String(record.toolName ?? "tool");
			this.note = `running ${tool}`;
			return;
		}

		if (type === "tool_execution_end") {
			const tool = String(record.toolName ?? "tool");
			const failed = record.isError === true;
			this.note = `${failed ? "failed" : "finished"} ${tool}`;
			return;
		}

		if (type === "compaction_start") {
			this.note = "compacting context";
			return;
		}

		if (type === "extension_error") {
			this.note = `extension error: ${String(record.error ?? "")}`;
		}
	}

	/** Serialize turns: one remote session runs one turn at a time. */
	private enqueue<T>(task: () => Promise<T>): Promise<T> {
		const run = this.tail.then(task, task);
		this.tail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	async prompt(message: string, options: PromptOptions): Promise<PromptResult> {
		return this.enqueue(() => this.runPrompt(message, options));
	}

	private async runPrompt(message: string, options: PromptOptions): Promise<PromptResult> {
		this.text = "";
		this.note = "sending prompt";

		const waiter = deferred<void>();
		const entry: SettleWaiter = { seq: this.settleSeq, resolve: () => waiter.resolve() };
		this.settleWaiters.add(entry);

		const onAbort = () => {
			void this.abort();
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		const progressTimer = options.onProgress
			? setInterval(() => {
					options.onProgress?.({ text: this.text, note: this.note });
				}, 250)
			: undefined;

		try {
			const response = await this.channel.request<{ disposition?: string }>(
				"prompt",
				{ message },
				{ timeoutMs: 120_000 },
			);
			const disposition = response?.disposition ?? "started";
			if (disposition !== "handled" && entry.seq >= this.settleSeq) {
				try {
					await withTimeout(
						waiter.promise,
						options.timeoutMs,
						`remote turn did not settle within ${Math.round(options.timeoutMs / 1000)}s`,
					);
				} catch (error) {
					// Leave the remote idle instead of streaming into a dead turn.
					void this.abort();
					throw error;
				}
			}

			const text = await this.lastAssistantText();
			const [state, stats] = await Promise.all([this.safeRequest("get_state"), this.safeRequest("get_session_stats")]);
			return { text, aborted: options.signal?.aborted === true, state, stats };
		} catch (error) {
			if (options.signal?.aborted) {
				return { text: this.text, aborted: true, state: null, stats: null };
			}
			throw error;
		} finally {
			if (progressTimer) clearInterval(progressTimer);
			this.settleWaiters.delete(entry);
			options.signal?.removeEventListener("abort", onAbort);
		}
	}

	async lastAssistantText(): Promise<string> {
		const data = await this.channel.request<{ text?: string | null }>("get_last_assistant_text", {}, { timeoutMs: 30_000 });
		return data?.text ?? this.text;
	}

	async safeRequest<T = Record<string, unknown>>(command: string): Promise<T | null> {
		try {
			return await this.channel.request<T>(command, {}, { timeoutMs: 30_000 });
		} catch (error) {
			this.log(`[session ${this.id}] ${command} failed: ${String(error)}`);
			return null;
		}
	}

	async state(): Promise<Record<string, unknown> | null> {
		return this.safeRequest("get_state");
	}

	async abort(): Promise<void> {
		try {
			await this.channel.request("abort", {}, { timeoutMs: 60_000 });
		} catch (error) {
			this.log.error?.(`[session ${this.id}] abort failed: ${String(error)}`);
		}
	}

	get isClosed(): boolean {
		return this.channel.isClosed;
	}

	get busy(): boolean {
		return this.settleWaiters.size > 0;
	}

	async close(): Promise<void> {
		this.channel.close(new Error("session closed"));

		const exited = new Promise<void>((resolve) => {
			if (this.child.exitCode !== null) return resolve();
			this.child.once("exit", () => resolve());
		});

		// Closing our write side makes tailcat half-close the tunnel connection.
		// The bridge sees EOF, shuts the remote Pi down, and closes its end,
		// which is what actually tears the tunnel down. Killing the client
		// instead leaves the server-side proxy alive until a TCP timeout.
		try {
			this.child.stdin?.end();
		} catch {
			// ignore
		}

		const graceful = await Promise.race([
			exited.then(() => true),
			new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
		]);

		if (!graceful) {
			this.log.error?.(`[session ${this.id}] graceful close timed out; killing the tailcat client`);
			try {
				this.child.kill();
			} catch {
				// ignore
			}
			await Promise.race([
				exited,
				new Promise<void>((resolve) => setTimeout(resolve, 1000)),
			]);
		}
	}
}
