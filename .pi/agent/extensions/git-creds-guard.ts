// Blocks bash git commit/push while GPG or SSH credentials are locked; logic lives in ~/.local/bin/git-creds-check.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function runHook(command: string): Promise<{ code: number | null; stderr: string }> {
	return new Promise((resolve) => {
		const proc = spawn(join(homedir(), ".local/bin/git-creds-check"), ["--hook"], { stdio: ["pipe", "ignore", "pipe"] });
		let stderr = "";
		proc.stderr.on("data", (d) => (stderr += d));
		proc.on("error", (e) => resolve({ code: null, stderr: String(e) }));
		proc.on("close", (code) => resolve({ code, stderr }));
		proc.stdin.end(JSON.stringify({ tool_input: { command } }));
	});
}

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", async (event) => {
		// Cheap pre-filter so most bash calls skip the subprocess; the script does the exact match.
		if (event.toolName !== "bash" || !/\bgit\b/.test(String(event.input.command ?? ""))) return undefined;
		const { code, stderr } = await runHook(String(event.input.command ?? ""));
		// Only exit 2 blocks, like Claude hooks; a missing or broken script must not block every bash call.
		return code === 2 ? { block: true, reason: stderr.trim() } : undefined;
	});
}
