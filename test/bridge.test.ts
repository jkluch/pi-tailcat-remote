// Bridge + RPC client test with a stub Pi. No network, no model calls.
// Run: node test/bridge.test.ts
import net from "node:net";
import process from "node:process";
import { startBridge } from "../src/bridge.ts";
import { deferred, LineDecoder, RpcChannel, withTimeout } from "../src/rpc.ts";

let failures = 0;
function check(name: string, condition: boolean, detail?: unknown) {
	if (condition) {
		console.log(`  ok   ${name}`);
	} else {
		failures++;
		console.log(`  FAIL ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
	}
}

const logs: string[] = [];
const bridge = await startBridge({
	port: 0,
	launch: { command: process.execPath, args: ["test/fake-pi.mjs"], description: "fake-pi" },
	defaultCwd: process.cwd(),
	helloTimeoutMs: 5000,
	log: (message) => logs.push(message),
});
console.log(`bridge on port ${bridge.port}`);

interface Peer {
	socket: net.Socket;
	channel: RpcChannel;
	uiRequests: Array<{ record: Record<string, unknown>; respond: (value: Record<string, unknown>) => void }>;
	events: Array<Record<string, unknown>>;
}

function connect(hello: Record<string, unknown>): Promise<Peer> {
	return new Promise((resolve, reject) => {
		const socket = net.connect(bridge.port, "127.0.0.1");
		const decoder = new LineDecoder();
		const events: Array<Record<string, unknown>> = [];
		const uiRequests: Peer["uiRequests"] = [];
		let channel!: RpcChannel;
		channel = new RpcChannel({
			write: (line) => socket.write(line),
			onEvent: (record) => events.push(record),
			onUiRequest: (record) =>
				uiRequests.push({
					record,
					respond: (value) => channel.send(value),
				}),
			onLog: (message) => logs.push(`[peer] ${message}`),
		});
		socket.on("data", (chunk) => {
			for (const line of decoder.push(chunk)) channel.handleLine(line);
		});
		socket.on("error", reject);
		socket.once("connect", () => resolve({ socket, channel, uiRequests, events }));
	});
}

function waitForEvent(peer: Peer, type: string, timeoutMs = 5000): Promise<Record<string, unknown>> {
	const existing = peer.events.find((event) => event.type === type);
	if (existing) return Promise.resolve(existing);
	return withTimeout(
		new Promise((resolve) => {
			const timer = setInterval(() => {
				const found = peer.events.find((event) => event.type === type);
				if (found) {
					clearInterval(timer);
					resolve(found);
				}
			}, 25);
		}),
		timeoutMs,
		`timed out waiting for ${type}`,
	);
}

try {
	// --- handshake -----------------------------------------------------------
	const peer = await connect({ id: "h1", type: "hello", v: 1, cwd: process.cwd() });
	const hello = await peer.channel.request<{ pid: number; cwd: string; version: number }>(
		"hello",
		{ type: "hello", v: 1 },
		{ timeoutMs: 5000 },
	);
	check("hello returns a pid", typeof hello.pid === "number" && hello.pid > 0, hello);
	check("hello echoes cwd", hello.cwd === process.cwd(), hello);
	check("bridge reports one session", bridge.sessionCount() === 1, bridge.sessionCount());

	// --- prompt / settle / last text ----------------------------------------
	const promptResponse = await peer.channel.request<{ disposition: string }>("prompt", { message: "hello" });
	check("prompt accepted", promptResponse.disposition === "started", promptResponse);
	const settled = await waitForEvent(peer, "agent_settled");
	check("agent_settled received", settled.type === "agent_settled", settled);
	const last = await peer.channel.request<{ text: string }>("get_last_assistant_text");
	check("assistant text round-trips", last.text === "pong:hello", last);
	check("streaming deltas arrived", peer.events.some((event) => event.type === "message_update"), peer.events.length);

	// --- remote extension UI forwarding -------------------------------------
	const uiPrompt = peer.channel.request("prompt", { message: "ask-permission" });
	await uiPrompt;
	await withTimeout(
		new Promise<void>((resolve) => {
			const timer = setInterval(() => {
				if (peer.uiRequests.length > 0) {
					clearInterval(timer);
					resolve();
				}
			}, 25);
		}),
		5000,
		"timed out waiting for extension_ui_request",
	);
	const request = peer.uiRequests[0];
	check("ui request forwarded", request.record.method === "confirm", request.record);
	request.respond({ type: "extension_ui_response", id: request.record.id, confirmed: true });
	await waitForEvent(peer, "agent_settled");
	await new Promise((resolve) => setTimeout(resolve, 100));
	const afterUi = await peer.channel.request<{ text: string }>("get_last_assistant_text");
	check("ui answer reached the remote", afterUi.text === "pong:ask-permission", afterUi);

	// --- concurrency: a second connection is a second session ---------------
	const peerB = await connect({ id: "h2", type: "hello", v: 1 });
	await peerB.channel.request("hello", { type: "hello", v: 1 }, { timeoutMs: 5000 });
	check("bridge reports two sessions", bridge.sessionCount() === 2, bridge.sessionCount());
	await Promise.all([
		peer.channel.request("prompt", { message: "one" }),
		peerB.channel.request("prompt", { message: "two" }),
	]);
	await Promise.all([waitForEvent(peer, "agent_settled"), waitForEvent(peerB, "agent_settled")]);
	const [textA, textB] = await Promise.all([
		peer.channel.request<{ text: string }>("get_last_assistant_text"),
		peerB.channel.request<{ text: string }>("get_last_assistant_text"),
	]);
	check("session A isolated", textA.text === "pong:one", textA);
	check("session B isolated", textB.text === "pong:two", textB);

	// --- rejection paths ----------------------------------------------------
	const badPeer = await connect({ id: "h3", type: "hello", v: 1 });
	let badHelloError = "";
	try {
		await badPeer.channel.request("hello", { type: "hello", v: 99 }, { timeoutMs: 5000 });
	} catch (error) {
		badHelloError = error instanceof Error ? error.message : String(error);
	}
	check("protocol mismatch rejected", /protocol mismatch/i.test(badHelloError), badHelloError);

	const notHello = await connect({ id: "h4", type: "hello", v: 1 });
	let notHelloError = "";
	try {
		await notHello.channel.request("prompt", { message: "no hello" }, { timeoutMs: 5000 });
	} catch (error) {
		notHelloError = error instanceof Error ? error.message : String(error);
	}
	check("missing hello rejected", /expected a hello record/i.test(notHelloError), notHelloError);

	peer.socket.destroy();
	peerB.socket.destroy();
	badPeer.socket.destroy();
	notHello.socket.destroy();
} catch (error) {
	failures++;
	console.error("  FAIL unexpected error:", error);
} finally {
	await bridge.close();
}

console.log(`\n${failures === 0 ? "PASS" : `FAIL (${failures})`} — ${logs.length} log lines`);
process.exit(failures === 0 ? 0 : 1);
