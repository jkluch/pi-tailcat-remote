import { DEFAULT_BRIDGE_PORT } from "./config.ts";

export interface RemoteTarget {
	address: string;
	port: number;
	cwd?: string;
}

/**
 * Parse `addr`, `addr@port`, or an explicit port.
 *
 * Whitespace is stripped before parsing. A tailcat address is long enough to
 * wrap across lines in a Pi notification, and copying it out of a terminal
 * drags along the newlines and the panel's leading padding. None of that is
 * part of the address, so a mangled paste is normalised rather than rejected.
 */
export function parseTarget(raw: string, explicitPort: string | undefined, defaultPort: number): RemoteTarget {
	let address = raw.replace(/\s+/g, "");
	let port = defaultPort;

	const at = address.lastIndexOf("@");
	if (at > 0) {
		const candidate = Number(address.slice(at + 1));
		if (Number.isInteger(candidate) && candidate > 0 && candidate < 65536) {
			port = candidate;
			address = address.slice(0, at);
		}
	}

	if (explicitPort) {
		const candidate = Number(explicitPort);
		if (Number.isInteger(candidate) && candidate > 0 && candidate < 65536) port = candidate;
	}

	if (!address) throw new Error("usage: /tailcat connect <tc-addr[@port]>");
	if (/^tc/.test(address) && !/^tc[A-Za-z0-9_-]{16,}$/.test(address)) {
		throw new Error(`that does not look like a complete tailcat address (did the copy truncate it?): ${address}`);
	}
	return { address, port };
}

/**
 * Pull a tailcat address out of text that was copied from a notification.
 *
 * Copying the `/tailcat serve` output drags along the command, the panel's
 * leading padding, and often the prose around it. The address is also long
 * enough to wrap, so the lines have to be rejoined before matching.
 */
export function extractAddress(text: string): string | undefined {
	// A copied notification is several paragraphs; the address lives in the one
	// that mentions `connect`. Going paragraph by paragraph keeps trailing prose
	// from being glued onto the address.
	for (const block of text.split(/\r?\n[ \t]*\r?\n/)) {
		const flat = block.replace(/\s+/g, "");
		let body = flat;
		// "tailcatconnecttc..." contains a "tc" inside "tailcat", so the command
		// has to be removed before looking for the address.
		if (!body.startsWith("tc")) {
			const marker = body.lastIndexOf("connect");
			if (marker >= 0) body = body.slice(marker + "connect".length);
		}
		const match = /^tc[A-Za-z0-9_-]{16,}(?:@[0-9]{1,5})?/.exec(body);
		if (match) return match[0];
	}
	return undefined;
}

function isPortToken(token: string): boolean {
	return /^[0-9]{1,5}$/.test(token) && Number(token) > 0 && Number(token) < 65536;
}

/**
 * Fold the positional tokens of `/tailcat connect` into an address and a port.
 *
 * A wrapped paste arrives as several tokens, because argument splitting treats
 * newlines like spaces. Only a number can be a port, so every non-numeric token
 * belongs to the address. Treating one as a port instead is how the tail of a
 * wrapped address used to disappear silently.
 */
export function joinAddressTokens(tokens: string[]): { raw: string; port?: string } {
	const rest = [...tokens];
	let raw = rest.shift() ?? "";
	while (rest.length > 0 && !isPortToken(rest[0])) {
		raw += rest.shift();
	}
	return { raw, port: rest.shift() };
}

/**
 * Prefer `candidate` when the submitted address is only a prefix of it, which
 * means a copy lost its tail. Addresses are random keys, so a shared prefix of
 * this length cannot be a different machine.
 */
export function preferComplete(submitted: string, candidate: string | undefined): string | undefined {
	if (!candidate) return undefined;
	const bare = submitted.split("@")[0];
	return candidate.length > bare.length && candidate.startsWith(bare) ? candidate : undefined;
}

export function shortAddress(value: string): string {
	return value.length > 20 ? `${value.slice(0, 12)}…${value.slice(-6)}` : value;
}

export function shareString(port: number, address: string): string {
	return port === DEFAULT_BRIDGE_PORT ? address : `${address}@${port}`;
}
