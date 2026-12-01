/**
 * Minimal client for Pi's RPC protocol: JSONL records over any duplex byte
 * stream. Deliberately does not use node:readline, which also splits on
 * U+2028/U+2029 and would corrupt records containing those characters.
 */

import type { LogSink } from "./log.ts";

export type RpcRecord = Record<string, unknown> & { type?: string };

export class LineDecoder {
	private buf: Buffer = Buffer.alloc(0);

	push(chunk: Buffer): string[] {
		this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
		const lines: string[] = [];
		let index = this.buf.indexOf(0x0a);
		while (index !== -1) {
			let line = this.buf.subarray(0, index).toString("utf8");
			this.buf = this.buf.subarray(index + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (line.trim().length > 0) lines.push(line);
			index = this.buf.indexOf(0x0a);
		}
		return lines;
	}

	get pendingBytes(): number {
		return this.buf.length;
	}
}

interface Pending {
	command: string;
	resolve: (data: unknown) => void;
	reject: (error: Error) => void;
	timer?: ReturnType<typeof setTimeout>;
}

export interface RpcChannelOptions {
	write: (line: string) => void;
	onEvent?: (record: RpcRecord) => void;
	onUiRequest?: (record: RpcRecord) => void;
	onLog?: LogSink;
	onClose?: (error?: Error) => void;
}

export class RpcChannel {
	private readonly pending = new Map<string, Pending>();
	private readonly opts: RpcChannelOptions;
	private seq = 0;
	private closed = false;
	private closeError?: Error;

	constructor(opts: RpcChannelOptions) {
		this.opts = opts;
	}

	handleLine(line: string): void {
		let record: RpcRecord;
		try {
			record = JSON.parse(line) as RpcRecord;
		} catch {
			this.opts.onLog?.(`unparseable record: ${line.slice(0, 200)}`);
			return;
		}

		const type = record.type;
		if (type === "response") {
			const id = typeof record.id === "string" ? record.id : undefined;
			if (!id) {
				// Parse errors carry no request id; surface them in the log only.
				this.opts.onLog?.(`uncorrelated response: ${line.slice(0, 200)}`);
				return;
			}
			const entry = this.pending.get(id);
			if (!entry) {
				this.opts.onLog?.debug?.(`response for unknown request ${id}`);
				return;
			}
			this.pending.delete(id);
			if (entry.timer) clearTimeout(entry.timer);
			if (record.success === false) {
				const error = typeof record.error === "string" ? record.error : "command failed";
				entry.reject(new Error(`${entry.command}: ${error}`));
			} else {
				entry.resolve(record.data ?? {});
			}
			return;
		}

		if (type === "extension_ui_request") {
			this.opts.onUiRequest?.(record);
			return;
		}

		this.opts.onEvent?.(record);
	}

	request<T = Record<string, unknown>>(
		command: string,
		fields: Record<string, unknown> = {},
		options: { timeoutMs?: number } = {},
	): Promise<T> {
		if (this.closed) {
			return Promise.reject(this.closeError ?? new Error("channel closed"));
		}
		const id = `${command}-${++this.seq}`;
		const payload = { id, type: command, ...fields };
		return new Promise<T>((resolve, reject) => {
			const timeoutMs = options.timeoutMs ?? 60_000;
			const timer =
				timeoutMs > 0
					? setTimeout(() => {
							this.pending.delete(id);
							reject(new Error(`${command}: timed out after ${timeoutMs}ms`));
						}, timeoutMs)
					: undefined;
			this.pending.set(id, {
				command,
				resolve: resolve as (data: unknown) => void,
				reject,
				timer,
			});
			try {
				this.opts.write(`${JSON.stringify(payload)}\n`);
			} catch (error) {
				this.pending.delete(id);
				if (timer) clearTimeout(timer);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	/** Fire-and-forget record (UI responses, notifications). */
	send(record: Record<string, unknown>): void {
		if (this.closed) return;
		try {
			this.opts.write(`${JSON.stringify(record)}\n`);
		} catch (error) {
			this.opts.onLog?.error?.(`write failed: ${String(error)}`);
		}
	}

	close(error?: Error): void {
		if (this.closed) return;
		this.closed = true;
		this.closeError = error;
		for (const [id, entry] of this.pending) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.reject(error ?? new Error(`${entry.command}: channel closed`));
			this.pending.delete(id);
		}
		this.opts.onClose?.(error);
	}

	get isClosed(): boolean {
		return this.closed;
	}
}

export function deferred<T>(): {
	promise: Promise<T>;
	resolve: (value: T | PromiseLike<T>) => void;
	reject: (error: Error) => void;
} {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	if (ms <= 0) return promise;
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(message)), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}
