#!/usr/bin/env node
// Hub helper: list, dispatch to, and collect from herdr agents. `run` never waits.
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { copyFile, mkdir, readFile, access, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const exec = promisify(execFile);
const DEFAULT_INCLUDES = ["**/.env", "**/.env.*"];

// Each value must match the profile launcher in .config/fish/config.fish.
export const CLAUDE_ACCOUNTS = {
  "claude-personal": 'env CLAUDE_CONFIG_DIR="$HOME/.claude" claude $argv',
  "claude-vo2": 'env CLAUDE_CONFIG_DIR="$HOME/.claude-vo2" claude $argv',
  "claude-lvmh": 'env CLAUDE_CONFIG_DIR="$HOME/.claude-lvmh" PATH="$HOME/.claude/maison:$PATH" maison $argv',
};

// Pre-accepts Claude Code's trust dialog for the worktree (nested repos no longer inherit a parent's trust).
// shortcut: Claude rewrites this file on exit, so a session closing during this read-modify-write may drop it; then the dialog just shows once.
export async function trustClaudeProject(configDir, path) {
  const file = join(configDir, ".claude.json");
  const config = JSON.parse(await readFile(file, "utf8"));
  config.projects ??= {};
  config.projects[path] = { ...config.projects[path], hasTrustDialogAccepted: true };
  const tmp = `${file}.spawn-${process.pid}`;
  await writeFile(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
  await rename(tmp, file);
}

export function agentName(branch) {
  const slug = (branch.split("/").pop() ?? branch).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return (/^[a-z]/.test(slug) ? slug : `w-${slug}`).slice(0, 32).replace(/-+$/, "");
}

// Copies gitignored, untracked files (env files by default, or .worktreeinclude globs) from the main checkout.
export async function copyIncludes(repoRoot, worktree, signal) {
  const include = await readFile(join(repoRoot, ".worktreeinclude"), "utf8").catch(() => "");
  const patterns = include.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const { stdout } = await exec("git", ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--",
    ...(patterns.length ? patterns : DEFAULT_INCLUDES).map((p) => `:(glob)${p}`)], { cwd: repoRoot, signal, maxBuffer: 64 << 20 });
  const files = stdout.split("\0").filter((f) => f && !f.endsWith("/") && !f.split("/").includes("node_modules"));
  for (const file of files) {
    await mkdir(dirname(join(worktree, file)), { recursive: true });
    await copyFile(join(repoRoot, file), join(worktree, file));
  }
  return files;
}

// Returns raw stdout; JSON-looking output is parsed by `herdr`.
async function herdrText(args, signal) {
  try {
    const { stdout } = await exec(process.env.HERDR_BIN_PATH ?? "herdr", args, { signal, maxBuffer: 16 << 20 });
    return stdout;
  } catch (error) {
    throw new Error(`herdr ${args.slice(0, 2).join(" ")} failed: ${error.stderr?.trim() || error.message}`);
  }
}

// `pane run` may print plain text; only parse JSON-looking output (bad JSON still throws).
export async function herdr(args, signal) {
  const stdout = await herdrText(args, signal);
  return /^\s*[{[]/.test(stdout) ? JSON.parse(stdout) : {};
}

// herdr's `workspace list` often omits `worktree` for primary workspaces; derive it from a pane's cwd.
export async function workspaceList(signal) {
  const workspaces = (await herdr(["workspace", "list"], signal)).result.workspaces;
  if (workspaces.every((w) => w.worktree)) return workspaces;
  const panes = (await herdr(["pane", "list"], signal)).result?.panes ?? [];
  for (const w of workspaces.filter((w) => !w.worktree)) {
    const mine = panes.filter((p) => p.workspace_id === w.workspace_id);
    const cwd = (mine.find((p) => p.tab_id === w.active_tab_id) ?? mine[0])?.cwd;
    if (!cwd) continue;
    // shortcut: pane cwd may have drifted; herdr's block wins when present
    const out = await exec("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"], { signal }).then((r) => r.stdout.trim().split("\n"), () => undefined);
    const [gitDir, commonDir, toplevel] = out ?? [];
    const repo_root = commonDir ? dirname(commonDir) : cwd;
    w.worktree = { repo_root, repo_name: basename(repo_root), is_linked_worktree: !!commonDir && gitDir !== commonDir, checkout_path: toplevel ?? cwd };
  }
  return workspaces;
}

// Default account for a repo from ~/.local/bin/agent-profile (the single folder→account mapping); empty means ask.
export async function profileFor(repoRoot, signal) {
  if (!repoRoot) return undefined;
  const { stdout } = await exec(join(homedir(), ".local", "bin", "agent-profile"), [repoRoot], { signal }).catch(() => ({ stdout: "" }));
  const profile = stdout.trim();
  return ["pi", "claude-vo2", "claude-lvmh"].includes(profile) ? profile : undefined;
}

// Resolves a workspace ID, label or repo name to a primary (non-linked) workspace ID.
// With linked, a linked worktree workspace is also matched by ID or label (primary matches win).
export function resolveWorkspace(workspaces, query, { linked = false } = {}) {
  const primary = workspaces.filter((w) => !w.worktree?.is_linked_worktree);
  const q = query.toLowerCase();
  const byId = primary.find((w) => w.workspace_id === query);
  if (byId) return byId.workspace_id;
  const matches = primary.filter((w) => w.label.toLowerCase() === q || w.worktree?.repo_name.toLowerCase() === q);
  if (matches.length === 1) return matches[0].workspace_id;
  const list = (ws) => ws.map((w) => `${w.label} (${w.workspace_id})`).join(", ");
  if (matches.length) throw new Error(`"${query}" is ambiguous: ${list(matches)}`);
  const wts = workspaces.filter((w) => w.worktree?.is_linked_worktree && (w.workspace_id === query || w.label.toLowerCase() === q));
  if (linked && wts.length === 1) return wts[0].workspace_id;
  if (linked && wts.length) throw new Error(`"${query}" is ambiguous: ${list(wts)}`);
  if (wts.length) throw new Error(`"${query}" is a worktree workspace; --worktree needs a primary workspace`);
  throw new Error(`No ${linked ? "" : "primary "}workspace "${query}". Available: ${list(linked ? workspaces : primary)}`);
}

// Starts `agent` in an existing shell pane. piArgs are extra pi flags (slice C passes --fork).
export async function startAgent(pane, agent, name, title, piArgs = [], signal) {
  if (agent === "pi") {
    await herdr(["agent", "start", name, "--kind", "pi", "--pane", pane, "--timeout", "60000", "--", ...piArgs, "--name", title], signal);
    return [];
  }
  const notes = [];
  const configDir = CLAUDE_ACCOUNTS[agent].match(/CLAUDE_CONFIG_DIR="\$HOME\/([^"]+)"/)[1];
  const cwd = (await herdr(["pane", "get", pane], signal)).result?.pane?.cwd;
  if (cwd) await trustClaudeProject(join(homedir(), configDir), cwd).catch((e) => notes.push(`Trust pre-accept failed: ${e.message}`));
  // herdr types `claude` into the fish shell, where `claude` is an fzf picker function; shadow it with the chosen account (leading space keeps it out of history).
  await herdr(["pane", "run", pane, ` function claude; ${CLAUDE_ACCOUNTS[agent]}; end`], signal);
  await herdr(["agent", "start", name, "--kind", "claude", "--pane", pane, "--timeout", "60000", "--", "--name", title], signal);
  return notes;
}

// Copies env files and installs deps in a fresh worktree; failures become notes, never throw.
export async function setupWorktree(path, repoRoot, signal, progress = () => {}) {
  const notes = [];
  let installFailed = false;
  progress("Copying env files…");
  try {
    notes.push(`Copied: ${(await copyIncludes(repoRoot, path, signal)).join(", ") || "nothing"}`);
  } catch (error) {
    notes.push(`Env copy failed: ${error.message}`);
  }
  if (await access(join(path, "pnpm-lock.yaml")).then(() => true, () => false)) {
    progress("pnpm install…");
    try {
      await exec("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], { cwd: path, signal, timeout: 600_000, maxBuffer: 64 << 20 });
      notes.push("pnpm install: ok");
    } catch (error) {
      installFailed = true;
      notes.push(`pnpm install failed (agent told): ${(error.stderr || error.message).trim().split("\n").slice(-5).join(" | ")}`);
    }
  }
  return { notes, installFailed };
}

const expand = (p) => resolve(p.replace(/^~(?=$|\/)/, homedir()));
const under = (path, prefix) => path === prefix || path.startsWith(prefix + "/");

async function snapshot() {
  const [agents, tabs, workspaces] = await Promise.all([herdr(["agent", "list"]), herdr(["tab", "list"]), herdr(["workspace", "list"])]);
  return { agents: agents.result.agents, tabs: tabs.result.tabs, workspaces: workspaces.result.workspaces };
}

// Splits on commas/whitespace and expands a leading ~.
const paths = (list) => list.flatMap((v) => v.split(/[\s,]+/)).filter(Boolean).map(expand);

// One tab-separated line per in-scope agent: pane, status, workspace, tab id, tab label, cwd.
export async function agentsCmd({ scope = [], exclude = [] }) {
  const inc = paths(scope), exc = paths(exclude);
  if (!inc.length) throw new Error("agents needs --scope <path>…");
  const { agents, tabs, workspaces } = await snapshot();
  return agents
    .filter((a) => a.pane_id !== process.env.HERDR_PANE_ID)
    .map((a) => {
      const ws = workspaces.find((w) => w.workspace_id === a.workspace_id);
      return { a, ws, root: ws?.worktree?.repo_root ?? a.cwd, tab: tabs.find((t) => t.tab_id === a.tab_id) };
    })
    .filter(({ root }) => inc.some((p) => under(root, p)) && !exc.some((p) => under(root, p)))
    .map(({ a, ws, tab }) => [a.pane_id, a.agent_status, ws?.label ?? a.workspace_id, a.tab_id, tab?.label ?? "", a.cwd].join("\t"))
    .join("\n");
}

async function agentStatus(pane) {
  const agent = (await herdr(["agent", "list"])).result.agents.find((a) => a.pane_id === pane);
  if (!agent) throw new Error(`No agent in pane ${pane}`);
  return agent;
}

// herdr agent names must be unique among live agents; the pane id makes them so.
const uniqueName = (label, pane) => {
  const sfx = pane.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return `${agentName(label).slice(0, 31 - sfx.length).replace(/-+$/, "")}-${sfx}`;
};

// Starts (or reuses) an agent on a topic and sends the kickoff; returns immediately with where to find it.
// agent overrides the account, piArgs go to pi (e.g. --fork), focus focuses the workspace, progress gets status lines.
export async function runCmd({ repo, worktree, base, reuse, label, kickoff, agent: override, piArgs = [], focus = false, progress = () => {} }, signal) {
  if (!label) throw new Error("run needs --label");
  if (!kickoff) throw new Error("run needs a kickoff after `--`");
  if (reuse && (repo || worktree)) throw new Error("run: --reuse cannot be combined with --repo/--worktree");
  if (base && !worktree) throw new Error("run: --base needs --worktree");
  let prompt = kickoff;
  const notes = [];
  let pane, tab, workspaceId, workspaceLabel, path, repoName;
  if (reuse) {
    const agent = await agentStatus(reuse);
    if (!["idle", "done"].includes(agent.agent_status)) throw new Error(`Agent ${reuse} is ${agent.agent_status}; only idle agents can be reused`);
    pane = reuse; tab = agent.tab_id; workspaceId = agent.workspace_id; path = agent.cwd;
    workspaceLabel = (await herdr(["workspace", "list"], signal)).result.workspaces.find((w) => w.workspace_id === workspaceId)?.label;
  } else {
    if (!repo) throw new Error("run needs --repo or --reuse");
    const workspaces = await workspaceList(signal);
    const source = resolveWorkspace(workspaces, repo, { linked: !worktree });
    const sourceWs = workspaces.find((w) => w.workspace_id === source);
    const repoRoot = sourceWs.worktree?.repo_root;
    const agent = override ?? await profileFor(repoRoot, signal);
    if (!agent) throw new Error(`No known account for "${repo}"; ask the user which agent to use.`);
    let started;
    if (worktree) {
      if (base) {
        progress(`git fetch origin…`);
        await exec("git", ["-C", repoRoot, "fetch", "origin"], { signal }).catch((e) => notes.push(`git fetch origin failed (base may be stale): ${(e.stderr || e.message).trim()}`));
      }
      progress(`Creating worktree ${worktree}…`);
      const created = (await herdr(["worktree", "create", "--workspace", source, "--branch", worktree, ...(base ? ["--base", base] : []), "--label", label, "--no-focus"], signal)).result;
      const wt = created.workspace.worktree;
      path = wt.checkout_path; repoName = wt.repo_name;
      workspaceId = created.workspace.workspace_id; workspaceLabel = created.workspace.label;
      pane = created.root_pane.pane_id; tab = created.root_pane.tab_id ?? created.tab?.tab_id;
      const setup = await setupWorktree(wt.checkout_path, wt.repo_root, signal, progress);
      if (setup.installFailed) prompt += "\n\nNote: `pnpm install --frozen-lockfile --prefer-offline` failed during worktree setup; fix dependencies first.";
      notes.push(...setup.notes);
      started = `worktree ${path}`;
    } else {
      const cwd = sourceWs.worktree?.checkout_path ?? repoRoot;
      const created = (await herdr(["tab", "create", "--workspace", source, "--cwd", cwd, "--label", label, "--no-focus"], signal)).result;
      pane = created.root_pane.pane_id; tab = created.tab.tab_id;
      workspaceId = source; workspaceLabel = sourceWs.label; path = cwd; repoName = sourceWs.worktree?.repo_name;
      started = `tab ${tab}`;
    }
    progress(`Starting ${agent}…`);
    try {
      notes.push(...await startAgent(pane, agent, uniqueName(label, pane), label, piArgs, signal));
    } catch (error) {
      throw new Error(`${error.message}\n(left open: pane ${pane}, ${started}; close it if unwanted)`);
    }
  }
  tab ??= (await herdr(["pane", "get", pane], signal)).result?.pane?.tab_id;
  if (tab) await herdr(["tab", "rename", tab, label], signal);
  await herdr(["agent", "prompt", pane, prompt], signal);
  if (focus) await herdr(["workspace", "focus", workspaceId], signal);
  const tabs = workspaceId ? (await herdr(["tab", "list", "--workspace", workspaceId], signal)).result?.tabs?.length : undefined;
  return { workspaceId, workspace: workspaceLabel ?? workspaceId, tab, tabLabel: label, pane, tabs, path, repoName, branch: worktree, notes };
}

export function formatRun(r) {
  const line = `workspace: ${r.workspace}  tab: ${r.tabLabel}  pane: ${r.pane}  tabs: ${r.tabs ?? "?"}`;
  return [line, r.branch && `branch: ${r.branch}  path: ${r.path}`, ...r.notes].filter(Boolean).join("\n");
}

// Last `lines` lines of the pane's recent output (Claude's ⏺ prefix stripped); working panes fall back to the visible screen.
export async function collectCmd({ pane, lines = 60 }, signal) {
  const read = (source) => herdrText(["agent", "read", pane, "--source", source, ...(source === "visible" ? [] : ["--lines", String(lines)])], signal);
  const text = await read("recent-unwrapped").catch((e) => /agent_not_idle/.test(e.message) ? read("visible") : Promise.reject(e));
  return text.trimEnd().split("\n").map((l) => l.replace(/^(\s*)⏺ /, "$1")).slice(-lines).join("\n").trim();
}

export async function askCmd({ pane, question }, signal) {
  const agent = await agentStatus(pane);
  if (!["idle", "done"].includes(agent.agent_status)) throw new Error(`Agent ${pane} is ${agent.agent_status}; only idle agents can be asked`);
  await herdr(["agent", "prompt", pane, question, "--wait", "--timeout", "60000"], signal);
  return (await herdrText(["agent", "read", pane, "--lines", "40"], signal)).trim();
}

const USAGE = `Usage: hub-dispatch agents --scope P… [--exclude P…]   (values split on commas/spaces, ~ expanded, flags repeatable)
       hub-dispatch run (--repo <ws|repo|worktree ws> [--worktree BRANCH [--base REF]] | --reuse PANE) --label L -- <kickoff>
       hub-dispatch collect <pane> [--lines N]
       hub-dispatch ask <pane> "<question>"`;

export async function main(argv) {
  const [cmd, ...all] = argv;
  // Everything after the first `--` is the kickoff, verbatim.
  const dd = all.indexOf("--");
  const rest = dd < 0 ? all : all.slice(0, dd), kickoff = dd < 0 ? "" : all.slice(dd + 1).join(" ");
  const opts = { scope: { type: "string", multiple: true }, exclude: { type: "string", multiple: true }, lines: { type: "string" },
    repo: { type: "string" }, worktree: { type: "string" }, base: { type: "string" }, reuse: { type: "string" }, label: { type: "string" } };
  let parsed;
  try { parsed = parseArgs({ args: rest, options: opts, allowPositionals: true }); } catch (e) { throw new Error(`${e.message}\n${USAGE}`); }
  const { values, positionals } = parsed;
  const bad = (n) => { if (positionals.length > n) throw new Error(`Unexpected argument: ${positionals.slice(n).join(" ")}\n${USAGE}`); };
  if (cmd === "agents") { bad(0); return agentsCmd(values); }
  if (cmd === "run") { bad(0); return formatRun(await runCmd({ ...values, kickoff })); }
  if (cmd === "collect" && positionals[0]) {
    bad(1);
    const lines = values.lines === undefined ? 60 : Number(values.lines);
    if (!Number.isInteger(lines) || lines < 1) throw new Error("--lines must be a positive integer");
    return collectCmd({ pane: positionals[0], lines });
  }
  if (cmd === "ask" && positionals.length >= 2) return askCmd({ pane: positionals[0], question: positionals.slice(1).join(" ") });
  throw new Error(USAGE);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((out) => out && console.log(out), (error) => { console.error(error.message); process.exit(1); });
}
