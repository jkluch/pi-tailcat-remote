#!/usr/bin/env node
// A stand-in for `pi --mode rpc` used by the extension's tests.
// It speaks just enough of the RPC protocol to exercise the bridge.
import process from "node:process";

const args = process.argv.slice(2);
process.stderr.write(`[fake-pi] argv=${JSON.stringify(args)} cwd=${process.cwd()}\n`);
const modeIndex = args.indexOf("--mode");
if (modeIndex === -1 || args[modeIndex + 1] !== "rpc") {
	process.stderr.write("[fake-pi] expected --mode rpc\n");
	process.exit(2);
}

const send = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);

let buffer = "";
let lastText = "";
let pendingUi = null;
let aborted = false;

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let index = buffer.indexOf("\n");
	while (index !== -1) {
		const line = buffer.slice(0, index).replace(/\r$/, "");
		buffer = buffer.slice(index + 1);
		if (line.trim()) {
			try {
				handle(JSON.parse(line));
			} catch (error) {
				send({ type: "response", command: "parse", success: false, error: String(error) });
			}
		}
		index = buffer.indexOf("\n");
	}
});

process.stdin.on("end", () => process.exit(0));

function handle(message) {
	switch (message.type) {
		case "prompt":
			send({ id: message.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
			void run(String(message.message ?? ""));
			return;
		case "get_last_assistant_text":
			send({
				id: message.id,
				type: "response",
				command: "get_last_assistant_text",
				success: true,
				data: { text: lastText },
			});
			return;
		case "get_state":
			send({
				id: message.id,
				type: "response",
				command: "get_state",
				success: true,
				data: {
					sessionId: "stub-session",
					sessionFile: "/tmp/stub-session.jsonl",
					model: { id: "stub/model" },
					messageCount: 2,
					isStreaming: false,
				},
			});
			return;
		case "get_session_stats":
			send({
				id: message.id,
				type: "response",
				command: "get_session_stats",
				success: true,
				data: { sessionFile: "/tmp/stub-session.jsonl", tokens: { total: 42 }, cost: 0 },
			});
			return;
		case "abort":
			aborted = true;
			send({ id: message.id, type: "response", command: "abort", success: true, data: {} });
			return;
		case "extension_ui_response":
			if (pendingUi && pendingUi.id === message.id) {
				const resolve = pendingUi.resolve;
				pendingUi = null;
				resolve(message);
			}
			return;
		default:
			if (message.id) {
				send({ id: message.id, type: "response", command: message.type, success: true, data: {} });
			}
	}
}

async function run(prompt) {
	aborted = false;
	send({ type: "agent_start" });
	send({ type: "turn_start" });
	send({ type: "message_start", message: { role: "assistant", content: [] } });

	if (prompt.includes("ask-permission")) {
		const answer = await new Promise((resolve) => {
			pendingUi = { id: "ui-1", resolve };
			send({
				type: "extension_ui_request",
				id: "ui-1",
				method: "confirm",
				title: "Remote wants permission",
				message: "Run the dangerous thing?",
			});
		});
		send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `ui:${answer.confirmed}` } });
	}

	for (const token of ["po", "ng"]) {
		send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: token } });
	}

	lastText = `pong:${prompt}`;
	send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: lastText }] } });
	send({ type: "turn_end", message: { role: "assistant", content: [] }, toolResults: [] });
	send({ type: "agent_end", messages: [], willRetry: false });
	send({ type: "agent_settled", aborted });
}
