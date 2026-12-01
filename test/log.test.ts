// Log policy: bounded size via rotation, level filtering, long-line clipping.
//
// Run: node test/log.test.ts
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { makeLog } from "../src/log.ts";
import type { Config } from "../src/config.ts";

let failures = 0;
const check = (name: string, condition: boolean, detail?: unknown) => {
	if (condition) console.log(`  ok   ${name}`);
	else {
		failures++;
		console.log(`  FAIL ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
	}
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function cfg(overrides: Partial<Config>): Config {
	return {
		logDir: mkdtempSync(join(tmpdir(), "pi-log-test-")),
		logLevel: "info",
		logMaxBytes: 2_000_000,
		logKeep: 1,
		...overrides,
	} as Config;
}

// ---------------------------------------------------------------- rotation
{
	const config = cfg({ logMaxBytes: 500, logKeep: 1 });
	const log = makeLog(config, "rotate");
	const file = join(config.logDir, "rotate.log");

	for (let i = 0; i < 12; i++) log(`line ${i} ${"x".repeat(40)}`);
	check("writes below the cap stay in one file", !existsSync(`${file}.1`), existsSync(`${file}.1`));

	await sleep(1100); // rotation is checked at most once a second
	log("trigger");
	await sleep(50);

	check("rotation produced a .1 file", existsSync(`${file}.1`), existsSync(`${file}.1`));
	const current = existsSync(file) ? statSync(file).size : 0;
	const previous = existsSync(`${file}.1`) ? statSync(`${file}.1`).size : 0;
	check("current file restarted small", current < 200, current);
	check("previous file holds the overflow", previous > 400, previous);
	check("total on disk stays near two files", current + previous < 1400, current + previous);
}

// ------------------------------------------------------------ keep: 0
{
	const config = cfg({ logMaxBytes: 300, logKeep: 0 });
	const log = makeLog(config, "drop");
	const file = join(config.logDir, "drop.log");
	for (let i = 0; i < 10; i++) log(`line ${i} ${"y".repeat(40)}`);
	await sleep(1100);
	log("trigger");
	await sleep(50);
	check("logKeep:0 discards instead of rotating", !existsSync(`${file}.1`), existsSync(`${file}.1`));
	check("logKeep:0 truncates the live file", !existsSync(file) || statSync(file).size < 200, existsSync(file) ? statSync(file).size : 0);
}

// ------------------------------------------------------------- levels
{
	const quiet = cfg({ logLevel: "quiet" });
	const quietLog = makeLog(quiet, "quiet");
	quietLog("info line");
	quietLog.error?.("error line");
	const quietText = readFileSync(join(quiet.logDir, "quiet.log"), "utf8");
	check("quiet drops info", !quietText.includes("info line"), quietText);
	check("quiet keeps errors", quietText.includes("[error] error line"), quietText);

	const info = cfg({ logLevel: "info" });
	const infoLog = makeLog(info, "info");
	infoLog("info line");
	infoLog.debug?.("debug line");
	const infoText = readFileSync(join(info.logDir, "info.log"), "utf8");
	check("info keeps info", infoText.includes("info line"), infoText);
	check("info drops debug", !infoText.includes("debug line"), infoText);

	const debug = cfg({ logLevel: "debug" });
	const debugLog = makeLog(debug, "debug");
	debugLog.debug?.("debug line");
	check("debug keeps debug", readFileSync(join(debug.logDir, "debug.log"), "utf8").includes("debug line"));
}

// --------------------------------------------------------- line clipping
{
	const config = cfg({});
	const log = makeLog(config, "long");
	log(`start ${"z".repeat(5000)}`);
	const text = readFileSync(join(config.logDir, "long.log"), "utf8");
	const line = text.trimEnd().split("\n")[0];
	check("very long lines are clipped", line.length < 1600, line.length);
	check("clipping is marked", line.endsWith("…"), line.slice(-5));
}

console.log(`\n${failures === 0 ? "PASS" : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
