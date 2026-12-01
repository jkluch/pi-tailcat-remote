// Installs the official tailcat release into the Pi agent bin directory.
// Run: node test/install.test.ts
import { installTailcat, resolveTailcatBin } from "../src/tailcat.ts";
import { loadConfig } from "../src/config.ts";
import { spawnSync } from "node:child_process";

const cfg = loadConfig();
const existing = resolveTailcatBin(cfg);
console.log(`existing: ${existing ?? "none"}`);

const path = existing ?? (await installTailcat((message) => console.log(message)));
console.log(`tailcat: ${path}`);

const version = spawnSync(path, ["--version"], { encoding: "utf8" });
console.log(`--version -> code=${version.status} stdout=${(version.stdout || "").trim()} stderr=${(version.stderr || "").trim()}`);

const help = spawnSync(path, ["serve", "--help"], { encoding: "utf8" });
console.log(`serve --help -> code=${help.status} (${(help.stderr || help.stdout || "").trim().split("\n").length} lines)`);
process.exit(version.status === 0 || (version.stderr || "").includes("tailcat") ? 0 : 1);
