// End-to-end test against a real Pi child process (uses the configured model).
// Run: node test/real-pi.test.ts ["custom prompt"]
import net from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { startBridge } from "../src/bridge.ts";
import { loadConfig } from "../src/config.ts";
import { resolvePiLaunch } from "../src/pi-bin.ts";
import { LineDecoder, RpcChannel } from "../src/rpc.ts";

const prompt = process.argv[2] ?? "Reply with exactly the single word: pong";
const cfg = loadConfig();
const launch = resolvePiLaunch(cfg);
console.log(`pi: ${launch.description}`);

const cwd = mkdtempSync(join(tmpdir(), "pi-remote-test-"));
const logs: string[] = [];
const bridge = await startBridge({
	port: 0,
	launch,
	defaultCwd: cwd,
	helloTimeoutMs: 120_000,
	log: (message) => {
		logs.push(message);
		if (process.env.PI_TAILCAT_TEST_VERBOSE) console.log(message);
	},
});
console.log(`bridge on port ${bridge.port}, remote cwd ${cwd}`);

const socket = net.connect(bridge.port, "127.0.0.1");
const decoder = new LineDecoder();
const events: string[] = [];
let settle: (() => void) | undefined;
let channel!: RpcChannel;

channel = new RpcChannel({
	write: (line) => socket.write(line),
	onEvent: (record) => {
		if (typeof record.type === "string") events.push(record.type);
		if (record.type === "agent_settled") settle?.();
	},
	onUiRequest: (record) => {
		console.log(`ui request: ${String(record.method)} ${String(record.title ?? "")}`);
		channel.send({ type: "extension_ui_response", id: record.id, confirmed: true, value: "Yes" });
	},
	onLog: (message) => logs.push(`[rpc] ${message}`),
});
socket.on("data", (chunk) => {
	for (const line of decoder.push(chunk)) channel.handleLine(line);
});
await new Promise((resolve, reject) => {
	socket.once("connect", resolve);
	socket.once("error", reject);
});

let failures = 0;
const check = (name: string, condition: boolean, detail?: unknown) => {
	if (condition) console.log(`  ok   ${name}`);
	else {
		failures++;
		console.log(`  FAIL ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
	}
};

try {
	const hello = await channel.request<{ pid: number; cwd: string }>(
		"hello",
		{ type: "hello", v: 1, cwd, ephemeral: true, trust: "approve" },
		{ timeoutMs: 120_000 },
	);
	check("remote pi started", typeof hello.pid === "number" && hello.pid > 0, hello);
	check("remote cwd honoured", hello.cwd === cwd, hello);

	const started = Date.now();
	await channel.request("prompt", { message: prompt }, { timeoutMs: 60_000 });
	await new Promise<void>((resolve, reject) => {
		settle = resolve;
		const timer = setTimeout(() => reject(new Error("no agent_settled within 240s")), 240_000);
		setTimeout(() => clearTimeout(timer), 240_000).unref?.();
	});
	settle = undefined;

	const last = await channel.request<{ text: string | null }>("get_last_assistant_text", {}, { timeoutMs: 30_000 });
	const state = await channel.request<Record<string, unknown>>("get_state", {}, { timeoutMs: 30_000 });
	const stats = await channel.request<Record<string, unknown>>("get_session_stats", {}, { timeoutMs: 30_000 });

	console.log(`\n--- assistant text (${Date.now() - started}ms) ---\n${last.text}\n---`);
	console.log(`model: ${(state.model as { id?: string } | undefined)?.id}`);
	console.log(`events: ${events.length} (${[...new Set(events)].join(", ")})`);

	check("assistant produced text", typeof last.text === "string" && last.text.length > 0, last);
	check("text mentions pong", /pong/i.test(last.text ?? ""), last.text);
	check("stats include a session", typeof stats.sessionFile === "string" || typeof stats.sessionId === "string", stats);
	check("tool/model events streamed", events.includes("message_update"), events.length);
} catch (error) {
	failures++;
	console.error("  FAIL unexpected error:", error);
} finally {
	socket.destroy();
	await bridge.close();
}

if (failures > 0) console.log(`\nlogs:\n${logs.slice(-25).join("\n")}`);
console.log(`\n${failures === 0 ? "PASS" : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
