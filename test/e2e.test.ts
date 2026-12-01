// True end-to-end: two real Pi processes, this extension on both sides,
// driven purely through RPC mode. The guest asks its model to call remote_pi.
//
// Run: node test/e2e.test.ts
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { LineDecoder, RpcChannel, type RpcRecord } from "../src/rpc.ts";
import { resolvePiLaunch } from "../src/pi-bin.ts";
import { loadConfig } from "../src/config.ts";

const EXTENSION = resolve(import.meta.dirname, "../src/index.ts");
const cfg = loadConfig();
const launch = resolvePiLaunch(cfg);

class PiProc {
	readonly child: ChildProcess;
	readonly channel: RpcChannel;
	readonly events: RpcRecord[] = [];
	readonly uiRequests: RpcRecord[] = [];
	readonly stderr: string[] = [];
	private readonly waiters: Array<{ type: string; since: number; resolve: () => void }> = [];

	private constructor(child: ChildProcess, channel: RpcChannel) {
		this.child = child;
		this.channel = channel;
	}

	static async start(label: string, cwd: string): Promise<PiProc> {
		const child = spawn(launch.command, [...launch.args, "--mode", "rpc", "--no-session", "-ne", "-e", EXTENSION, "--approve"], {
			cwd,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		const decoder = new LineDecoder();
		let proc!: PiProc;
		const channel: RpcChannel = new RpcChannel({
			write: (line) => child.stdin?.write(line),
			onEvent: (record) => {
				proc.events.push(record);
				proc.wake(record.type);
			},
			onUiRequest: (record) => proc.uiRequests.push(record),
			onLog: (message) => proc.stderr.push(`[${label}:rpc] ${message}`),
		});
		proc = new PiProc(child, channel);
		child.stdout?.on("data", (chunk) => {
			for (const line of decoder.push(chunk)) channel.handleLine(line);
		});
		child.stderr?.on("data", (chunk) => {
			const text = chunk.toString("utf8").trim();
			if (text) proc.stderr.push(`[${label}] ${text}`);
		});
		return proc;
	}

	private wake(type: string | undefined): void {
		if (!type) return;
		for (const waiter of this.waiters) {
			if (waiter.type === type) waiter.resolve();
		}
	}

	waitFor(type: string, since = 0, timeoutMs = 180_000): Promise<void> {
		const found = this.events.slice(since).some((event) => event.type === type);
		if (found) return Promise.resolve();
		return new Promise<void>((resolvePromise, reject) => {
			const timer = setTimeout(() => reject(new Error(`timed out waiting for ${type}`)), timeoutMs);
			this.waiters.push({
				type,
				since,
				resolve: () => {
					clearTimeout(timer);
					resolvePromise();
				},
			});
		});
	}

	async prompt(message: string, timeoutMs = 300_000): Promise<string> {
		const since = this.events.length;
		const response = await this.channel.request<{ disposition?: string }>("prompt", { message }, { timeoutMs: 120_000 });
		// An extension command is "handled": no agent run starts, so no settle.
		if (response?.disposition !== "handled") {
			await this.waitFor("agent_settled", since, timeoutMs);
		}
		const last = await this.channel.request<{ text: string | null }>("get_last_assistant_text", {}, { timeoutMs: 30_000 });
		return last.text ?? "";
	}

	async waitForNotification(substring: string, timeoutMs = 120_000): Promise<string | undefined> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const found = this.notifications().find((message) => message.includes(substring));
			if (found) return found;
			await new Promise((r) => setTimeout(r, 100));
		}
		return undefined;
	}

	notifications(): string[] {
		return this.uiRequests
			.filter((record) => record.method === "notify")
			.map((record) => String(record.message ?? ""));
	}

	async stop(): Promise<void> {
		try {
			this.child.stdin?.end();
		} catch {
			// ignore
		}
		await new Promise<void>((resolvePromise) => {
			const timer = setTimeout(() => {
				try {
					this.child.kill("SIGKILL");
				} catch {
					// ignore
				}
				resolvePromise();
			}, 8000);
			this.child.once("exit", () => {
				clearTimeout(timer);
				resolvePromise();
			});
		});
	}
}

let failures = 0;
const check = (name: string, condition: boolean, detail?: unknown) => {
	if (condition) console.log(`  ok   ${name}`);
	else {
		failures++;
		console.log(`  FAIL ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
	}
};

const hostCwd = mkdtempSync(join(tmpdir(), "pi-e2e-host-"));
const guestCwd = mkdtempSync(join(tmpdir(), "pi-e2e-guest-"));
let host: PiProc | undefined;
let guest: PiProc | undefined;

try {
	console.log("starting host and guest Pi…");
	[host, guest] = await Promise.all([PiProc.start("host", hostCwd), PiProc.start("guest", guestCwd)]);

	// --- host starts serving -------------------------------------------------
	await host.prompt("/tailcat serve", 60_000);
	const ready = await host.waitForNotification("Tailcat server ready", 120_000);
	check("host announced its address", Boolean(ready), host.notifications());
	const address = ready?.match(/tc[A-Za-z0-9_-]{16,}/)?.[0];
	check("address parsed from notification", Boolean(address), ready);
	if (!address) throw new Error("no address; cannot continue");

	// --- guest connects ------------------------------------------------------
	await guest.prompt(`/tailcat connect ${address}`, 120_000);
	const connected = await guest.waitForNotification("Connected to remote Pi", 180_000);
	check("guest connected", Boolean(connected), guest.notifications());

	// --- guest model delegates through the tool -----------------------------
	const answer = await guest.prompt(
		"Use the remote_pi tool with the prompt: 'Reply with exactly the single word: pong'. Then tell me exactly what the remote returned.",
		300_000,
	);
	console.log(`\nguest said: ${JSON.stringify(answer.slice(0, 600))}\n`);
	check("guest model called remote_pi and got the remote's answer", /pong/i.test(answer), answer);

	// --- status reflects both sides -----------------------------------------
	await guest.prompt("/tailcat status", 60_000);
	const status = await guest.waitForNotification("target:", 30_000);
	check("guest status shows the target", Boolean(status), status);
} catch (error) {
	failures++;
	console.error("  FAIL unexpected error:", error);
} finally {
	await Promise.all([host?.stop(), guest?.stop()]);
}

if (failures > 0) {
	console.log(`\nhost stderr:\n${(host?.stderr ?? []).slice(-20).join("\n")}`);
	console.log(`\nguest stderr:\n${(guest?.stderr ?? []).slice(-20).join("\n")}`);
}
console.log(`\n${failures === 0 ? "PASS" : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
