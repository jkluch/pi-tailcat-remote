/**
 * Copy text to the system clipboard, but only from an interactive terminal.
 *
 * In RPC and print modes stdout carries the protocol stream, and Pi's clipboard
 * helper may emit an OSC 52 escape sequence there, which would corrupt it. A
 * non-TTY stdout is the reliable signal for those modes.
 *
 * The import is dynamic so a resolution failure degrades to "not copied"
 * instead of breaking extension load.
 */
export async function copyToClipboardSafely(text: string): Promise<boolean> {
	if (!process.stdout.isTTY) return false;
	try {
		const { copyToClipboard } = await import("@earendil-works/pi-coding-agent");
		await copyToClipboard(text);
		return true;
	} catch {
		return false;
	}
}
