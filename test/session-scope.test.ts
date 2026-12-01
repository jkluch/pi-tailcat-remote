// Session-scope semantics:
//   * remote sub-agent sessions die when the agent session is replaced (/new)
//   * the endpoint address survives /new, because it belongs to the Pi process
//   * the sub-agent machine keeps serving across all of it
//
// Run: node test/session-scope.test.ts
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { LineDecoder, RpcChannel, type RpcRecord } from "../src/rpc.ts";
import { resolvePiLaunch } from "../src/pi-bin.ts";
import { loadConfig } from "../src/config.ts";

const EXTENSION = resolve(import.meta.dirname, "../src/index.ts");
const launch = resolvePiLaunch(loadConfig());
const LOG_FILE = join(
	process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
	"logs",
	"tailcat-remote",
	"tailcat-remote.log",
);

class PiProc {
	readonly child: ChildProcess;
	readonly channel: RpcChannel;
	readonly events: RpcRecord[] = [];
	readonly uiRequests: RpcRecord[] = [];
	readonly stderr: string[] = [];
	private readonly waiters: Array<{ type: string; resolve: () => void }> = [];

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
				if (record.type) {
					for (const waiter of proc.waiters) if (waiter.type === record.type) waiter.resolve();
				}
			},
			onUiRequest: (record) => proc.uiRequests.push(record),
			onLog: (message) => proc.stderr.push(`[${label}] ${message}`),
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

	waitFor(type: string, since = 0, timeoutMs = 180_000): Promise<void> {
		if (this.events.slice(since).some((event) => event.type === type)) return Promise.resolve();
		return new Promise((resolvePromise, reject) => {
			const timer = setTimeout(() => reject(new Error(`timed out waiting for ${type}`)), timeoutMs);
			this.waiters.push({
				type,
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
		if (response?.disposition !== "handled") await this.waitFor("agent_settled", since, timeoutMs);
		const last = await this.channel.request<{ text: string | null }>("get_last_assistant_text", {}, { timeoutMs: 30_000 });
		return last.text ?? "";
	}

	async waitForNotification(substring: string, timeoutMs = 120_000): Promise<string | undefined> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const found = this.uiRequests
				.filter((record) => record.method === "notify")
				.map((record) => String(record.message ?? ""))
				.find((message) => message.includes(substring));
			if (found) return found;
			await new Promise((r) => setTimeout(r, 100));
		}
		return undefined;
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

const pidOf = (status: string | undefined): string | undefined => status?.match(/pid=(\d+)/)?.[1];

function logSize(): number {
	try {
		return existsSync(LOG_FILE) ? readFileSync(LOG_FILE, "utf8").split("\n").length : 0;
	} catch {
		return 0;
	}
}

function logLinesSince(offset: number): string[] {
	try {
		const lines = readFileSync(LOG_FILE, "utf8").split("\n");
		return lines.slice(offset).filter(Boolean);
	} catch {
		return [];
	}
}

const subAgentCwd = mkdtempSync(join(tmpdir(), "pi-scope-sub-"));
const agentCwd = mkdtempSync(join(tmpdir(), "pi-scope-agent-"));
let subAgent: PiProc | undefined;
let agent: PiProc | undefined;

try {
	[subAgent, agent] = await Promise.all([PiProc.start("sub-agent", subAgentCwd), PiProc.start("agent", agentCwd)]);

	// --- the sub-agent machine serves, once, and stays up -------------------
	await subAgent.prompt("/tailcat serve", 60_000);
	const ready = await subAgent.waitForNotification("Tailcat server ready", 120_000);
	const address = ready?.match(/tc[A-Za-z0-9_-]{16,}/)?.[0];
	check("sub-agent is serving", Boolean(address), ready);
	if (!address) throw new Error("no address");

	// --- agent connects and runs a sub-agent --------------------------------
	await agent.prompt(`/tailcat connect ${address}`, 120_000);
	await agent.waitForNotification("Connected to remote Pi", 180_000);

	await agent.prompt(
		"Use the remote_pi tool with the prompt 'Reply with exactly: one'. Then reply with just the word OK.",
		300_000,
	);
	await agent.prompt("/tailcat status", 60_000);
	const before = await agent.waitForNotification("session main:", 30_000);
	const pidBefore = pidOf(before);
	check("remote sub-agent session exists", Boolean(pidBefore), before);

	// --- /new must destroy it, but keep the endpoint ------------------------
	const logOffset = logSize();
	await agent.channel.request("new_session", {}, { timeoutMs: 30_000 });
	await new Promise((r) => setTimeout(r, 1500));

	agent.uiRequests.length = 0;
	await agent.prompt("/tailcat status", 60_000);
	const afterNew = await agent.waitForNotification("target:", 30_000);
	console.log(`  status after /new:\n    ${String(afterNew).split("\n").join("\n    ")}`);
	check("remote sub-agent session is gone after /new", !/session main:/.test(String(afterNew)), afterNew);
	check("endpoint address survived /new", /target: tc/.test(String(afterNew)), afterNew);

	const newLines = logLinesSince(logOffset);
	const stoppedChild = newLines.some(
		(line) => line.includes("client disconnected, stopping child") || line.includes("remote Pi pid=") && line.includes("exited"),
	);
	check("sub-agent side stopped the orphaned Pi child", stoppedChild, newLines.slice(-8));

	// --- a later turn starts a genuinely new remote Pi ----------------------
	await agent.prompt(
		"Use the remote_pi tool with the prompt 'Reply with exactly: two'. Then reply with just the word OK.",
		300_000,
	);
	await agent.prompt("/tailcat status", 60_000);
	const after = await agent.waitForNotification("session main:", 30_000);
	const pidAfter = pidOf(after);
	check("a new remote sub-agent was created", Boolean(pidAfter), after);
	check("it is a different process than before /new", pidBefore !== pidAfter, { pidBefore, pidAfter });

	// --- /tailcat stop forgets the endpoint --------------------------------
	await agent.prompt("/tailcat stop", 60_000);
	await agent.waitForNotification("target address was forgotten", 30_000);
	agent.uiRequests.length = 0;
	await agent.prompt("/tailcat status", 60_000);
	const afterStop = await agent.waitForNotification("target:", 30_000);
	check("stop clears the target", /target: none/.test(String(afterStop)), afterStop);
} catch (error) {
	failures++;
	console.error("  FAIL unexpected error:", error);
} finally {
	await Promise.all([agent?.stop(), subAgent?.stop()]);
}

if (failures > 0) {
	console.log(`\nagent stderr:\n${(agent?.stderr ?? []).slice(-15).join("\n")}`);
	console.log(`\nsub-agent stderr:\n${(subAgent?.stderr ?? []).slice(-15).join("\n")}`);
}
console.log(`\n${failures === 0 ? "PASS" : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
