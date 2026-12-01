/** Wire protocol between a local agent (Tailcat client) and a remote sub-agent's bridge. */

export const PROTOCOL_VERSION = 1;

/** First record the local agent sends on a fresh tunnel connection. */
export interface HelloRequest {
	id?: string;
	type: "hello";
	v: number;
	cwd?: string;
	name?: string;
	ephemeral?: boolean;
	trust?: "approve" | "no-approve" | "inherit";
	model?: string;
	thinking?: string;
	args?: string[];
}

export interface HelloResponseData {
	pid: number;
	cwd: string;
	pi: string;
	version: number;
}

export function helloFailure(id: string | undefined, error: string): string {
	return `${JSON.stringify({ id, type: "response", command: "hello", success: false, error })}\n`;
}

export function helloSuccess(id: string | undefined, data: HelloResponseData): string {
	return `${JSON.stringify({ id, type: "response", command: "hello", success: true, data })}\n`;
}

/** Drop argv that would fight the bridge's own framing or session handling. */
export function sanitizeRemoteArgs(args: unknown): string[] {
	if (!Array.isArray(args)) return [];
	const out: string[] = [];
	for (let i = 0; i < args.length && out.length < 32; i++) {
		const value = args[i];
		if (typeof value !== "string" || value.length === 0 || value.length > 4096) continue;
		if (value === "--mode" || value === "-m") {
			i++; // also drop its value
			continue;
		}
		out.push(value);
	}
	return out;
}
