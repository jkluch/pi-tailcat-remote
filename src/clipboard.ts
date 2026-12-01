import { spawnSync } from "node:child_process";

/**
 * Read the system clipboard as text.
 *
 * Pi exports `copyToClipboard` but not `readClipboardText`, so this shells out
 * to the platform's own tool. Returns undefined when nothing usable is there.
 */
export function readClipboardText(): string | undefined {
	const attempts: Array<[string, string[]]> = [];
	if (process.platform === "win32") {
		attempts.push(["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-Clipboard -Raw"]]);
	} else if (process.platform === "darwin") {
		attempts.push(["pbpaste", []]);
	} else {
		if (process.env.WAYLAND_DISPLAY) attempts.push(["wl-paste", ["--no-newline"]]);
		if (process.env.DISPLAY) {
			attempts.push(["xclip", ["-selection", "clipboard", "-o"]]);
			attempts.push(["xsel", ["--clipboard", "--output"]]);
		}
	}

	for (const [command, args] of attempts) {
		try {
			const result = spawnSync(command, args, { encoding: "utf8", timeout: 3000, windowsHide: true });
			if (result.status === 0 && typeof result.stdout === "string" && result.stdout.trim()) {
				return result.stdout;
			}
		} catch {
			// Try the next tool.
		}
	}
	return undefined;
}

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
