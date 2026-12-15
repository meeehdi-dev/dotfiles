// Synced with upstream pi example (1.8.0); local patch: thinking blocks in display items, no collapsed item limit, child session history (--session, session param, interrupted-call recovery, resume hints).
/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Supports three modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *
 * Uses JSON mode to capture structured output from subagents.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	formatReadLineRange,
	getAgentDir,
	getMarkdownTheme,
	type JsonAgentSessionEvent,
	type Theme,
	truncateHead,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;
const PER_TASK_OUTPUT_CAP = 50 * 1024;
const TRUNCATION_NOTICE_RESERVE = 256;

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		contextTokens?: number;
		turns?: number;
	},
	model?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) {
		parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	}
	if (model) parts.push(model);
	return parts.join(" ");
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const lineRange = formatReadLineRange(args.offset, args.limit);
			let text = themeFg("accent", filePath);
			if (lineRange) {
				text += themeFg("warning", lineRange);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

type ChildStatus = "pending" | "running" | "completed" | "failed" | "aborted";

interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "unknown";
	task: string;
	status: ChildStatus;
	exitCode: number | null;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	terminationSignal?: NodeJS.Signals;
	step?: number;
	sessionFile?: string;
}

interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	results: SingleResult[];
	isError: boolean;
	jobKey?: string;
}

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

function isFailedResult(result: SingleResult): boolean {
	return result.status === "failed" || result.status === "aborted";
}

function getFailureEvidence(result: SingleResult): string {
	const evidence: string[] = [];
	const seen = new Set<string>();
	const add = (label: string, value: string | undefined) => {
		const text = value?.trim();
		if (!text || seen.has(text)) return;
		seen.add(text);
		evidence.push(`${label}: ${text}`);
	};

	add("Error", result.errorMessage);
	add("Signal", result.terminationSignal);
	add("stderr", result.stderr);
	add("Assistant output", getFinalOutput(result.messages));
	return evidence.join("\n\n") || "(no output)";
}

function getFailureSummary(result: SingleResult): string {
	return (
		result.errorMessage?.trim() ||
		(result.terminationSignal ? `Terminated by signal ${result.terminationSignal}` : "") ||
		result.stderr.trim() ||
		getFinalOutput(result.messages) ||
		"(no output)"
	);
}

function getResultOutput(result: SingleResult): string {
	return isFailedResult(result) ? getFailureEvidence(result) : getFinalOutput(result.messages) || "(no output)";
}

function truncateParallelOutput(output: string): string {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= PER_TASK_OUTPUT_CAP) return output;

	let truncated = output.slice(0, PER_TASK_OUTPUT_CAP);
	while (Buffer.byteLength(truncated, "utf8") > PER_TASK_OUTPUT_CAP) {
		truncated = truncated.slice(0, -1);
	}
	return `${truncated}\n\n[Output truncated: ${byteLength - Buffer.byteLength(truncated, "utf8")} bytes omitted. Full output preserved in tool details.]`;
}

function truncateModelOutput(output: string): string {
	const initial = truncateHead(output);
	if (!initial.truncated) return output;

	const body = truncateHead(output, {
		maxLines: DEFAULT_MAX_LINES - 2,
		maxBytes: DEFAULT_MAX_BYTES - TRUNCATION_NOTICE_RESERVE,
	});
	const omittedBytes = initial.totalBytes - body.outputBytes;
	const notice = `[Output truncated: ${omittedBytes} bytes omitted. Full output preserved in tool details.]`;
	return body.content ? `${body.content}\n\n${notice}` : notice;
}

