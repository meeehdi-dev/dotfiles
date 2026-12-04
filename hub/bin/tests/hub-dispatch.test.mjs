import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

// Fake herdr: logs argv as JSON lines and answers from FAKE_STATE (a JSON file keyed by "cmd sub").
const dir = mkdtempSync(join(tmpdir(), "hub-dispatch-"));
const log = join(dir, "calls.log"), state = join(dir, "state.json"), bin = join(dir, "herdr");
writeFileSync(bin, `#!/usr/bin/env node
const fs = require("fs");
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + "\\n");
const s = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"));
const out = s[a[0] + " " + a[1]];
if (out?.error) { console.error(out.error); process.exit(1); }
process.stdout.write(typeof out === "string" ? out : JSON.stringify(out ?? {}));
`);
chmodSync(bin, 0o755);
process.env.HERDR_BIN_PATH = bin;
process.env.HERDR_PANE_ID = "me:p1";
const mod = await import("../hub-dispatch.mjs");

const realHome = process.env.HOME;
const set = (s) => { writeFileSync(state, JSON.stringify(s)); writeFileSync(log, ""); };
const calls = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const ws = (id, label, root, linked = false) => ({ workspace_id: id, label, worktree: { repo_name: label, repo_root: root, is_linked_worktree: linked, checkout_path: root } });
const agent = (pane, status, cwd, w, tab) => ({ pane_id: pane, agent_status: status, cwd, workspace_id: w, tab_id: tab });

test("agentName fits herdr naming rules", () => {
  assert.equal(mod.agentName("feat/JDA-858_siren check"), "jda-858_siren-check");
  assert.equal(mod.agentName("fix/858-x"), "w-858-x");
  assert.match(mod.agentName("feat/" + "a".repeat(50)), /^[a-z][a-z0-9_-]{0,31}$/);
});

