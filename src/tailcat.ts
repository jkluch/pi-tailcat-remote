import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentDir, type Config } from "./config.ts";
import type { LogSink } from "./log.ts";

const IS_WIN = process.platform === "win32";
const BIN_NAME = IS_WIN ? "tailcat.exe" : "tailcat";
const ADDRESS_RE = /tc[A-Za-z0-9_-]{16,}/g;
const RELEASES_API = "https://api.github.com/repos/tailscale/tailcat/releases/latest";

/** Tailcat addresses are `tc` + base64url. Prefer the longest match in a line. */
export function parseAddress(text: string): string | undefined {
	const matches = text.match(ADDRESS_RE);
	if (!matches || matches.length === 0) return undefined;
	return matches.reduce((best, candidate) => (candidate.length > best.length ? candidate : best));
}

export function managedBinPath(): string {
	return join(agentDir(), "bin", BIN_NAME);
}

export function resolveTailcatBin(cfg: Config): string | undefined {
	const candidates: string[] = [];
	if (cfg.tailcatBin) candidates.push(cfg.tailcatBin);
	candidates.push(managedBinPath());

	const probe = spawnSync(IS_WIN ? "where" : "which", ["tailcat"], { encoding: "utf8" });
	if (probe.status === 0 && probe.stdout) {
		for (const line of probe.stdout.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (trimmed) candidates.push(trimmed);
		}
	}

	return candidates.find((candidate) => candidate && existsSync(candidate));
}

export const TAILCAT_INSTALL_HINT =
	"Install tailcat (https://github.com/tailscale/tailcat):\n" +
	"  /tailcat install            download the official release binary\n" +
	"  brew install tailscale/tap/tailcat   (macOS)\n" +
	"  scoop install tailcat               (Windows)\n" +
	"  go install github.com/tailscale/tailcat/cmd/tailcat@latest";

export interface TailcatServer {
	child: ChildProcess;
	/** Resolves with the server's tailcat address once it is listening. */
	address: Promise<string>;
	stop: () => void;
}

/**
 * Run `tailcat serve <port>`, exposing a local TCP port on the tunnel.
 * The address is printed on stderr; stdout stays free.
 */
export function startTailcatServe(opts: {
	bin: string;
	port: number;
	log: LogSink;
	timeoutMs?: number;
}): TailcatServer {
	const { bin, port, log } = opts;
	const timeoutMs = opts.timeoutMs ?? 60_000;

	const child = spawn(bin, ["serve", String(port)], {
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});

	let settled = false;
	let stderrTail = "";
	let resolveAddress!: (address: string) => void;
	let rejectAddress!: (error: Error) => void;
	const address = new Promise<string>((resolve, reject) => {
		resolveAddress = resolve;
		rejectAddress = reject;
	});

	const timer = setTimeout(() => {
		if (settled) return;
		settled = true;
		rejectAddress(new Error(`tailcat serve did not print an address within ${timeoutMs}ms`));
	}, timeoutMs);

	let buffer = "";
	const onStderr = (chunk: Buffer) => {
		const text = chunk.toString("utf8");
		buffer += text;
		const lines = buffer.split(/\r?\n/);
		buffer = lines.pop() ?? "";
		for (const line of lines) {
			if (!line.trim()) continue;
			log(`[serve] ${line}`);
			stderrTail = `${stderrTail}\n${line}`.slice(-4000);
			if (settled) continue;
			const found = parseAddress(line);
			if (found) {
				settled = true;
				clearTimeout(timer);
				resolveAddress(found);
			}
		}
	};

	child.stderr?.on("data", onStderr);
	child.stdout?.on("data", (chunk: Buffer) => log(`[serve:stdout] ${chunk.toString("utf8").trim()}`));

	child.on("error", (error) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		rejectAddress(new Error(`failed to start tailcat: ${error.message}`));
	});

	child.on("exit", (code, signal) => {
		log(`[serve] exited code=${code} signal=${signal}`);
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		rejectAddress(
			new Error(`tailcat serve exited before printing an address (code ${code}): ${stderrTail.trim().slice(-600)}`),
		);
	});

	return {
		child,
		address,
		stop: () => {
			clearTimeout(timer);
			try {
				child.kill();
			} catch {
				// ignore
			}
		},
	};
}

function platformSlug(): string {
	if (process.platform === "win32") return "windows";
	if (process.platform === "linux") return "linux";
	if (process.platform === "darwin") return "darwin";
	return process.platform;
}

function archSlug(): string {
	if (process.arch === "x64") return "amd64";
	if (process.arch === "arm64") return "arm64";
	if (process.platform === "linux" && process.arch === "arm") return "armv7";
	return process.arch;
}