type DisplayItem =
	| { type: "text"; text: string }
	| { type: "thinking"; text: string }
	| { type: "toolCall"; name: string; args: Record<string, any> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "thinking") {
					if (part.thinking.trim() && !part.redacted) items.push({ type: "thinking", text: part.thinking.trim() });
				} else if (part.type === "toolCall") items.push({ type: "toolCall", name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}

async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	// Bun-compiled binaries report their embedded entry as argv[1]: "/$bunfs/root/..." on
	// POSIX and "B:/~BUN/root/..." on Windows. fs.existsSync() resolves these inside Bun.
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

interface DispatchDefaults {
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

interface ProcessOutcome {
	code: number | null;
	signal: NodeJS.Signals | null;
	spawnError?: Error;
}

interface ResolvedAgent {
	agent?: AgentConfig;
	available: AgentConfig[];
	cwd: string;
}

function resolveAgent(defaultCwd: string, scope: AgentScope, name: string, cwd?: string): ResolvedAgent {
	const effectiveCwd = path.resolve(defaultCwd, cwd ?? ".");
	const discovery = discoverAgents(effectiveCwd, scope);
	return {
		agent: discovery.agents.find((candidate) => candidate.name === name),
		available: discovery.agents,
		cwd: effectiveCwd,
	};
}

function createUnstartedResult(
	agent: string,
	task: string,
	step: number | undefined,
	status: "aborted" | "failed",
	errorMessage?: string,
): SingleResult {
	return {
		agent,
		agentSource: "unknown",
		task,
		status,
		exitCode: null,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		errorMessage,
		step,
	};
}

function childSessionDir(parentFile: string): string {
	return path.join(path.dirname(parentFile), path.basename(parentFile, ".jsonl"));
}

function childSessionFile(parentFile: string, toolCallId: string, index: number): string {
	return path.join(childSessionDir(parentFile), `${toolCallId.replace(/[^\w.-]/g, "_")}-${index}.jsonl`);
}

// After /fork or /clone the parent file changes, so also look in sibling child dirs.
function findChildSessionFile(parentFile: string, toolCallId: string, index: number): string {
	const current = childSessionFile(parentFile, toolCallId, index);
	if (fs.existsSync(current)) return current;
	const name = path.basename(current);
	try {
		for (const d of fs.readdirSync(path.dirname(parentFile), { withFileTypes: true })) {
			const candidate = path.join(path.dirname(parentFile), d.name, name);
			if (d.isDirectory() && fs.existsSync(candidate)) return candidate;
		}
	} catch {
		/* fall through */
	}
	return current;
}

// Session files currently used by a running child; a second concurrent writer would corrupt it.
const activeSessions = new Set<string>();

function sessionNote(r: SingleResult): string {
	if (!r.sessionFile) return "";
	const note = `\nSession: ${r.sessionFile}`;
	return isFailedResult(r) && fs.existsSync(r.sessionFile)
		? `${note}\nInterrupted: history is saved. Resume with subagent { agent: "${r.agent}", task: "Continue where you left off", session: "${r.sessionFile}" } instead of restarting.`
		: note;
}

function lastSessionOutput(file: string): string {
	const messages: Message[] = [];
	for (const line of fs.readFileSync(file, "utf8").split("\n")) {
		try {
			const entry = JSON.parse(line);
			if (entry.type === "message") messages.push(entry.message);
		} catch {
			/* skip partial line */
		}
	}
	return getFinalOutput(messages);
}

async function runSingleAgent(
	dispatchDefaults: DispatchDefaults,
	resolvedAgent: ResolvedAgent,
	agentName: string,
	task: string,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	sessionFile?: string,
): Promise<SingleResult> {
	if (signal?.aborted) {
		return createUnstartedResult(agentName, task, step, "aborted", "Subagent was aborted before starting");
	}

	const effectiveCwd = resolvedAgent.cwd;
	const agent = resolvedAgent.agent;
	if (!agent) {
		const available = resolvedAgent.available.map((candidate) => `"${candidate.name}"`).join(", ") || "none";
		return createUnstartedResult(
			agentName,
			task,
			step,
			"failed",
			`Unknown agent: "${agentName}". Available agents: ${available}.`,
		);
	}

	const args: string[] = ["--mode", "json", "-p", ...(sessionFile ? ["--session", sessionFile] : ["--no-session"])];
	const inheritsDispatchConfig = !agent.model;
	const model = agent.model ?? dispatchDefaults.model;
	if (model) args.push("--model", model);
	if (inheritsDispatchConfig && dispatchDefaults.thinkingLevel) {
		args.push("--thinking", dispatchDefaults.thinkingLevel);
	}
	if (agent.tools?.length) args.push("--tools", agent.tools.join(","));
	else if (agent.tools) args.push("--no-tools"); // empty allowlist fails closed
	// Child runs with -p (no UI): questionnaire would throw, so exclude it unless explicitly allowed.
	const excluded = new Set(agent.excludeTools ?? []);
	if (!agent.tools?.includes("questionnaire")) excluded.add("questionnaire");
	if (excluded.size > 0) args.push("--exclude-tools", [...excluded].join(","));

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;
	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		status: "running",
		exitCode: null,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model,
		step,
		sessionFile,
	};

	const emitUpdate = () => {
		onUpdate?.({
			content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
			details: makeDetails([currentResult]),
		});
	};

	try {
		if (agent.systemPrompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		if (signal?.aborted) {
			currentResult.status = "aborted";
			currentResult.errorMessage = "Subagent was aborted before starting";
			return currentResult;
		}

		args.push(`Task: ${task}`);
		emitUpdate();
		let wasAborted = false;
		const outcome = await new Promise<ProcessOutcome>((resolve) => {
			const invocation = getPiInvocation(args);
			let settled = false;
			let exited = false;
			let closed = false;
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			let buffer = "";

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: JsonAgentSessionEvent;
				try {
					event = JSON.parse(line) as JsonAgentSessionEvent;
				} catch {
					return;
				}
				if (event.type !== "message_end") return;
				const eventMessage = event.message;
				if (
					eventMessage.role !== "user" &&
					eventMessage.role !== "assistant" &&
					eventMessage.role !== "toolResult"
				) {
					return;
				}
				const message = eventMessage as Message;
				currentResult.messages.push(message);
				if (message.role === "assistant") {
					currentResult.usage.turns++;
					currentResult.usage.input += message.usage.input;
					currentResult.usage.output += message.usage.output;
					currentResult.usage.cacheRead += message.usage.cacheRead;
					currentResult.usage.cacheWrite += message.usage.cacheWrite;
					currentResult.usage.cost += message.usage.cost.total;
					currentResult.usage.contextTokens = message.usage.totalTokens;
					if (!currentResult.model) currentResult.model = message.model;
					currentResult.stopReason = message.stopReason;
					currentResult.errorMessage = message.errorMessage;
				}
				emitUpdate();
			};

			let proc: ReturnType<typeof spawn>;
			const finish = (result: ProcessOutcome) => {
				if (settled) return;
				settled = true;
				closed = true;
				if (killTimer) clearTimeout(killTimer);
				if (signal) signal.removeEventListener("abort", abortProcess);
				resolve(result);
			};
			const abortProcess = () => {
				if (closed || exited || proc.exitCode !== null || proc.signalCode !== null) return;
				if (!proc.kill("SIGTERM")) return;
				wasAborted = true;
				killTimer = setTimeout(() => {
					if (!closed && !exited) proc.kill("SIGKILL");
				}, 5000);
			};

			try {
				proc = spawn(invocation.command, invocation.args, {
					cwd: effectiveCwd,
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
				});
			} catch (error) {
				finish({
					code: null,
					signal: null,
					spawnError: error instanceof Error ? error : new Error(String(error)),
				});
				return;
			}

			proc.stdout?.on("data", (data) => {
				// Split only the new text, so a long line arriving in many chunks is not rescanned per chunk.
				const lines = data.toString().split("\n");
				lines[0] = buffer + lines[0];
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});
			proc.stderr?.on("data", (data) => {
				currentResult.stderr += data.toString();
			});
			proc.on("exit", () => {
				exited = true;
			});
			proc.on("close", (code, terminationSignal) => {
				if (buffer.trim()) processLine(buffer);
				finish({ code, signal: terminationSignal });
			});
			proc.on("error", (error) => {
				finish({ code: null, signal: null, spawnError: error });
			});

			if (signal) {
				if (signal.aborted) abortProcess();
				else signal.addEventListener("abort", abortProcess, { once: true });
			}
		});

		currentResult.exitCode = outcome.code;
		currentResult.terminationSignal = outcome.signal ?? undefined;

		if (wasAborted) {
			currentResult.status = "aborted";
			currentResult.errorMessage ||= "Subagent was aborted";
		} else if (outcome.spawnError) {
			currentResult.status = "failed";
			currentResult.errorMessage = `Failed to spawn subagent: ${outcome.spawnError.message}`;
		} else if (outcome.signal) {
			currentResult.status = "failed";
			currentResult.errorMessage ||= `Subagent terminated by signal ${outcome.signal}`;
		} else if (outcome.code !== 0) {
			currentResult.status = "failed";
			currentResult.errorMessage ||= `Subagent exited with code ${outcome.code}`;
		} else if (currentResult.stopReason === "aborted") {
			currentResult.status = "aborted";
		} else if (currentResult.stopReason === "error") {
			currentResult.status = "failed";
		} else {
			currentResult.status = "completed";
		}
		return currentResult;
	} finally {
		if (tmpPromptPath) {
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		}
		if (tmpPromptDir) {
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
		}
	}
}

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
	session: Type.Optional(
		Type.String({ description: "Child session file (from an earlier result) to continue; single mode only" }),
	),
	background: Type.Optional(
		Type.Boolean({ description: "Run without blocking; single/parallel only. Result arrives later as a message." }),
	),
});

