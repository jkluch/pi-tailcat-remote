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

export function shortAddress(value: string): string {
	return value.length > 20 ? `${value.slice(0, 12)}…${value.slice(-6)}` : value;
}

export function shareString(port: number, address: string): string {
	return port === DEFAULT_BRIDGE_PORT ? address : `${address}@${port}`;
}
