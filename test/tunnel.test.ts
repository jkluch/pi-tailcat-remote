// Full stack: bridge + tailcat serve + tailcat client + a real remote Pi.
// Both ends run on this machine but use separate tailcat identities, so this
// exercises the real tunnel.
//
// Run locally:            node test/tunnel.test.ts
// Run against another host: node test/tunnel.test.ts <tc-addr[@port]>
import net from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { startBridge, type BridgeHandle } from "../src/bridge.ts";
import { loadConfig } from "../src/config.ts";
import { resolvePiLaunch } from "../src/pi-bin.ts";
import { RemoteSession } from "../src/remote.ts";
import { resolveTailcatBin, startTailcatServe, type TailcatServer } from "../src/tailcat.ts";

const cfg = loadConfig();
const tailcatBin = resolveTailcatBin(cfg);
if (!tailcatBin) {
	console.error("tailcat is not installed; run `node test/install.test.ts` first");
	process.exit(1);
}

const logs: string[] = [];
const log = (message: string) => {
	logs.push(message);
	if (process.env.PI_TAILCAT_TEST_VERBOSE) console.log(message);
};

let failures = 0;
const check = (name: string, condition: boolean, detail?: unknown) => {
	if (condition) console.log(`  ok   ${name}`);
	else {
		failures++;
		console.log(`  FAIL ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
	}
};

const external = process.argv[2];
let bridge: BridgeHandle | undefined;
let server: TailcatServer | undefined;
let address: string;
let port: number;

if (external) {
	const at = external.lastIndexOf("@");
	address = at > 0 ? external.slice(0, at) : external;
	port = at > 0 ? Number(external.slice(at + 1)) : cfg.bridgePort;
	console.log(`guest mode against ${address.slice(0, 16)}…:${port}`);
} else {
	const cwd = mkdtempSync(join(tmpdir(), "pi-tunnel-test-"));
	const launch = resolvePiLaunch(cfg);
	console.log(`pi: ${launch.description}`);
	bridge = await startBridge({ port: 0, launch, defaultCwd: cwd, helloTimeoutMs: 120_000, log });
	port = bridge.port;
	server = startTailcatServe({ bin: tailcatBin, port, log });
	address = await server.address;
	console.log(`host: bridge :${port} tailcat ${address.slice(0, 16)}…`);
	console.log(`remote cwd: ${cwd}`);
}

const sessions: RemoteSession[] = [];
const makeSession = (id: string) =>
	RemoteSession.connect(id, {
		tailcatBin,
		address,
		port,
		ephemeral: true,
		trust: "approve",
		helloTimeoutMs: 120_000,
		log,
		onUiRequest: (record, respond) => {
			console.log(`  (remote ui: ${String(record.method)})`);
			respond({ type: "extension_ui_response", id: record.id, confirmed: true, value: "Yes" });
		},
	});

try {
	// --- one session, one turn ---------------------------------------------
	const started = Date.now();
	const main = await makeSession("main");
	sessions.push(main);
	console.log(`connected in ${Date.now() - started}ms: pid=${main.hello.pid} cwd=${main.hello.cwd}`);
	check("tunnel handshake completed", typeof main.hello.pid === "number" && main.hello.pid > 0, main.hello);

	const turnStarted = Date.now();
	let sawProgress = false;
	const result = await main.prompt("Reply with exactly the single word: pong", {
		timeoutMs: 240_000,
		onProgress: () => {
			sawProgress = true;
		},
	});
	console.log(`turn finished in ${Date.now() - turnStarted}ms`);
	console.log(`text: ${JSON.stringify(result.text)}`);
	check("remote turn produced text", result.text.trim().length > 0, result);
	check("text mentions pong", /pong/i.test(result.text), result.text);
	check("progress updates fired", sawProgress);
	check("stats returned", result.stats !== null);

	// --- a second session is a second remote Pi ----------------------------
	const second = await makeSession("s1");
	sessions.push(second);
	check("second session has a different pid", second.hello.pid !== main.hello.pid, {
		main: main.hello.pid,
		second: second.hello.pid,
	});

	const [a, b] = await Promise.all([
		main.prompt("Reply with exactly: alpha", { timeoutMs: 240_000 }),
		second.prompt("Reply with exactly: beta", { timeoutMs: 240_000 }),
	]);
	check("parallel turn A", /alpha/i.test(a.text), a.text);
	check("parallel turn B", /beta/i.test(b.text), b.text);

	// --- the same session keeps its history across turns -------------------
	const before = await main.state();
	const followUp = await main.prompt("Reply with exactly: gamma", { timeoutMs: 240_000 });
	const after = await main.state();
	check("follow-up turn works", /gamma/i.test(followUp.text), followUp.text);
	check(
		"session accumulated history instead of starting over",
		Number(after?.messageCount ?? 0) > Number(before?.messageCount ?? 0),
		{ before: before?.messageCount, after: after?.messageCount },
	);
} catch (error) {
	failures++;
	console.error("  FAIL unexpected error:", error);
} finally {
	await Promise.all(sessions.map((session) => session.close()));
	server?.stop();
	await bridge?.close();
}

if (failures > 0) {
	console.log(`\nlast logs:\n${logs.slice(-30).join("\n")}`);
}
console.log(`\n${failures === 0 ? "PASS" : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