function renderSubagentResult(
	result: { content: { type: string; text?: string }[]; details?: unknown },
	expanded: boolean,
	theme: Theme,
) {
	const details = result.details as SubagentDetails | undefined;
	if (!details || details.results.length === 0) {
		const text = result.content[0];
		return new Text(text?.type === "text" ? (text.text ?? "") : "(no output)", 0, 0);
	}

	const mdTheme = getMarkdownTheme();

	const renderDisplayItems = (items: DisplayItem[]) => {
		let text = "";
		for (const item of items) {
			if (item.type === "text") {
				const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
				text += `${theme.fg("toolOutput", preview)}\n`;
			} else if (item.type === "thinking") {
				const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
				text += `${theme.italic(theme.fg("thinkingText", preview))}\n`;
			} else {
				text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
			}
		}
		return text.trimEnd();
	};

	const resultIcon = (child: SingleResult): string => {
		if (child.status === "pending" || child.status === "running") {
			return theme.fg("warning", "⏳");
		}
		if (isFailedResult(child)) return theme.fg("error", "✗");
		return theme.fg("success", "✓");
	};

	if (details.mode === "single" && details.results.length === 1) {
		const r = details.results[0];
		const isError = isFailedResult(r);
		const isRunning = r.status === "pending" || r.status === "running";
		const icon = resultIcon(r);
		const displayItems = getDisplayItems(r.messages);
		const finalOutput = getFinalOutput(r.messages);

		if (expanded) {
			const container = new Container();
			let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
			if (isRunning) header += ` ${theme.fg("warning", `[${r.status}]`)}`;
			else if (isError) header += ` ${theme.fg("error", `[${r.stopReason ?? r.status}]`)}`;
			container.addChild(new Text(header, 0, 0));
			if (isError && r.errorMessage)
				container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
			if (r.terminationSignal)
				container.addChild(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
			if (r.stderr.trim()) container.addChild(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
			container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
			if (displayItems.length === 0 && !finalOutput) {
				container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
			} else {
				for (const item of displayItems) {
					if (item.type === "thinking")
						container.addChild(new Text(theme.italic(theme.fg("thinkingText", item.text)), 0, 0));
					else if (item.type === "toolCall")
						container.addChild(
							new Text(
								theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
								0,
								0,
							),
						);
				}
				if (finalOutput) {
					container.addChild(new Spacer(1));
					container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
				}
			}
			const usageStr = formatUsageStats(r.usage, r.model);
			if (usageStr) {
				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
			}
			return container;
		}

		let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
		if (isRunning) text += ` ${theme.fg("warning", `[${r.status}]`)}`;
		else if (isError) text += ` ${theme.fg("error", `[${r.stopReason ?? r.status}]`)}`;
		if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
		else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
		else {
			text += `\n${renderDisplayItems(displayItems)}`;
			text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
		}
		const usageStr = formatUsageStats(r.usage, r.model);
		if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
		return new Text(text, 0, 0);
	}

	const aggregateUsage = (results: SingleResult[]): UsageStats => {
		const total: UsageStats = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 0,
			contextTokens: 0,
			turns: 0,
		};
		for (const result of results) {
			total.input += result.usage.input;
			total.output += result.usage.output;
			total.cacheRead += result.usage.cacheRead;
			total.cacheWrite += result.usage.cacheWrite;
			total.cost += result.usage.cost;
			total.turns += result.usage.turns;
		}
		return total;
	};

	if (details.mode === "chain") {
		const successCount = details.results.filter((result) => result.status === "completed").length;
		const hasActive = details.results.some(
			(result) => result.status === "pending" || result.status === "running",
		);
		let icon = theme.fg("error", "✗");
		if (hasActive) icon = theme.fg("warning", "⏳");
		else if (successCount === details.results.length) icon = theme.fg("success", "✓");

		if (expanded) {
			const container = new Container();
			container.addChild(
				new Text(
					icon +
						" " +
						theme.fg("toolTitle", theme.bold("chain ")) +
						theme.fg("accent", `${successCount}/${details.results.length} steps`),
					0,
					0,
				),
			);

			for (const r of details.results) {
				const rIcon = resultIcon(r);
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = getFinalOutput(r.messages);

				container.addChild(new Spacer(1));
				container.addChild(
					new Text(
						`${theme.fg("muted", `─── Step ${r.step}: `) + theme.fg("accent", r.agent)} ${rIcon}`,
						0,
						0,
					),
				);
				container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));
				if (isFailedResult(r) && r.errorMessage)
					container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
				if (r.terminationSignal)
					container.addChild(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
				if (r.stderr.trim())
					container.addChild(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));

				// Show tool calls
				for (const item of displayItems) {
					if (item.type === "thinking") {
						container.addChild(new Text(theme.italic(theme.fg("thinkingText", item.text)), 0, 0));
					} else if (item.type === "toolCall") {
						container.addChild(
							new Text(
								theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
								0,
								0,
							),
						);
					}
				}

				// Show final output as markdown
				if (finalOutput) {
					container.addChild(new Spacer(1));
					container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
				}

				const stepUsage = formatUsageStats(r.usage, r.model);
				if (stepUsage) container.addChild(new Text(theme.fg("dim", stepUsage), 0, 0));
			}

			const usageStr = formatUsageStats(aggregateUsage(details.results));
			if (usageStr) {
				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
			}
			return container;
		}

		// Collapsed view
		let text =
			icon +
			" " +
			theme.fg("toolTitle", theme.bold("chain ")) +
			theme.fg("accent", `${successCount}/${details.results.length} steps`);
		for (const r of details.results) {
			const rIcon = resultIcon(r);
			const displayItems = getDisplayItems(r.messages);
			text += `\n\n${theme.fg("muted", `─── Step ${r.step}: `)}${theme.fg("accent", r.agent)} ${rIcon}`;
			if (displayItems.length === 0) {
				const failed = isFailedResult(r);
				const summary = failed ? getFailureSummary(r) : "(no output)";
				text += `\n${theme.fg(failed ? "error" : "muted", summary)}`;
			} else {
				text += `\n${renderDisplayItems(displayItems)}`;
			}
		}
		const usageStr = formatUsageStats(aggregateUsage(details.results));
		if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
		text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
		return new Text(text, 0, 0);
	}

	if (details.mode === "parallel") {
		const running = details.results.filter((result) => result.status === "running").length;
		const pending = details.results.filter((result) => result.status === "pending").length;
		const successCount = details.results.filter((result) => result.status === "completed").length;
		const failCount = details.results.filter(isFailedResult).length;
		const isRunning = running > 0 || pending > 0;
		let icon = theme.fg("success", "✓");
		if (isRunning) icon = theme.fg("warning", "⏳");
		else if (failCount > 0) icon = theme.fg("warning", "◐");
		const status = isRunning
			? `${successCount + failCount}/${details.results.length} done, ${running} running, ${pending} pending`
			: `${successCount}/${details.results.length} tasks`;

		if (expanded && !isRunning) {
			const container = new Container();
			container.addChild(
				new Text(
					`${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
					0,
					0,
				),
			);

			for (const r of details.results) {
				const rIcon = resultIcon(r);
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = getFinalOutput(r.messages);

				container.addChild(new Spacer(1));
				container.addChild(
					new Text(`${theme.fg("muted", "─── ") + theme.fg("accent", r.agent)} ${rIcon}`, 0, 0),
				);
				container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));
				if (isFailedResult(r) && r.errorMessage)
					container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
				if (r.terminationSignal)
					container.addChild(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
				if (r.stderr.trim())
					container.addChild(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));

				// Show tool calls
				for (const item of displayItems) {
					if (item.type === "thinking") {
						container.addChild(new Text(theme.italic(theme.fg("thinkingText", item.text)), 0, 0));
					} else if (item.type === "toolCall") {
						container.addChild(
							new Text(
								theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
								0,
								0,
							),
						);
					}
				}

				// Show final output as markdown
				if (finalOutput) {
					container.addChild(new Spacer(1));
					container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
				}

				const taskUsage = formatUsageStats(r.usage, r.model);
				if (taskUsage) container.addChild(new Text(theme.fg("dim", taskUsage), 0, 0));
			}

			const usageStr = formatUsageStats(aggregateUsage(details.results));
			if (usageStr) {
				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
			}
			return container;
		}

		// Collapsed view (or still running)
		let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
		for (const r of details.results) {
			const rIcon = resultIcon(r);
			const displayItems = getDisplayItems(r.messages);
			text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", r.agent)} ${rIcon}`;
			if (displayItems.length === 0) {
				const failed = isFailedResult(r);
				let summary = "(no output)";
				if (r.status === "pending") summary = "(pending...)";
				else if (r.status === "running") summary = "(running...)";
				else if (failed) summary = getFailureSummary(r);
				text += `\n${theme.fg(failed ? "error" : "muted", summary)}`;
			} else {
				text += `\n${renderDisplayItems(displayItems)}`;
			}
		}
		if (!isRunning) {
			const usageStr = formatUsageStats(aggregateUsage(details.results));
			if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
		}
		if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
		return new Text(text, 0, 0);
	}

	const text = result.content[0];
	return new Text(text?.type === "text" ? (text.text ?? "") : "(no output)", 0, 0);
}

export default function (pi: ExtensionAPI) {
	const jobs = new Map<string, AbortController>();
	let closed = false;
	let jobSeq = 0;
	const jobLines = new Map<string, string>();
	let widgetCtx: { ui: { setWidget(k: string, l: string[] | undefined): void } } | undefined;
	const renderWidget = () => {
		try {
			widgetCtx?.ui.setWidget("subagent", jobLines.size ? [...jobLines.values()] : undefined);
		} catch {
			/* stale ctx after shutdown */
		}
	};
	const summarize = (key: string, results: SingleResult[]): string => {
		if (results.length !== 1) {
			const done = results.filter((r) => r.status !== "pending" && r.status !== "running").length;
			return `${key} parallel ${done}/${results.length} done`;
		}
		const r = results[0];
		const last = getDisplayItems(r.messages).at(-1);
		const tail = last?.type === "toolCall" ? ` → ${formatToolCall(last.name, last.args, (_c, t) => t)}` : "";
		return `${key} ${r.agent} ⏳ ${r.usage.turns} turns${tail}`.slice(0, 100);
	};
	pi.registerMessageRenderer<SubagentDetails>("subagent-result", (m, { expanded, outputPad }, theme) => {
		const text =
			typeof m.content === "string"
				? m.content
				: m.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
		const hasResults = (m.details?.results.length ?? 0) > 0;
		const body = renderSubagentResult({ content: [{ type: "text", text }], details: m.details }, expanded, theme);
		const box = new Box(outputPad, 0);
		if (!hasResults) {
			box.addChild(body);
			return box;
		}
		box.addChild(new Text(theme.fg("muted", text.split("\n")[0]), 0, 0));
		box.addChild(body);
		return box;
	});
	pi.on("session_shutdown", () => {
		closed = true;
		for (const c of jobs.values()) c.abort();
		jobs.clear();
		jobLines.clear();
		renderWidget();
	});

	// Tool execute results cannot set runtime error state directly, so patch it through the result hook.
	pi.on("tool_result", (event) => {
		if (event.toolName !== "subagent") return;
		const details = event.details as SubagentDetails | undefined;
		if (details?.isError) return { isError: true };
	});

	// After a parent restart, orphaned subagent calls get a real result (not persisted) pointing at the child sessions.
	pi.on("context", (event, ctx) => {
		const parentFile = ctx.sessionManager.getSessionFile();
		if (!parentFile) return;
		const answered = new Set<string>();
		for (const m of event.messages) if (m.role === "toolResult") answered.add(m.toolCallId);
		const out: typeof event.messages = [];
		let changed = false;
		const pending: any[] = [];
		const flush = () => {
			out.push(...pending.splice(0));
		};
		for (const m of event.messages) {
			if (m.role !== "toolResult") flush();
			out.push(m);
			// transformMessages drops these, so a result for their calls would be an orphan
			if (m.role !== "assistant" || m.stopReason === "aborted" || m.stopReason === "error") continue;
			for (const part of m.content) {
				if (part.type !== "toolCall" || part.name !== "subagent" || answered.has(part.id) || !part.id.trim()) continue;
				{
					const a = part.arguments as any;
					const count = a.chain?.length || a.tasks?.length || 1;
					const files: string[] = a.session
						? [a.session]
						: Array.from({ length: count }, (_, i) => findChildSessionFile(parentFile, part.id, i));
					const sections = files.map((file, i) => {
						const name = a.chain?.[i]?.agent ?? a.tasks?.[i]?.agent ?? a.agent ?? "agent";
						let last = "";
						try {
							last = lastSessionOutput(file);
						} catch {
							/* no session recorded */
						}
						return `### [${name}] ${file}\n\n${last ? truncateModelOutput(last) : "no session recorded"}`;
					});
					const text = `Subagent has no recorded result (likely interrupted when the parent session ended). Resume each child that has a recorded session with subagent { agent, task: "Continue where you left off", session: <path> } instead of restarting; for chains, then run the remaining steps.\n\n${sections.join("\n\n")}`;
					pending.push({
						role: "toolResult",
						toolCallId: part.id,
						toolName: "subagent",
						content: [{ type: "text", text }],
						isError: true,
						timestamp: Date.now(),
					});
					changed = true;
				}
			}
		}
		flush();
		return changed ? { messages: out } : undefined;
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to specialized subagents with isolated context.",
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			`Default agent scope is "user" (from ${path.join(getAgentDir(), "agents")}).`,
			"To continue an earlier single child, pass its `session` path (from a `Session:` line).",
			`To enable project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
		].join(" "),
		promptSnippet: "Delegate tasks to specialized subagents (single, parallel, chain); resume a child via session path",
		promptGuidelines: [
			"Use `background: true` (single/parallel) for long, independent work when you can continue meanwhile; the call returns at once and the result arrives later as a `subagent-result` message. Do not poll or sleep for it. Do not start work that depends on the result before it arrives.",
			"If a subagent call failed, was aborted, or returned no result, resume its child with subagent `session: <path>` (single mode, same agent) instead of re-running the task from scratch.",
			"If a subagent `Session:` path is no longer in context, child sessions are stored as `<parent session file without .jsonl>/<toolCallId>-<index>.jsonl`; list them with `ls -t \"${PI_SESSION_FILE%.jsonl}\"`.",
		],
		parameters: SubagentParams,

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const agentScope: AgentScope = params.agentScope ?? "user";
			const dispatchDefaults: DispatchDefaults = {
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
			};
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const agents = discovery.agents;
			const confirmProjectAgents = params.confirmProjectAgents ?? true;

			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

			const makeDetails =
				(mode: "single" | "parallel" | "chain", forceError = false) =>
				(results: SingleResult[]): SubagentDetails => ({
					mode,
					results,
					isError: forceError || results.some(isFailedResult),
				});

			const parentFile = ctx.sessionManager.getSessionFile();
			const sessionFor = (index: number) =>
				parentFile && toolCallId.trim() ? childSessionFile(parentFile, toolCallId, index) : undefined;
			const runChild: typeof runSingleAgent = async (dd, ra, agentName, task, step, ...rest) => {
				const file = rest[rest.length - 1] as string | undefined;
				if (!file) return runSingleAgent(dd, ra, agentName, task, step, ...rest);
				if (activeSessions.has(file)) {
					return createUnstartedResult(agentName, task, step, "failed", `Session already in use: ${file}`);
				}
				activeSessions.add(file);
				try {
					fs.mkdirSync(path.dirname(file), { recursive: true });
					return await runSingleAgent(dd, ra, agentName, task, step, ...rest);
				} finally {
					activeSessions.delete(file);
				}
			};
			const invalidSession = (text: string) => ({
				content: [{ type: "text" as const, text }],
				details: makeDetails("single", true)([]),
			});
			let singleSession = sessionFor(0);
			if (params.session) {
				if (!hasSingle) return invalidSession("`session` is only valid in single mode (agent + task).");
				let resolved: string | undefined;
				try {
					if (parentFile) {
						const real = fs.realpathSync(path.resolve(ctx.cwd, params.session));
						const root = fs.realpathSync(path.dirname(parentFile));
						// exactly one level: <parent dir>/<child dir>/<file>.jsonl
						if (real.endsWith(".jsonl") && path.dirname(path.dirname(real)) === root) resolved = real;
					}
				} catch {
					/* missing file */
				}
				if (!resolved) {
					return invalidSession(
						`Invalid session: must be an existing .jsonl file in a child session dir next to ${parentFile ?? "(no parent session)"}`,
					);
				}
				singleSession = resolved;
			}

			if (modeCount !== 1) {
				const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return {
					content: [
						{
							type: "text",
							text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
						},
					],
					details: makeDetails("single", true)([]),
				};
			}

			const resolvedChain = (params.chain ?? []).map((step) =>
				resolveAgent(ctx.cwd, agentScope, step.agent, step.cwd),
			);
			const resolvedTasks = (params.tasks ?? []).map((task) =>
				resolveAgent(ctx.cwd, agentScope, task.agent, task.cwd),
			);
			const resolvedSingle = params.agent ? resolveAgent(ctx.cwd, agentScope, params.agent, params.cwd) : undefined;

			if (params.background && hasChain)
				return { ...invalidSession("`background` is not supported for chain"), details: makeDetails("chain", true)([]) };

			if ((agentScope === "project" || agentScope === "both") && confirmProjectAgents && ctx.hasUI) {
				let selectedAgents: ResolvedAgent[] = [];
				if (hasChain) selectedAgents = resolvedChain;
				else if (hasTasks) selectedAgents = resolvedTasks;
				else if (resolvedSingle) selectedAgents = [resolvedSingle];
				const projectAgentsByPath = new Map<string, AgentConfig>();
				for (const resolved of selectedAgents) {
					if (resolved.agent?.source === "project") {
						projectAgentsByPath.set(resolved.agent.filePath, resolved.agent);
					}
				}

				const trustedProjectAgentsDir =
					ctx.isProjectTrusted() && discovery.projectAgentsDir
						? fs.realpathSync(discovery.projectAgentsDir)
						: undefined;
				const projectAgentsRequested = Array.from(projectAgentsByPath.values()).filter(
					(agent) =>
						!trustedProjectAgentsDir || fs.realpathSync(path.dirname(agent.filePath)) !== trustedProjectAgentsDir,
				);
				if (projectAgentsRequested.length > 0) {
					const sources = projectAgentsRequested.map((agent) => `- ${agent.name}: ${agent.filePath}`).join("\n");
					const ok = await ctx.ui.confirm(
						"Run project-local agents?",
						`Sources:\n${sources}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
					);
					if (!ok) {
						return {
							content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
							details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						};
					}
				}
			}

			type Out = { content: { type: "text"; text: string }[]; details: SubagentDetails };
			const dispatch = async (
				run: (sig: AbortSignal | undefined, upd: OnUpdateCallback | undefined) => Promise<Out>,
				files: (string | undefined)[],
			): Promise<Out> => {
				if (!params.background) return run(signal, onUpdate);
				if (!ctx.hasUI) {
					const r = await run(signal, onUpdate);
					r.content[0].text += "\nNote: background ignored (no UI); ran synchronously.";
					return r;
				}
				const ac = new AbortController();
				const key = toolCallId.trim() ? toolCallId : `bg-${Date.now()}-${++jobSeq}`;
				jobs.set(key, ac);
				const updateStatus = () => {
					try {
						ctx.ui.setStatus("subagent", jobs.size ? `${jobs.size} subagent job(s)` : undefined);
					} catch {
						/* stale ctx after shutdown */
					}
				};
				updateStatus();
				widgetCtx = ctx;
				let lastUpd = 0;
				const bgUpdate: OnUpdateCallback = (p) => {
					const now = Date.now();
					if (closed || !jobs.has(key) || now - lastUpd < 1000 || !p.details) return;
					lastUpd = now;
					jobLines.set(key, summarize(key, p.details.results));
					renderWidget();
				};
				run(ac.signal, bgUpdate)
					.catch((e): Out => ({
						content: [{ type: "text", text: `Subagent job failed: ${e}` }],
						details: makeDetails(hasTasks ? "parallel" : "single", true)([]),
					}))
					.then((r) => {
						if (closed) return;
						jobs.delete(key);
						updateStatus();
						jobLines.delete(key);
						renderWidget();
						try {
							pi.sendMessage(
								{
									customType: "subagent-result",
									display: true,
									details: { ...r.details, jobKey: key },
									content: `Background subagent job ${key} finished${r.details.isError ? " with errors" : ""}:\n\n${r.content.map((c) => c.text).join("\n")}`,
								},
								{ deliverAs: "followUp", triggerTurn: true },
							);
						} catch {
							/* session gone */
						}
					});
				const sessions = files.filter(Boolean).map((f) => `\nSession: ${f}`).join("");
				return {
					content: [
						{
							type: "text",
							text: `Started background job ${key} (${files.length} task(s)). The result arrives later as a "subagent-result" message; do not wait or poll.${sessions}`,
						},
					],
					details: makeDetails(hasTasks ? "parallel" : "single")([]),
				};
			};

			if (params.chain && params.chain.length > 0) {
				const results: SingleResult[] = [];
				let previousOutput = "";

				for (let i = 0; i < params.chain.length; i++) {
					const step = params.chain[i];
					const taskWithContext = step.task.replace(/\{previous\}/g, previousOutput);

					// Create update callback that includes all previous results
					const chainUpdate: OnUpdateCallback | undefined = onUpdate
						? (partial) => {
								// Combine completed results with current streaming result
								const currentResult = partial.details?.results[0];
								if (currentResult) {
									const allResults = [...results, currentResult];
									onUpdate({
										content: partial.content,
										details: makeDetails("chain")(allResults),
									});
								}
							}
						: undefined;

					const result = await runChild(
						dispatchDefaults,
						resolvedChain[i],
						step.agent,
						taskWithContext,
						i + 1,
						signal,
						chainUpdate,
						makeDetails("chain"),
						sessionFor(i),
					);
					results.push(result);

					const isError = isFailedResult(result);
					if (isError) {
						const errorMsg = getResultOutput(result);
						return {
							content: [
								{
									type: "text",
									text:
										truncateModelOutput(`Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}; after resuming it, run the remaining chain steps`) +
										results.map(sessionNote).join(""),
								},
							],
							details: makeDetails("chain")(results),
						};
					}
					previousOutput = getFinalOutput(result.messages);
				}
				return {
					content: [
						{
							type: "text",
							text:
								truncateModelOutput(getFinalOutput(results[results.length - 1].messages) || "(no output)") +
								results.map(sessionNote).join(""),
						},
					],
					details: makeDetails("chain")(results),
				};
			}

			if (params.tasks && params.tasks.length > 0) {
				if (params.tasks.length > MAX_PARALLEL_TASKS)
					return {
						content: [
							{
								type: "text",
								text: `Too many parallel tasks (${params.tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
							},
						],
						details: makeDetails("parallel", true)([]),
					};

				const tasks = params.tasks;
				const runParallel = async (sig: AbortSignal | undefined, upd: OnUpdateCallback | undefined): Promise<Out> => {
					// Track all results for streaming updates
					const allResults: SingleResult[] = new Array(tasks.length);

					// Initialize placeholder results
					for (let i = 0; i < tasks.length; i++) {
						allResults[i] = {
							agent: tasks[i].agent,
							agentSource: "unknown",
							task: tasks[i].task,
							status: "pending",
							exitCode: null,
							messages: [],
							stderr: "",
							usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
						};
					}

					const emitParallelUpdate = () => {
						if (upd) {
							const running = allResults.filter((result) => result.status === "running").length;
							const pending = allResults.filter((result) => result.status === "pending").length;
							const done = allResults.length - running - pending;
							upd({
								content: [
									{
										type: "text",
										text: `Parallel: ${done}/${allResults.length} done, ${running} running, ${pending} pending...`,
									},
								],
								details: makeDetails("parallel")([...allResults]),
							});
						}
					};

					const results = await mapWithConcurrencyLimit(tasks, MAX_CONCURRENCY, async (t, index) => {
						const result = await runChild(
							dispatchDefaults,
							resolvedTasks[index],
							t.agent,
							t.task,
							undefined,
							sig,
							// Per-task update callback
							(partial) => {
								if (partial.details?.results[0]) {
									allResults[index] = partial.details.results[0];
									emitParallelUpdate();
								}
							},
							makeDetails("parallel"),
							sessionFor(index),
						);
						allResults[index] = result;
						emitParallelUpdate();
						return result;
					});

					const successCount = results.filter((r) => !isFailedResult(r)).length;
					const summaries = results.map((r) => {
						const output = truncateParallelOutput(getResultOutput(r));
						const status =
							isFailedResult(r) && r.stopReason && r.stopReason !== "end"
								? `${r.status} (${r.stopReason})`
								: r.status;
						return `### [${r.agent}] ${status}${sessionNote(r)}\n\n${output}`;
					});
					return {
						content: [
							{
								type: "text",
								text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
							},
						],
						details: makeDetails("parallel")(results),
					};
				};
				return dispatch(runParallel, tasks.map((_, i) => sessionFor(i)));
			}

			if (params.agent && params.task && resolvedSingle) {
				const agentName = params.agent;
				const taskText = params.task;
				const runSingle = async (sig: AbortSignal | undefined, upd: OnUpdateCallback | undefined): Promise<Out> => {
					const result = await runChild(
						dispatchDefaults,
						resolvedSingle,
						agentName,
						taskText,
						undefined,
						sig,
						upd,
						makeDetails("single"),
						singleSession,
					);
					const isError = isFailedResult(result);
					if (isError) {
						const errorMsg = getResultOutput(result);
						return {
							content: [
								{
									type: "text",
									text: truncateModelOutput(`Agent ${result.stopReason || result.status}: ${errorMsg}`) + sessionNote(result),
								},
							],
							details: makeDetails("single")([result]),
						};
					}
					return {
						content: [
							{
								type: "text",
								text: truncateModelOutput(getFinalOutput(result.messages) || "(no output)") + sessionNote(result),
							},
						],
						details: makeDetails("single")([result]),
					};
				};
				return dispatch(runSingle, [singleSession]);
			}

			const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
			return {
				content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
				details: makeDetails("single", true)([]),
			};
		},

		renderCall(args, theme, _context) {
			const scope: AgentScope = args.agentScope ?? "user";
			if (args.chain && args.chain.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `chain (${args.chain.length} steps)`) +
					theme.fg("muted", ` [${scope}]`);
				for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
					const step = args.chain[i];
					// Clean up {previous} placeholder for display
					const cleanTask = step.task.replace(/\{previous\}/g, "").trim();
					const preview = cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
					text +=
						"\n  " +
						theme.fg("muted", `${i + 1}.`) +
						" " +
						theme.fg("accent", step.agent) +
						theme.fg("dim", ` ${preview}`);
				}
				if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			if (args.tasks && args.tasks.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const t of args.tasks.slice(0, 3)) {
					const preview = t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
					text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			const agentName = args.agent || "...";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text =
				theme.fg("toolTitle", theme.bold("subagent ")) +
				theme.fg("accent", agentName) +
				theme.fg("muted", ` [${scope}]`);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			return renderSubagentResult(result, expanded, theme);
		},
	});
}