interface ReleaseAsset {
	name: string;
	browser_download_url: string;
}

function sha256OfBytes(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Windows ships bsdtar at System32, which reads zip files and Windows paths.
 * A `tar` earlier on PATH is often GNU tar from Git/MSYS and chokes on `C:\`.
 */
function tarCommand(): string {
	if (IS_WIN) {
		const systemTar = join(process.env.SystemRoot ?? "C:\Windows", "System32", "tar.exe");
		if (existsSync(systemTar)) return systemTar;
	}
	return "tar";
}

function findFile(root: string, name: string): string | undefined {
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const full = join(root, entry.name);
		if (entry.isDirectory()) {
			const nested = findFile(full, name);
			if (nested) return nested;
		} else if (entry.name === name) {
			return full;
		}
	}
	return undefined;
}

/**
 * Download the official Tailcat release for this platform into the Pi agent
 * bin directory, verifying the published SHA-256 checksum.
 */
export async function installTailcat(log: LogSink): Promise<string> {
	const platform = platformSlug();
	const arch = archSlug();
	if (platform === "darwin") {
		throw new Error(
			"Tailcat publishes no prebuilt macOS binary yet. Use `brew install tailscale/tap/tailcat` or `go install github.com/tailscale/tailcat/cmd/tailcat@latest`, then set tailcatBin if it is not on PATH.",
		);
	}

	const response = await fetch(RELEASES_API, { headers: { "user-agent": "pi-tailcat-remote" } });
	if (!response.ok) throw new Error(`GitHub releases API returned ${response.status}`);
	const release = (await response.json()) as { tag_name?: string; assets?: ReleaseAsset[] };
	const assets = release.assets ?? [];
	const version = String(release.tag_name ?? "").replace(/^v/, "");
	if (!version) throw new Error("could not determine the latest tailcat version");

	const wanted = platform === "windows" ? `tailcat_${version}_${platform}_${arch}.zip` : `tailcat_${version}_${platform}_${arch}.tar.gz`;
	const asset = assets.find((candidate) => candidate.name === wanted);
	if (!asset) {
		throw new Error(
			`no tailcat release asset named ${wanted}. Available: ${assets.map((a) => a.name).join(", ")}`,
		);
	}

	const workDir = mkdtempSync(join(tmpdir(), "tailcat-install-"));
	try {
		const archivePath = join(workDir, asset.name);
		log(`downloading ${asset.browser_download_url}`);
		const download = await fetch(asset.browser_download_url, { headers: { "user-agent": "pi-tailcat-remote" } });
		if (!download.ok) throw new Error(`download failed: ${download.status}`);
		const bytes = Buffer.from(await download.arrayBuffer());
		writeFileSync(archivePath, bytes);

		const checksumsAsset = assets.find((candidate) => candidate.name === "checksums.txt");
		if (checksumsAsset) {
			const checksumsResponse = await fetch(checksumsAsset.browser_download_url, {
				headers: { "user-agent": "pi-tailcat-remote" },
			});
			if (checksumsResponse.ok) {
				const text = await checksumsResponse.text();
				const line = text.split(/\r?\n/).find((entry) => entry.trim().endsWith(asset.name));
				const expected = line?.trim().split(/\s+/)[0];
				if (expected) {
					const actual = sha256OfBytes(bytes);
					if (actual !== expected) {
						throw new Error(`checksum mismatch for ${asset.name}: expected ${expected}, got ${actual}`);
					}
					log(`checksum verified (${expected})`);
				}
			}
		} else {
			log("no checksums.txt in release; skipping verification");
		}

		const extractDir = join(workDir, "extract");
		mkdirSync(extractDir, { recursive: true });
		const tar = spawnSync(tarCommand(), ["-xf", archivePath, "-C", extractDir], { encoding: "utf8" });
		if (tar.status !== 0) {
			throw new Error(`tar extraction failed: ${(tar.stderr || tar.stdout || "").trim()}`);
		}

		const extracted = findFile(extractDir, BIN_NAME);
		if (!extracted) throw new Error(`archive did not contain ${BIN_NAME}`);

		const destination = managedBinPath();
		mkdirSync(join(agentDir(), "bin"), { recursive: true });
		copyFileSync(extracted, destination);
		if (!IS_WIN) chmodSync(destination, 0o755);
		const stat = statSync(destination);
		if (!stat.isFile() || stat.size === 0) throw new Error(`installed binary at ${destination} looks wrong`);
		log(`installed tailcat ${version} to ${destination}`);
		return destination;
	} finally {
		try {
			rmSync(workDir, { recursive: true, force: true });
		} catch {
			// ignore
		}
	}
}
