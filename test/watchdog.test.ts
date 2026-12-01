// Bridge watchdog: a silent remote Pi is probed and then killed, while a
// healthy but idle one keeps its session and never sees the probe traffic.
//
// Run: node test/watchdog.test.ts
import net from "node:net";
import process from "node:process";
import { startBridge, type BridgeHandle } from "../src/bridge.ts";
import { LineDecoder, RpcChannel } from "../src/rpc.ts";

let failures = 0;
const check = (name: string, condition: boolean, detail?: unknown) => {
	if (condition) console.log(`  ok   ${name}`);
	else {
		failures++;
		console.log(`  FAIL ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
	}
};

const WATCHDOG = { intervalMs: 100, idleMs: 300, timeoutMs: 500 };

/** Capture every level: probe lines are debug, kills are error. */
function sink(lines: string[]) {
	const fn = ((message: string) => lines.push(`info ${message}`)) as Record<string, unknown>;
	fn.error = (message: string) => lines.push(`error ${message}`);
	fn.debug = (message: string) => lines.push(`debug ${message}`);
	return fn as unknown as (message: string) => void;
}

interface Peer {
	socket: net.Socket;
	channel: RpcChannel;
	logs: string[];
	closed: boolean;
}

async function connect(bridge: BridgeHandle): Promise<Peer> {
	const socket = net.connect(bridge.port, "127.0.0.1");
	const decoder = new LineDecoder();
	const logs: string[] = [];
	const peer: Peer = { socket, channel: undefined as unknown as RpcChannel, logs, closed: false };
	peer.channel = new RpcChannel({
		write: (line) => socket.write(line),
		onLog: (message) => logs.push(message),
		onClose: () => {
			peer.closed = true;
		},
	});
	socket.on("data", (chunk) => {
		for (const line of decoder.push(chunk)) peer.channel.handleLine(line);
	});
	socket.on("close", () => {
		peer.closed = true;
		peer.channel.close(new Error("socket closed"));
	});
	await new Promise<void>((resolve, reject) => {
		socket.once("connect", resolve);
		socket.once("error", reject);
	});
	await peer.channel.request("hello", { type: "hello", v: 1 }, { timeoutMs: 5000 });
	return peer;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- live remote
{
	const logs: string[] = [];
	const bridge = await startBridge({
		port: 0,
		launch: { command: process.execPath, args: ["test/fake-pi.mjs"], description: "fake-pi" },
		defaultCwd: process.cwd(),
		helloTimeoutMs: 5000,
		watchdog: WATCHDOG,
		log: sink(logs),
	});
	const peer = await connect(bridge);
	await sleep(1500);

	check("healthy idle session survives probing", bridge.sessionCount() === 1, bridge.sessionCount());
	check("watchdog probed the idle remote", logs.some((line) => line.includes("probing idle")), logs.slice(-4));
	check("watchdog did not kill a responsive remote", !logs.some((line) => line.includes("did not answer")), logs);

	// The probe must not leak into the guest's stream, or it would look like an
	// uncorrelated response and could confuse a client that tracks ids.
	check("probe responses are swallowed", !peer.logs.some((line) => /unknown request|uncorrelated/.test(line)), peer.logs);

	const state = await peer.channel.request<{ sessionId?: string }>("get_state", {}, { timeoutMs: 5000 });
	check("stream still works after probing", state.sessionId === "stub-session", state);

	peer.socket.destroy();
	await bridge.close();
}

// --------------------------------------------------------------- dead remote
{
	const logs: string[] = [];
	const bridge = await startBridge({
		port: 0,
		launch: { command: process.execPath, args: ["test/silent-pi.mjs"], description: "silent-pi" },
		defaultCwd: process.cwd(),
		helloTimeoutMs: 5000,
		watchdog: WATCHDOG,
		log: sink(logs),
	});
	const peer = await connect(bridge);
	check("silent remote starts connected", bridge.sessionCount() === 1, bridge.sessionCount());

	await sleep(2500);

	check(
		"watchdog killed the unresponsive remote",
		logs.some((line) => line.includes("did not answer a probe")),
		logs.slice(-6),
	);
	check("session count dropped to zero", bridge.sessionCount() === 0, bridge.sessionCount());
	check("guest connection was closed", peer.closed, peer.closed);

	await bridge.close();
}

// -------------------------------------------------------------- can be off
{
	const logs: string[] = [];
	const bridge = await startBridge({
		port: 0,
		launch: { command: process.execPath, args: ["test/silent-pi.mjs"], description: "silent-pi" },
		defaultCwd: process.cwd(),
		helloTimeoutMs: 5000,
		watchdog: false,
		log: sink(logs),
	});
	const peer = await connect(bridge);
	await sleep(1500);
	check("watchdog can be disabled", bridge.sessionCount() === 1 && !logs.some((line) => line.includes("watchdog")), logs);
	peer.socket.destroy();
	await bridge.close();
}

console.log(`\n${failures === 0 ? "PASS" : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