function repo(files) {
  const d = mkdtempSync(join(tmpdir(), "hub-wt-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(d, path, ".."), { recursive: true });
    writeFileSync(join(d, path), body);
  }
  execFileSync("git", ["init", "-q"], { cwd: d });
  return d;
}

test("copies ignored env files by default, skipping tracked files and node_modules", async () => {
  const src = repo({
    ".gitignore": ".env*\nnode_modules\nsecret.json\n",
    ".env": "A=1", "app/.env.local": "B=2", "node_modules/x/.env": "no", "secret.json": "{}", ".env.example": "tracked",
  });
  execFileSync("git", ["add", "-f", ".gitignore", ".env.example"], { cwd: src });
  const dst = mkdtempSync(join(tmpdir(), "hub-wt-dst-"));
  try {
    const files = await mod.copyIncludes(src, dst);
    assert.deepEqual(files.sort(), [".env", "app/.env.local"]);
    assert.equal(readFileSync(join(dst, "app/.env.local"), "utf8"), "B=2");
    assert.equal(existsSync(join(dst, "secret.json")), false);
  } finally { rmSync(src, { recursive: true }); rmSync(dst, { recursive: true }); }
});

test(".worktreeinclude overrides defaults", async () => {
  const src = repo({ ".gitignore": ".env\nsecret.json\n", ".env": "A=1", "secret.json": "{}", ".worktreeinclude": "# comment\nsecret.json\n" });
  const dst = mkdtempSync(join(tmpdir(), "hub-wt-dst-"));
  try {
    assert.deepEqual(await mod.copyIncludes(src, dst), ["secret.json"]);
  } finally { rmSync(src, { recursive: true }); rmSync(dst, { recursive: true }); }
});

test("resolveWorkspace matches id, label or repo name and rejects linked/ambiguous", () => {
  const list = [ws("w1", "spk", "/r/spk"), ws("w2", "spk-feat", "/r/spk", true), ws("w3", "a", "/r/a"), ws("w4", "A", "/r/b")];
  assert.equal(mod.resolveWorkspace(list, "w1"), "w1");
  assert.equal(mod.resolveWorkspace(list, "SPK"), "w1");
  assert.throws(() => mod.resolveWorkspace(list, "a"), /ambiguous/);
  assert.throws(() => mod.resolveWorkspace(list, "nope"), /No primary workspace/);
});

test("resolveWorkspace linked is opt-in by label or id; primary wins", () => {
  const list = [ws("w1", "spk", "/r/spk"), ws("w2", "spk-feat", "/r/spk", true), ws("w3", "spk", "/r/o", true)];
  assert.throws(() => mod.resolveWorkspace(list, "spk-feat"), /is a worktree workspace/);
  assert.throws(() => mod.resolveWorkspace(list, "zzz"), /No primary workspace/);
  assert.equal(mod.resolveWorkspace(list, "SPK-feat", { linked: true }), "w2");
  assert.equal(mod.resolveWorkspace(list, "w2", { linked: true }), "w2");
  assert.equal(mod.resolveWorkspace(list, "spk", { linked: true }), "w1");
  assert.throws(() => mod.resolveWorkspace(list, "nope", { linked: true }), /No workspace/);
  const amb = [ws("w1", "a", "/r/a"), ws("w2", "a", "/r/b"), ws("w3", "a", "/r/c", true)];
  assert.throws(() => mod.resolveWorkspace(amb, "a", { linked: true }), /ambiguous/);
  const lamb = [ws("w2", "x", "/r/a", true), ws("w3", "X", "/r/b", true)];
  assert.throws(() => mod.resolveWorkspace(lamb, "x", { linked: true }), /ambiguous/);
});

test("Claude launchers match the fish profile launchers", () => {
  const fish = readFileSync(join(process.env.HOME, "code/dotfiles/.config/fish/config.fish"), "utf8");
  for (const cmd of Object.values(mod.CLAUDE_ACCOUNTS)) assert.ok(fish.includes(cmd.replace(/ \$argv$/, "")), cmd);
});

test("agents filters by scope (worktrees via repo_root), exclude, and own pane", async () => {
  set({
    "agent list": { result: { agents: [
      agent("p1", "idle", "/Users/me/code/vo2/diptyque/a", "w1", "t1"),
      agent("p2", "working", "/Users/me/.herdr/worktrees/a/feat", "w2", "t2"),
      agent("p3", "idle", "/Users/me/code/vo2/lvmh/x", "w3", "t3"),
      agent("me:p1", "idle", "/Users/me/code/vo2/diptyque/hub", "w4", "t4"),
      agent("p5", "idle", "/Users/me/code/vo2/diptyque/hub/sub", "w5", "t5"),
    ] } },
    "tab list": { result: { tabs: [{ tab_id: "t2", label: "TP2-1 fix" }] } },
    "workspace list": { result: { workspaces: [ws("w1", "a", "/Users/me/code/vo2/diptyque/a"), ws("w2", "a-feat", "/Users/me/code/vo2/diptyque/a", true)] } },
  });
  const out = await mod.agentsCmd({ scope: ["/Users/me/code/vo2/diptyque"], exclude: ["/Users/me/code/vo2/diptyque/hub"] });
  assert.deepEqual(out.split("\n").map((l) => l.split("\t").slice(0, 5)), [
    ["p1", "idle", "a", "t1", ""],
    ["p2", "working", "a-feat", "t2", "TP2-1 fix"],
  ]);
});

test("agents splits scope values on commas/spaces, expands ~, and is strict", async () => {
  set({ "agent list": { result: { agents: [
    agent("p1", "idle", join(process.env.HOME, "code/vo2/lvmh/x"), "w1", "t1"),
    agent("p2", "idle", join(process.env.HOME, "code/vo2/lv/y"), "w2", "t2"),
    agent("p3", "idle", join(process.env.HOME, "code/other"), "w3", "t3"),
  ] } }, "tab list": { result: { tabs: [] } }, "workspace list": { result: { workspaces: [] } } });
  const out = await mod.agentsCmd({ scope: ["~/code/vo2/lvmh, ~/code/vo2/lv", "/nowhere"] });
  assert.deepEqual(out.split("\n").map((l) => l.split("\t")[0]), ["p1", "p2"]);
  await assert.rejects(mod.agentsCmd({ scope: [" , "] }), /--scope/);
  await assert.rejects(mod.main(["agents"]), /--scope/);
  await assert.rejects(mod.main(["agents", "--scope", "/a", "stray"]), /Unexpected argument: stray/);
});

test("collect prints the last N recent-unwrapped lines, strips ⏺, and falls back to visible", async () => {
  set({ "agent read": "a\n⏺ b\nc\n" });
  assert.equal(await mod.collectCmd({ pane: "p1", lines: 2 }), "b\nc");
  assert.deepEqual(calls()[0], ["agent", "read", "p1", "--source", "recent-unwrapped", "--lines", "2"]);
  // Fake answers agent_not_idle only for the first read.
  set({ "agent read": { error: "agent_not_idle" } });
  await assert.rejects(mod.collectCmd({ pane: "p1" }), /agent_not_idle/);
  assert.deepEqual(calls().map((c) => c[4]), ["recent-unwrapped", "visible"]);
  const home = join(dir, "vis");
  mkdirSync(home);
  const sw = join(home, "herdr");
  writeFileSync(sw, `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a.includes("recent-unwrapped")) { console.error("agent_not_idle"); process.exit(1); }
process.stdout.write(a.includes("visible") ? "⏺ on screen\\n" : "wrong");
`);
  chmodSync(sw, 0o755);
  process.env.HERDR_BIN_PATH = sw;
  try { assert.equal(await mod.collectCmd({ pane: "p1" }), "on screen"); } finally { process.env.HERDR_BIN_PATH = bin; }
});

test("profileFor maps repos through the real agent-profile, empty means ask", async () => {
  assert.equal(await mod.profileFor(join(realHome, "code/vo2/diptyque/shopify")), "claude-vo2");
  assert.equal(await mod.profileFor(join(realHome, "code/vo2/lvmh/hld-jrdalm-jardin-alim-on-gcp")), "claude-lvmh");
  assert.equal(await mod.profileFor(join(realHome, "code/spk")), "pi");
  assert.equal(await mod.profileFor(tmpdir()), undefined);
  assert.equal(await mod.profileFor(undefined), undefined);
});

test("trustClaudeProject sets the trust flag and keeps the rest of .claude.json", async () => {
  const d = mkdtempSync(join(tmpdir(), "hub-trust-"));
  writeFileSync(join(d, ".claude.json"), JSON.stringify({ userID: "u", projects: { "/wt": { allowedTools: ["x"] } } }));
  await mod.trustClaudeProject(d, "/wt");
  await mod.trustClaudeProject(d, "/other");
  const config = JSON.parse(readFileSync(join(d, ".claude.json"), "utf8"));
  assert.equal(config.userID, "u");
  assert.deepEqual(config.projects["/wt"], { allowedTools: ["x"], hasTrustDialogAccepted: true });
  assert.equal(config.projects["/other"].hasTrustDialogAccepted, true);
  for (const body of Object.values(mod.CLAUDE_ACCOUNTS)) assert.match(body, /CLAUDE_CONFIG_DIR="\$HOME\/[^"]+"/);
  rmSync(d, { recursive: true });
});

const base = {
  "workspace list": { result: { workspaces: [ws("w1", "rearview", "/Users/mehdi/code/rearview")] } },
  "agent start": {}, "agent prompt": {}, "tab rename": {}, "pane get": { result: { pane: { cwd: "/c", tab_id: "t9" } } },
  "tab create": { result: { tab: { tab_id: "t9" }, root_pane: { pane_id: "p9" } } },
  "worktree create": { result: { workspace: { workspace_id: "w9", label: "rearview-x", worktree: { checkout_path: "/nonexistent-wt", repo_root: "/nonexistent-repo" } }, root_pane: { pane_id: "p9", tab_id: "t9" } } },
  "tab list": { result: { tabs: [{ tab_id: "t9" }, { tab_id: "t8" }, { tab_id: "t7" }] } },
  "agent list": { result: { agents: [agent("p5", "idle", "/c", "w1", "t5"), agent("p6", "working", "/c", "w1", "t6")] } },
};
const verbs = () => calls().map((c) => c.slice(0, 2).join(" "));
// profileFor shells out to $HOME/.local/bin/agent-profile; point HOME at a stub that always answers "pi".
mkdirSync(join(dir, "home/.local/bin"), { recursive: true });
writeFileSync(join(dir, "home/.local/bin/agent-profile"), "#!/bin/sh\necho pi\n");
chmodSync(join(dir, "home/.local/bin/agent-profile"), 0o755);

const asHome = (fn) => { process.env.HOME = join(dir, "home"); return fn().finally(() => { process.env.HOME = realHome; }); };

test("run in a new tab: create, start pi, rename, plain prompt, reports where to look", async () => {
  set(base);
  const r = await asHome(() => mod.runCmd({ repo: "rearview", label: "L", kickoff: "do it" }));
  assert.equal(mod.formatRun(r), "workspace: rearview  tab: L  pane: p9  tabs: 3");
  const v = verbs();
  assert.ok(v.indexOf("tab create") < v.indexOf("agent start") && v.indexOf("agent start") < v.indexOf("tab rename") && v.indexOf("tab rename") < v.indexOf("agent prompt"));
  assert.deepEqual(calls().find((x) => x[1] === "rename"), ["tab", "rename", "t9", "L"]);
  assert.deepEqual(calls().find((x) => x[1] === "create"), ["tab", "create", "--workspace", "w1", "--cwd", "/Users/mehdi/code/rearview", "--label", "L", "--no-focus"]);
  assert.equal(calls().find((x) => x[1] === "prompt")[3], "do it");
  assert.ok(!JSON.stringify(calls()).includes("ANSWER FOR HUB"));
  assert.deepEqual(calls().find((x) => x[0] === "tab" && x[1] === "list"), ["tab", "list", "--workspace", "w1"]);
});

test("agent names are unique per pane", async () => {
  set(base);
  await asHome(() => mod.runCmd({ repo: "rearview", label: "Same label", kickoff: "k" }));
  const name = calls().find((x) => x[1] === "start")[2];
  assert.equal(name, "same-label-p9");
  assert.match(mod.agentName("x".repeat(50)), /^x{32}$/);
});

test("a failed agent start names the orphan pane and tab", async () => {
  set({ ...base, "agent start": { error: "boom" } });
  await assert.rejects(asHome(() => mod.runCmd({ repo: "rearview", label: "L", kickoff: "k" })), /boom[\s\S]*pane p9, tab t9/);
});

test("run with a Claude account: shadow function, then agent start, trust flag in the config", async () => {
  set(base);
  const cfg = join(dir, "home/.claude-vo2");
  mkdirSync(cfg, { recursive: true });
  writeFileSync(join(cfg, ".claude.json"), "{}");
  writeFileSync(join(dir, "home/.local/bin/agent-profile"), "#!/bin/sh\necho claude-vo2\n");
  try {
    await asHome(() => mod.runCmd({ repo: "rearview", label: "L", kickoff: "k" }));
  } finally { writeFileSync(join(dir, "home/.local/bin/agent-profile"), "#!/bin/sh\necho pi\n"); }
  const v = verbs();
  assert.ok(v.indexOf("pane run") >= 0 && v.indexOf("pane run") < v.indexOf("agent start"));
  assert.match(calls().find((x) => x[1] === "run")[3], /function claude; env CLAUDE_CONFIG_DIR/);
  assert.ok(calls().find((x) => x[1] === "start").includes("claude"));
  assert.equal(JSON.parse(readFileSync(join(cfg, ".claude.json"), "utf8")).projects["/c"].hasTrustDialogAccepted, true);
});

test("run --reuse needs an idle agent, then renames and prompts without starting", async () => {
  set(base);
  await assert.rejects(mod.runCmd({ reuse: "p6", label: "L", kickoff: "k" }), /working/);
  assert.deepEqual(verbs().filter((v) => v !== "agent list"), []);
  await mod.runCmd({ reuse: "p5", label: "TP2-2", kickoff: "k" });
  assert.deepEqual(verbs().filter((v) => !["agent list", "workspace list"].includes(v)), ["tab rename", "agent prompt", "tab list"]);
});

test("run --worktree creates the worktree before starting, no new tab, reports branch", async () => {
  set(base);
  const r = await asHome(() => mod.runCmd({ repo: "rearview", worktree: "feat/x-1", label: "X-1", kickoff: "k" }));
  const v = verbs();
  assert.ok(v.indexOf("worktree create") < v.indexOf("agent start") && v.indexOf("agent start") < v.indexOf("agent prompt"));
  assert.ok(!v.includes("tab create"));
  assert.ok(!calls().find((x) => x[1] === "create" && x[0] === "worktree").includes("--base"));
  assert.match(mod.formatRun(r), /^workspace: rearview-x  tab: X-1  pane: p9  tabs: 3\nbranch: feat\/x-1  path: \/nonexistent-wt/);
});

test("run --worktree --base fetches origin first and passes --base; fetch failure is reported", async () => {
  // Nonexistent repo root: the fetch must fail (never touch a real repo).
  set({ ...base, "workspace list": { result: { workspaces: [ws("w1", "rearview", "/nonexistent-repo")] } } });
  const r = await asHome(() => mod.runCmd({ repo: "rearview", worktree: "feat/x-1", base: "origin/main", label: "X-1", kickoff: "k" }));
  const create = calls().find((x) => x[0] === "worktree");
  assert.ok(create.join(" ").includes("--base origin/main"));
  assert.deepEqual(calls().find((x) => x[0] === "worktree").slice(-5, -2), ["--base", "origin/main", "--label"]);
  assert.ok(r.notes.some((n) => /git fetch origin failed/.test(n)));
});

test("run --repo <linked worktree workspace> opens a tab in its checkout, no worktree create", async () => {
  const linked = ws("w2", "rearview-feat", "/Users/mehdi/code/rearview", true);
  linked.worktree.checkout_path = "/wt/feat";
  set({ ...base, "workspace list": { result: { workspaces: [ws("w1", "rearview", "/Users/mehdi/code/rearview"), linked] } } });
  const r = await asHome(() => mod.runCmd({ repo: "rearview-feat", label: "L", kickoff: "k" }));
  assert.deepEqual(calls().find((x) => x[1] === "create"), ["tab", "create", "--workspace", "w2", "--cwd", "/wt/feat", "--label", "L", "--no-focus"]);
  assert.ok(!verbs().includes("worktree create"));
  assert.ok(verbs().includes("agent start") && verbs().includes("agent prompt"));
  assert.equal(r.path, "/wt/feat");
  await assert.rejects(mod.runCmd({ repo: "rearview-feat", worktree: "b", label: "L", kickoff: "k" }), /worktree workspace; --worktree needs a primary/);
});

test("run rejects --reuse with --repo/--worktree, and --base without --worktree", async () => {
  set(base);
  await assert.rejects(mod.runCmd({ reuse: "p5", repo: "rearview", label: "L", kickoff: "k" }), /--reuse cannot/);
  await assert.rejects(mod.runCmd({ repo: "rearview", base: "main", label: "L", kickoff: "k" }), /--base needs --worktree/);
});

test("ask refuses non-idle agents and prompts idle ones with --wait", async () => {
  set({ ...base, "agent read": "reply text\n" });
  await assert.rejects(mod.askCmd({ pane: "p6", question: "q" }), /working/);
  assert.equal(await mod.askCmd({ pane: "p5", question: "what?" }), "reply text");
  assert.deepEqual(calls().find((x) => x[1] === "prompt").slice(0, 4), ["agent", "prompt", "p5", "what?"]);
});

test("workspace without worktree block resolves by repo name via pane cwd", async () => {
  const d = repo({ "sub/f": "x" });
  const name = basename(d);
  set({ ...base,
    "workspace list": { result: { workspaces: [{ workspace_id: "w1", label: "lbl", active_tab_id: "t1" }] } },
    "pane list": { result: { panes: [{ pane_id: "p1", workspace_id: "w1", tab_id: "t1", cwd: join(d, "sub") }] } } });
  try {
    const r = await asHome(() => mod.runCmd({ repo: name, label: "L", kickoff: "k" }));
    assert.equal(realpathSync(calls().find((x) => x[1] === "create")[5]), realpathSync(d));
    assert.equal(r.repoName, name);
  } finally { rmSync(d, { recursive: true }); }
});

test("workspace without worktree block detects a linked worktree", async () => {
  const d = repo({ "a": "1" });
  const wt = join(d, "..", basename(d) + "-wt");
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "i"], { cwd: d });
  execFileSync("git", ["worktree", "add", "-q", wt, "-b", "b"], { cwd: d });
  mkdirSync(join(wt, "sub"));
  set({ "workspace list": { result: { workspaces: [{ workspace_id: "w1", label: "lbl", active_tab_id: "t1" }] } },
    "pane list": { result: { panes: [{ pane_id: "p1", workspace_id: "w1", tab_id: "t1", cwd: join(wt, "sub") }] } } });
  try {
    const [w] = await mod.workspaceList();
    assert.equal(w.worktree.is_linked_worktree, true);
    assert.equal(realpathSync(w.worktree.checkout_path), realpathSync(wt));
    assert.equal(realpathSync(w.worktree.repo_root), realpathSync(d));
  } finally { rmSync(d, { recursive: true }); rmSync(wt, { recursive: true }); }
});

test("workspace without worktree block falls back to cwd outside git", async () => {
  const d = mkdtempSync(join(tmpdir(), "hub-nogit-"));
  set({ "workspace list": { result: { workspaces: [{ workspace_id: "w1", label: "lbl" }] } },
    "pane list": { result: { panes: [{ pane_id: "p1", workspace_id: "w1", tab_id: "t1", cwd: d }] } } });
  try {
    const [w] = await mod.workspaceList();
    assert.deepEqual(w.worktree, { repo_root: d, repo_name: basename(d), is_linked_worktree: false, checkout_path: d });
  } finally { rmSync(d, { recursive: true }); }
});

test("cleanup", () => rmSync(dir, { recursive: true }));
