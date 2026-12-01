import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type RemoteUiPolicy = "ask" | "allow" | "deny";
export type RemoteTrust = "approve" | "no-approve" | "inherit";
export type LogLevel = "quiet" | "info" | "debug";

export interface Config {
	/** Explicit path to the tailcat binary. */
	tailcatBin?: string;
	/** Explicit Pi entry point (cli.js path or executable). */
	piBin?: string;
	/** Port the bridge on the sub-agent machine listens on. Default 43117. */
	bridgePort: number;
	/** How to answer a remote extension dialog. */
	remoteUi: RemoteUiPolicy;
	/** Project trust flag passed to the remote Pi. */
	remoteTrust: RemoteTrust;
	/** How long one remote_pi turn may take. */
	promptTimeoutMs: number;
	/** How long to wait for the tunnel handshake. */
	helloTimeoutMs: number;
	/** Where bridge/tailcat logs are written. */
	logDir: string;
	/** Extra argv appended to every remote Pi launch. */
	extraPiArgs: string[];
	/** Remember the last connect target across Pi restarts. Off by default. */
	persistTarget: boolean;
	/** Probe a silent remote Pi after this many ms. 0 disables the watchdog. */
	watchdogIdleMs: number;
	/** How long a probe may go unanswered before the remote Pi is killed. */
	watchdogTimeoutMs: number;
	/** Log verbosity: quiet (failures only), info (lifecycle), debug (everything). */
	logLevel: LogLevel;
	/** Rotate the log file at this size. 0 keeps one unbounded file. */
	logMaxBytes: number;
	/** How many rotated files to keep. 0 deletes the old file instead. */
	logKeep: number;
}

export const DEFAULT_BRIDGE_PORT = 43117;

export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function configPath(): string {
	return process.env.PI_TAILCAT_REMOTE_CONFIG || join(agentDir(), "pi-tailcat-remote.json");
}

function defaults(): Config {
	return {
		bridgePort: DEFAULT_BRIDGE_PORT,
		remoteUi: "ask",
		remoteTrust: "approve",
		promptTimeoutMs: 15 * 60_000,
		helloTimeoutMs: 60_000,
		logDir: join(agentDir(), "logs", "tailcat-remote"),
		extraPiArgs: [],
		persistTarget: false,
		watchdogIdleMs: 90_000,
		watchdogTimeoutMs: 30_000,
		logLevel: "info",
		logMaxBytes: 2_000_000,
		logKeep: 1,
	};
}

export function loadConfig(): Config {
	const cfg = defaults();
	const file = configPath();
	if (existsSync(file)) {
		try {
			const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Config>;
			for (const [key, value] of Object.entries(raw)) {
				if (value !== undefined && value !== null) {
					(cfg as Record<string, unknown>)[key] = value;
				}
			}
		} catch {
			// A malformed config file must not break extension loading.
		}
	}

	if (process.env.PI_TAILCAT_BIN) cfg.tailcatBin = process.env.PI_TAILCAT_BIN;
	if (process.env.PI_TAILCAT_REMOTE_PI_BIN) cfg.piBin = process.env.PI_TAILCAT_REMOTE_PI_BIN;
	if (process.env.PI_TAILCAT_REMOTE_UI) cfg.remoteUi = process.env.PI_TAILCAT_REMOTE_UI as RemoteUiPolicy;
	if (process.env.PI_TAILCAT_REMOTE_PORT) {
		const port = Number(process.env.PI_TAILCAT_REMOTE_PORT);
		if (Number.isInteger(port) && port > 0) cfg.bridgePort = port;
	}
	if (!Array.isArray(cfg.extraPiArgs)) cfg.extraPiArgs = [];
	return cfg;
}

export function ensureLogDir(cfg: Config): string {
	try {
		mkdirSync(cfg.logDir, { recursive: true });
	} catch {
		// Fall through; the logger degrades to a no-op if the dir is unusable.
	}
	return cfg.logDir;
}
