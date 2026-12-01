#!/usr/bin/env node
// A Pi stand-in that never answers: simulates a wedged or unreachable remote
// agent behind a tunnel that still looks open.
import process from "node:process";

const modeIndex = process.argv.indexOf("--mode");
if (modeIndex === -1 || process.argv[modeIndex + 1] !== "rpc") {
	process.stderr.write("[silent-pi] expected --mode rpc\n");
	process.exit(2);
}
process.stderr.write("[silent-pi] up, going silent\n");

// Consume stdin so the parent does not see EPIPE, but never write anything.
process.stdin.resume();
process.stdin.on("data", () => {});
setInterval(() => {}, 1 << 30);
