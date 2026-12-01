// Target parsing, including the mangled paste a wrapped notification produces.
//
// Run: node test/target.test.ts
import process from "node:process";
import { extractAddress, joinAddressTokens, parseTarget, preferComplete, shareString, shortAddress } from "../src/target.ts";

let failures = 0;
const check = (name: string, condition: boolean, detail?: unknown) => {
	if (condition) console.log(`  ok   ${name}`);
	else {
		failures++;
		console.log(`  FAIL ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
	}
};

const ADDR = `tc${"A1b2C3d4E5f6G7h8I9j0".repeat(3)}`; // 62-char base64url body
const ADDR2 =
	"tcpGFwWCAHgWn0wEwvEbykeotk0Mb7a5CwoaczEGKVLTQ_AVabdmFrWCAZ4sHVivb_vo4DoTRFkI_UanWARMKLM8Xtb6dGfWLSDWFxWCC1o9U5ji0GXTiUOg72w_Agr9qTB_xXLxYpnjZb3jI6K2FpGQEt";
const DEFAULT = 43117;

// ------------------------------------------------------------------ plain
{
	const parsed = parseTarget(ADDR, DEFAULT);
	check("plain address keeps the default port", parsed.port === DEFAULT, parsed.port);
	check("plain address is untouched", parsed.address === ADDR, parsed.address);
}

// -------------------------------------------------------------- addr@port
{
	const parsed = parseTarget(`${ADDR}@5000`, DEFAULT);
	check("@port is extracted", parsed.port === 5000, parsed.port);
	check("@port is stripped from the address", parsed.address === ADDR, parsed.address);
}

{
	const parsed = parseTarget(`${ADDR}@6000`, DEFAULT);
	check("@port wins over the default", parsed.port === 6000, parsed.port);
}

// -------------------------------------------------- mangled copy from a panel
// This is what the user actually gets when the command wraps: newlines plus the
// notification's leading padding, spread through the address.
{
	const wrapped = [`   ${ADDR.slice(0, 30)}`, `      ${ADDR.slice(30, 50)}`, `  ${ADDR.slice(50)}`].join("\n");
	const parsed = parseTarget(wrapped, DEFAULT);
	check("wrapped paste is rejoined", parsed.address === ADDR, parsed.address);
	check("wrapped paste keeps the default port", parsed.port === DEFAULT, parsed.port);
}

{
	const wrappedPort = `  ${ADDR.slice(0, 40)}\n   ${ADDR.slice(40)}@5000  `;
	const parsed = parseTarget(wrappedPort, DEFAULT);
	check("wrapped paste with @port still parses the port", parsed.port === 5000, parsed.port);
	check("wrapped paste with @port still parses the address", parsed.address === ADDR, parsed.address);
}

{
	const tabs = `${ADDR.slice(0, 20)}\t\t${ADDR.slice(20)}`;
	check("tabs are stripped", parseTarget(tabs, DEFAULT).address === ADDR);
}

// ---------------------------------------------------------------- rejection
{
	let message = "";
	try {
		parseTarget(ADDR.slice(0, 10), DEFAULT);
	} catch (error) {
		message = error instanceof Error ? error.message : String(error);
	}
	check("a truncated address is rejected", /complete tailcat address/.test(message), message);
}

{
	let message = "";
	try {
		parseTarget("   ", DEFAULT);
	} catch (error) {
		message = error instanceof Error ? error.message : String(error);
	}
	check("whitespace-only input is rejected", /usage/.test(message), message);
}

// -------------------------------------------------- copied from a notification
// The real thing, pasted out of the /tailcat serve panel: the command on one
// line, the address wrapped across two, every line carrying a leading space.
{
	const pasted = [
		"/tailcat connect",
		" tcpGFwWCAHgWn0wEwvEbykeotk0Mb7a5CwoaczEGKVLTQ_AVabdmFrWCAZ4sHVivb_vo4DoTRFkI_UanWARMKLM8Xtb6dGfWLSDWFxWCC1o9U5ji0GXTiUOg72w_Agr9qTB_xXLxYpnjZb3jI6K",
		" 2FpGQEt",
	].join("\n");
	const found = extractAddress(pasted);
	check("wrapped notification copy is rejoined", found === ADDR2, found);
}

{
	const whole = [
		"Tailcat server ready. The connect command is on your clipboard.",
		"",
		`/tailcat connect ${ADDR2}`,
		"",
		"Run it on the local agent. The address is a credential.",
	].join("\n");
	check("address found inside the whole notification", extractAddress(whole) === ADDR2, extractAddress(whole));
}

{
	check("bare address is found", extractAddress(`  ${ADDR2}  `) === ADDR2);
	check("address with @port keeps the port", extractAddress(`${ADDR2}@5000`) === `${ADDR2}@5000`, extractAddress(`${ADDR2}@5000`));
	check("text without an address yields nothing", extractAddress("nothing to see here") === undefined);
}

// -------------------------------------------------- rejoining the positionals
// `splitArgs` treats newlines like spaces, so the reported paste became
// ["connect", "tcpGFw…jZb3jI6K", "2FpGQEt"]. The tail used to be read as a port.
{
	const truncated = ADDR2.slice(0, ADDR2.length - 7);
	const joined = joinAddressTokens([truncated, ADDR2.slice(ADDR2.length - 7)]);
	check("wrapped paste tokens are rejoined", joined === ADDR2, joined);

	const three = joinAddressTokens([ADDR2.slice(0, 60), ADDR2.slice(60, 120), ADDR2.slice(120)]);
	check("three fragments are all rejoined", three === ADDR2, three);

	check("a single token is untouched", joinAddressTokens([ADDR2]) === ADDR2);
}

{
	// The port belongs in the address: `<addr>@<port>`, never a second argument.
	let message = "";
	try {
		joinAddressTokens([ADDR2, "5000"]);
	} catch (error) {
		message = error instanceof Error ? error.message : String(error);
	}
	check("a separate port argument is rejected", /belongs in the address/.test(message), message);
}

{
	const truncated = ADDR2.slice(0, ADDR2.length - 7);
	// The exact block from the bug report, through the same pipeline the command
	// layer uses: split on whitespace, drop the subcommand, then rejoin.
	const paste = ["/tailcat connect", ` ${truncated}`, ` ${ADDR2.slice(ADDR2.length - 7)}`].join("\n");
	const tokens = paste.trim().split(/\s+/);
	check("the subcommand is recognised", tokens.shift() === "/tailcat" && tokens.shift() === "connect", tokens);
	const joined = joinAddressTokens(tokens);
	const parsed = parseTarget(joined, DEFAULT);
	check("the reported paste parses end to end", parsed.address === ADDR2, parsed.address);
	check("and keeps the default port", parsed.port === DEFAULT, parsed.port);
}

// ------------------------------------------ preferring the complete clipboard
{
	const truncated = ADDR2.slice(0, ADDR2.length - 7);
	check("a longer clipboard address wins", preferComplete(truncated, ADDR2) === ADDR2);
	check("an equal address is left alone", preferComplete(ADDR2, ADDR2) === undefined);
	check("an unrelated address is ignored", preferComplete(truncated, ADDR) === undefined);
	check("a missing clipboard address is ignored", preferComplete(truncated, undefined) === undefined);
	check("@port on the submitted side is handled", preferComplete(`${truncated}@5000`, ADDR2) === ADDR2);
}

// ----------------------------------------------------------------- helpers
{
	check("shareString omits the default port", shareString(DEFAULT, ADDR) === ADDR);
	check("shareString appends a non-default port", shareString(5000, ADDR) === `${ADDR}@5000`);
	check("shortAddress truncates long addresses", shortAddress(ADDR).length < ADDR.length);
}

console.log(`\n${failures === 0 ? "PASS" : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
