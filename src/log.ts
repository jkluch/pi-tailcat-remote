import { appendFileSync, existsSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { ensureLogDir, type Config, type LogLevel } from "./config.ts";

/**
 * A logger that is still callable as a plain function, so call sites that just
 * want info-level output can keep doing `log("...")`. Failures and diagnostics
 * use the optional methods and are filtered by `logLevel`.
 */
export interface LogSink {
	(message: string): void;
	error?: (message: string) => void;
	debug?: (message: string) => void;
}

/** Keep one pathological stack trace from eating the whole budget. */
const MAX_LINE = 1500;
/** Rotating on every append doubles the syscalls; once a second is plenty. */
const ROTATE_CHECK_MS = 1000;

export function makeLog(cfg: Config, name: string): LogSink {
	const dir = ensureLogDir(cfg);
	const file = join(dir, `${name}.log`);
	const maxBytes = Number(cfg.logMaxBytes) || 0;
	const keep = Math.max(0, Number(cfg.logKeep) || 0);
	const level: LogLevel = cfg.logLevel ?? "info";

	let lastRotateCheck = 0;

	const rotateIfNeeded = () => {
		if (maxBytes <= 0) return;
		const now = Date.now();
		if (now - lastRotateCheck < ROTATE_CHECK_MS) return;
		lastRotateCheck = now;
		let size: number;
		try {
			size = statSync(file).size;
		} catch {
			return;
		}
		if (size < maxBytes) return;
		try {
			if (keep === 0) {
				rmSync(file, { force: true });
				return;
			}
			rmSync(`${file}.${keep}`, { force: true });
			for (let index = keep - 1; index >= 1; index--) {
				const source = `${file}.${index}`;
				if (existsSync(source)) renameSync(source, `${file}.${index + 1}`);
			}
			renameSync(file, `${file}.1`);
		} catch {
			// A failed rotation must never break the extension.
		}
	};

	const write = (tag: string, message: string) => {
		try {
			const flat = message.replace(/\s+$/, "");
			const line = flat.length > MAX_LINE ? `${flat.slice(0, MAX_LINE)}…` : flat;
			rotateIfNeeded();
			const prefix = tag ? `${tag} ` : "";
			appendFileSync(file, `${new Date().toISOString()} [${process.pid}] ${prefix}${line}\n`, "utf8");
		} catch {
			// Logging is best effort.
		}
	};

	const sink = ((message: string) => {
		if (level === "quiet") return;
		write("", message);
	}) as LogSink;

	sink.error = (message: string) => write("[error]", message);
	sink.debug = (message: string) => {
		if (level === "debug") write("[debug]", message);
	};

	return sink;
}

/** Wrap a sink so every line carries a prefix, keeping the level routing. */
export function withPrefix(sink: LogSink, prefix: string): LogSink {
	const fn = ((message: string) => sink(`${prefix} ${message}`)) as LogSink;
	fn.error = (message: string) => sink.error?.(`${prefix} ${message}`);
	fn.debug = (message: string) => sink.debug?.(`${prefix} ${message}`);
	return fn;
}

export function truncate(text: string, max = 400): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}
