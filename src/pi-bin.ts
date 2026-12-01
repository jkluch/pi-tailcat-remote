import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { agentDir, type Config } from "./config.ts";

export interface PiLaunch {
	command: string;
	args: string[];
	description: string;
}

const PACKAGE = "@earendil-works/pi-coding-agent";
const IS_WIN = process.platform === "win32";

/** Resolve the CLI entry of the Pi install that is running this extension. */
function managedCliPath(): string | undefined {
	const installRoot = process.env.PI_MANAGED_INSTALL_ROOT || join(agentDir(), "install");
	const versionFile = join(installRoot, "current-version");
	if (!existsSync(versionFile)) return undefined;

	let version: string;
	try {
		version = readFileSync(versionFile, "utf8").trim();
	} catch {
		return undefined;
	}
	if (!version || version === "." || version === ".." || !/^[0-9A-Za-z._+-]+$/.test(version)) return undefined;

	const packageDir = join(installRoot, "releases", version, "node_modules", ...PACKAGE.split("/"));
	const manifest = join(packageDir, "package.json");
	if (!existsSync(manifest)) return undefined;

	try {
		const pkg = JSON.parse(readFileSync(manifest, "utf8")) as { bin?: string | Record<string, string> };
		const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pi;
		if (!bin) return undefined;
		const cli = join(packageDir, bin);
		return existsSync(cli) ? cli : undefined;
	} catch {
		return undefined;
	}
}

function which(command: string): string[] {
	const probe = spawnSync(IS_WIN ? "where" : "which", [command], { encoding: "utf8" });
	if (probe.status !== 0 || !probe.stdout) return [];
	return probe.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
}

/**
 * Work out how to start another Pi on this machine.
 *
 * Order: explicit override, the managed install that is running us, then PATH.
 * On Windows the `pi` on PATH is usually a shim, so we prefer the launcher
 * script next to it over spawning a .cmd through a shell.
 */
export function resolvePiLaunch(cfg: Config): PiLaunch {
	const explicit = cfg.piBin || process.env.PI_TAILCAT_REMOTE_PI_BIN;
	if (explicit) {
		if (/\.(?:c|m)?js$/i.test(explicit)) {
			return { command: process.execPath, args: [explicit], description: `node ${explicit}` };
		}
		return { command: explicit, args: [], description: explicit };
	}

	const managed = managedCliPath();
	if (managed) {
		return { command: process.execPath, args: [managed], description: `managed install: ${managed}` };
	}

	for (const candidate of which("pi")) {
		const dir = candidate.replace(/[\\/][^\\/]+$/, "");
		const launcher = join(dir, "pi-launcher.js");
		if (existsSync(launcher)) {
			return { command: process.execPath, args: [launcher], description: `launcher: ${launcher}` };
		}
		if (IS_WIN && /\.(?:cmd|bat|ps1)$/i.test(candidate)) continue;
		return { command: candidate, args: [], description: candidate };
	}

	throw new Error(
		"Cannot find a Pi executable to launch on this machine. Set piBin in the extension config or PI_TAILCAT_REMOTE_PI_BIN.",
	);
}
