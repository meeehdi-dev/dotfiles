import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../subagent/index.ts", import.meta.url), "utf8");
const start = source.indexOf("async function runSingleAgent(");
const end = source.indexOf("\nconst TaskItem", start);
let args;
const runSingleAgent = runInNewContext(
  stripTypeScriptTypes(source.slice(start, end)) + "\nrunSingleAgent;",
  {
    getPiInvocation: (argv) => ({ command: "pi", args: argv }),
    spawn: (_command, argv) => {
      args = argv;
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      queueMicrotask(() => proc.emit("close", 0, null));
      return proc;
    },
  },
);

async function dispatch(model) {
  const result = await runSingleAgent(
    { model: "claude-code/session-model", thinkingLevel: "medium" },
    { cwd: "/tmp", agent: { name: "builder", source: "user", model, systemPrompt: "" } },
    "builder", "task", undefined, undefined, undefined,
    (results) => ({ mode: "single", results }),
  );
  assert.equal(result.status, "completed");
  return args;
}

test("subagent passes the agent's model, including its thinking suffix", async () => {
  const argv = await dispatch("claude-code/sonnet:high");
  assert.equal(argv[argv.indexOf("--model") + 1], "claude-code/sonnet:high");
  assert.equal(argv.includes("--thinking"), false);
});

test("subagent without a model inherits the session model and thinking level", async () => {
  const argv = await dispatch(undefined);
  assert.equal(argv[argv.indexOf("--model") + 1], "claude-code/session-model");
  assert.equal(argv[argv.indexOf("--thinking") + 1], "medium");
});

const install = join(homedir(), ".pi/agent/install");
const piRoot = process.env.PI_TEST_PACKAGE_ROOT ?? join(install, "releases", readFileSync(join(install, "current-version"), "utf8").trim(), "node_modules/@earendil-works/pi-coding-agent");
const { loadExtensions, createExtensionRuntime } = await import(pathToFileURL(join(piRoot, "dist/core/extensions/loader.js")));
const { createEventBus } = await import(pathToFileURL(join(piRoot, "dist/core/event-bus.js")));

test("subagent uses --session when given a session file, else --no-session", async () => {
  const run = async (file) => {
    await runSingleAgent(
      {}, { cwd: "/tmp", agent: { name: "b", source: "user", systemPrompt: "" } },
      "b", "task", undefined, undefined, undefined, (results) => ({ mode: "single", results }), file,
    );
    return args;
  };
  const withFile = await run("/tmp/p/x-0.jsonl");
  assert.equal(withFile[withFile.indexOf("--session") + 1], "/tmp/p/x-0.jsonl");
  assert.equal(withFile.includes("--no-session"), false);
  const without = await run(undefined);
  assert.equal(without.includes("--no-session"), true);
  assert.equal(without.includes("--session"), false);
});

async function loadSubagent(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-subagent-")));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  const loaded = await loadExtensions([new URL("../subagent/index.ts", import.meta.url).pathname], dir, createEventBus(), createExtensionRuntime());
  assert.deepEqual(loaded.errors, []);
  const ext = loaded.extensions[0];
  const parent = join(dir, "sessions", "parent.jsonl");
  const ctx = { cwd: dir, hasUI: false, sessionManager: { getSessionFile: () => parent }, isProjectTrusted: () => true };
  return { dir, parent, ctx, ext, childDir: join(dir, "sessions", "parent") };
}

test("context hook gives orphaned subagent calls a result with child session path and last output", async (t) => {
  const { ctx, ext, childDir } = await loadSubagent(t);
  mkdirSync(childDir, { recursive: true });
  const child = join(childDir, "call_1-0.jsonl");
  writeFileSync(child, [
    { type: "session", id: "s" },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "partial findings" }] } },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n");
  const [hook] = ext.handlers.get("context");
  const call = (id) => ({ role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: { agent: "a", task: "t" } }] });
  const messages = [{ role: "user", content: "hi" }, call("call/1"), call("done"), { role: "toolResult", toolCallId: "done", toolName: "subagent", content: [], isError: false }];
  const res = await hook({ messages }, ctx);
  const inserted = res.messages.filter((m) => m.role === "toolResult");
  assert.deepEqual(inserted.map((m) => m.toolCallId), ["call/1", "done"]);
  assert.equal(res.messages[1], messages[1]);
  assert.equal(res.messages[2], inserted[0]);
  assert.equal(inserted[0].isError, true);
  assert.match(inserted[0].content[0].text, /no recorded result/);
  assert.match(inserted[0].content[0].text, /instead of restarting/);
  assert.match(inserted[0].content[0].text, /call_1-0\.jsonl/);
  assert.match(inserted[0].content[0].text, /partial findings/);
  assert.equal(await hook({ messages: messages.filter((m) => m !== messages[1]) }, ctx), undefined);
});

test("subagent session param must be an existing .jsonl inside the parent's child dir", async (t) => {
  const { dir, ctx, ext, childDir } = await loadSubagent(t);
  const tool = ext.tools.get("subagent").definition;
  const outside = join(dir, "outside.jsonl");
  writeFileSync(outside, "");
  const bad = await tool.execute("c", { agent: "a", task: "t", session: outside }, undefined, undefined, ctx);
  assert.match(bad.content[0].text, /Invalid session/);
  assert.equal(bad.details.isError, true);
  mkdirSync(childDir, { recursive: true });
  const inside = join(childDir, "x-0.jsonl");
  writeFileSync(inside, "");
  const multi = await tool.execute("c", { tasks: [{ agent: "a", task: "t" }], session: inside }, undefined, undefined, ctx);
  assert.match(multi.content[0].text, /only valid in single mode/);
  // valid path passes validation and reaches the agent lookup (unknown agent => no spawn, not an Invalid session error)
  const ok = await tool.execute("c", { agent: "nope", task: "t", session: inside }, undefined, undefined, ctx);
  assert.match(ok.content[0].text, /Unknown agent/);
  assert.doesNotMatch(ok.content[0].text, /Invalid session/);
});

const msg = (m) => JSON.stringify({ type: "message", message: m }) + "\n";
const asst = (text) => ({ role: "assistant", content: [{ type: "text", text }] });

test("context hook maps chain/tasks indices to files, finds forked siblings, skips aborted/error and blank ids", async (t) => {
  const { dir, ext, ctx, childDir } = await loadSubagent(t);
  const [hook] = ext.handlers.get("context");
  mkdirSync(childDir, { recursive: true });
  writeFileSync(join(childDir, "c1-0.jsonl"), msg(asst("zero")));
  writeFileSync(join(childDir, "c1-1.jsonl"), msg(asst("one")));
  const sibling = join(dir, "sessions", "old-parent");
  mkdirSync(sibling);
  writeFileSync(join(sibling, "c2-0.jsonl"), msg(asst("from sibling")));
  const call = (id, args, extra = {}) => ({ role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: args }], ...extra });
  const texts = async (messages) => (await hook({ messages }, ctx))?.messages.filter((m) => m.role === "toolResult").map((m) => m.content[0].text) ?? [];
  const [chain] = await texts([call("c1", { chain: [{ agent: "a", task: "t" }, { agent: "b", task: "t" }] })]);
  assert.match(chain, /c1-0\.jsonl\n\nzero[\s\S]*c1-1\.jsonl\n\none/);
  const [tasks] = await texts([call("c1", { tasks: [{ agent: "a", task: "t" }, { agent: "b", task: "t" }] })]);
  assert.match(tasks, /\[a\].*c1-0[\s\S]*\[b\].*c1-1/);
  const [forked] = await texts([call("c2", { agent: "a", task: "t" })]);
  assert.match(forked, /old-parent[\s/]*c2-0\.jsonl\n\nfrom sibling/);
  for (const stopReason of ["aborted", "error"]) assert.deepEqual(await texts([call("c1", { agent: "a", task: "t" }, { stopReason })]), []);
  assert.deepEqual(await texts([call("", { agent: "a", task: "t" })]), []);
});

test("subagent session param rejects paths outside the parent's session dirs; accepts sibling child dirs", async (t) => {
  const { dir, ctx, ext, childDir } = await loadSubagent(t);
  const tool = ext.tools.get("subagent").definition;
  mkdirSync(childDir, { recursive: true });
  const outside = join(dir, "outside.jsonl");
  writeFileSync(outside, "");
  symlinkSync(outside, join(childDir, "link-0.jsonl"));
  const nested = join(childDir, "deep");
  mkdirSync(nested);
  writeFileSync(join(nested, "n.jsonl"), "");
  const run = (session) => tool.execute("c", { agent: "nope", task: "t", session }, undefined, undefined, ctx);
  for (const session of [outside, join(childDir, "..", "..", "outside.jsonl"), join(childDir, "link-0.jsonl"), join(childDir, "missing.jsonl"), join(nested, "n.jsonl")]) {
    assert.match((await run(session)).content[0].text, /Invalid session/, session);
  }
  const sib = join(dir, "sessions", "other");
  mkdirSync(sib);
  writeFileSync(join(sib, "x-0.jsonl"), "");
  assert.match((await run(join(sib, "x-0.jsonl"))).content[0].text, /Unknown agent/);
});

test("subagent prompt guidelines explain session resume", async (t) => {
  const { ext } = await loadSubagent(t);
  const guidelines = ext.tools.get("subagent").definition.promptGuidelines.join("\n");
  assert.ok(guidelines.includes('ls -t "${PI_SESSION_FILE%.jsonl}"'));
  assert.match(guidelines, /PI_SESSION_FILE/);
});

test("sessionNote adds a resume line only for failed children with a session file", () => {
  const a = source.indexOf("function isFailedResult(");
  const b = source.indexOf("\nfunction getFailureEvidence");
  const c = source.indexOf("function sessionNote(");
  const d = source.indexOf("\nfunction lastSessionOutput");
  const sessionNote = runInNewContext(stripTypeScriptTypes(source.slice(a, b) + source.slice(c, d)) + "\nsessionNote;", { fs });
  const dir = mkdtempSync(join(tmpdir(), "sn-"));
  const file = join(dir, "x-0.jsonl");
  writeFileSync(file, "");
  for (const status of ["failed", "aborted"]) {
    const note = sessionNote({ agent: "a", status, sessionFile: file });
    assert.ok(note.includes(`Session: ${file}`));
    assert.ok(note.includes(`session: "${file}"`));
    assert.match(note, /instead of restarting/);
  }
  assert.equal(sessionNote({ agent: "a", status: "done", sessionFile: file }), `\nSession: ${file}`);
  assert.equal(sessionNote({ agent: "a", status: "failed" }), "");
  const missing = join(dir, "missing.jsonl");
  assert.equal(sessionNote({ agent: "a", status: "failed", sessionFile: missing }), `\nSession: ${missing}`);
  rmSync(dir, { recursive: true, force: true });
});

test("loadAgentsFromDir skips mode: primary agents, keeps subagent and no-mode ones", async (t) => {
  const src = readFileSync(new URL("../subagent/agents.ts", import.meta.url), "utf8");
  const code = src.slice(src.indexOf("function parseToolList("), src.indexOf("function isDirectory("));
  const { parseFrontmatter } = await import(pathToFileURL(join(piRoot, "dist/index.js")));
  const loadAgentsFromDir = runInNewContext(stripTypeScriptTypes(code) + "\nloadAgentsFromDir;", { fs, path: { join }, parseFrontmatter });
  const dir = mkdtempSync(join(tmpdir(), "agents-mode-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, mode] of [["prim", "mode: primary\n"], ["sub", "mode: subagent\n"], ["plain", ""]]) {
    writeFileSync(join(dir, `${name}.md`), `---\nname: ${name}\ndescription: d\n${mode}---\nbody\n`);
  }
  const names = loadAgentsFromDir(dir, "user").map((a) => a.name).sort();
  assert.deepEqual([...names], ["plain", "sub"]);
});

test("Claude Code frontmatter: model/effort, tools, disallowedTools, symlinks", async (t) => {
  const src = readFileSync(new URL("../subagent/agents.ts", import.meta.url), "utf8");
  const code = src.slice(src.indexOf("function parseToolList("), src.indexOf("function isDirectory("));
  const { parseFrontmatter } = await import(pathToFileURL(join(piRoot, "dist/index.js")));
  const loadAgentsFromDir = runInNewContext(stripTypeScriptTypes(code) + "\nloadAgentsFromDir;", { fs, path: { join }, parseFrontmatter });
  const dir = mkdtempSync(join(tmpdir(), "agents-cc-"));
  const real = mkdtempSync(join(tmpdir(), "agents-cc-real-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); rmSync(real, { recursive: true, force: true }); });
  const write = (name, fm, where = dir) => writeFileSync(join(where, `${name}.md`), `---\nname: ${name}\ndescription: d\n${fm}\n---\nbody\n`);
  write("a", "model: opus\neffort: high");
  write("b", "model: sonnet:low\neffort: high");
  write("c", "model: inherit\neffort: high");
  write("d", "model: openai/gpt-5");
  write("e", "effort: high");
  write("f", "tools: Read, Grep, Glob, NotebookEdit, WebFetch, Task, bash\ndisallowedTools:\n  - Write\n  - MultiEdit\n  - NotebookEdit");
  write("g", "tools: questionnaire");
  write("i", "tools: NotebookEdit, WebFetch");
  write("h", "disallowedTools: mcp__x, NotebookEdit");
  write("linked", "model: haiku", real);
  symlinkSync(join(real, "linked.md"), join(dir, "linked.md"));
  const by = Object.fromEntries(loadAgentsFromDir(dir, "user").map((x) => [x.name, x]));
  assert.equal(by.a.model, "claude-code/opus:high");
  assert.equal(by.b.model, "claude-code/sonnet:low");
  assert.equal(by.c.model, undefined);
  assert.equal(by.d.model, "openai/gpt-5");
  assert.equal(by.e.model, undefined);
  assert.deepEqual([...by.f.tools], ["read", "grep", "find", "subagent", "bash"]);
  assert.deepEqual([...by.f.excludeTools], ["write", "edit"]);
  assert.deepEqual([...by.g.tools], ["questionnaire"]);
  assert.deepEqual([...by.h.excludeTools], ["mcp__x"]);
  assert.deepEqual([...by.i.tools], []);
  assert.equal(by.linked.model, "claude-code/haiku");
});

test("subagent passes --exclude-tools", async () => {
  await runSingleAgent(
    { model: "m" },
    { cwd: "/tmp", agent: { name: "x", source: "user", excludeTools: ["write", "edit"], systemPrompt: "" } },
    "x", "task", undefined, undefined, undefined,
    (results) => ({ mode: "single", results }),
  );
  assert.equal(args[args.indexOf("--exclude-tools") + 1], "write,edit,questionnaire");

  await runSingleAgent(
    { model: "m" },
    { cwd: "/tmp", agent: { name: "x", source: "user", tools: ["questionnaire"], excludeTools: ["write"], systemPrompt: "" } },
    "x", "task", undefined, undefined, undefined,
    (results) => ({ mode: "single", results }),
  );
  assert.equal(args[args.indexOf("--exclude-tools") + 1], "write");

  await runSingleAgent(
    { model: "m" },
    { cwd: "/tmp", agent: { name: "x", source: "user", tools: [], systemPrompt: "" } },
    "x", "task", undefined, undefined, undefined,
    (results) => ({ mode: "single", results }),
  );
  assert.ok(args.includes("--no-tools"));
  assert.ok(!args.includes("--tools"));
});

test("subagent background: chain rejected, result delivered once, blank id still a job", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-subagent-bg-")));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  const sent = [];
  const widgets = [];
  const runtime = createExtensionRuntime();
  runtime.sendMessage = (...a) => sent.push(a);
  const loaded = await loadExtensions([new URL("../subagent/index.ts", import.meta.url).pathname], dir, createEventBus(), runtime);
  assert.deepEqual(loaded.errors, []);
  const ext = loaded.extensions[0];
  const tool = ext.tools.get("subagent").definition;
  const ctx = { cwd: dir, hasUI: true, ui: { setStatus() {}, setWidget: (...a) => widgets.push(a) }, sessionManager: { getSessionFile: () => join(dir, "sessions", "p.jsonl") }, isProjectTrusted: () => true };

  const chain = await tool.execute("c0", { chain: [{ agent: "a", task: "t" }], background: true }, undefined, undefined, ctx);
  assert.match(chain.content[0].text, /not supported for chain/);
  assert.equal(chain.details.isError, true);

  const started = await tool.execute("c1", { agent: "nope", task: "t", background: true }, undefined, undefined, ctx);
  assert.match(started.content[0].text, /Started background job c1/);
  assert.equal(sent.length, 0);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0].customType, "subagent-result");
  assert.match(sent[0][0].content, /Unknown agent/);
  assert.deepEqual(sent[0][1], { deliverAs: "followUp", triggerTurn: true });
  assert.equal(sent[0][0].details.jobKey, "c1");
  assert.deepEqual(widgets.at(-1), ["subagent", undefined]);

  const renderer = ext.messageRenderers.get("subagent-result");
  assert.ok(renderer);
  const theme = { fg: (_c, t) => t, bg: (_c, t) => t, bold: (t) => t, italic: (t) => t, dim: (t) => t };
  const opts = { expanded: false, outputPad: 1 };
  const done = {
    agent: "scout", agentSource: "user", task: "t", status: "completed", exitCode: 0, stderr: "",
    messages: [{ role: "assistant", content: [{ type: "text", text: "all good" }] }],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 1 },
  };
  const full = renderer({ customType: "subagent-result", content: "Background subagent job c1 finished:\n\nall good", details: { mode: "single", results: [done], isError: false, jobKey: "c1" } }, opts, theme).render(80).join("\n");
  assert.match(full, /Background subagent job c1 finished/);
  assert.match(full, /scout/);
  assert.match(full, /✓/);
  const fallback = renderer({ customType: "subagent-result", content: [{ type: "text", text: "Subagent job failed: boom" }], details: { mode: "single", results: [], isError: true, jobKey: "c1" } }, opts, theme).render(80).join("\n");
  assert.equal((fallback.match(/Subagent job failed: boom/g) ?? []).length, 1);

  assert.equal(started.isError, undefined);
  assert.equal(started.details.isError, false);
  assert.match(started.content[0].text, /\nSession: .*p\/c1-0\.jsonl/);

  // blank toolCallId still counts as a job
  const blank = await tool.execute("", { agent: "nope", task: "t", background: true }, undefined, undefined, ctx);
  assert.match(blank.content[0].text, /Started background job bg-\d+-1 /);
});

test("subagent background: tool-call abort keeps the job, shutdown kills it and suppresses the result", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-subagent-bgk-")));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const argv1 = process.argv[1];
  process.env.PI_CODING_AGENT_DIR = dir;
  let childPid;
  t.after(() => {
    try { if (childPid) process.kill(childPid); } catch {}
    process.argv[1] = argv1;
    rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  // fake child: getPiInvocation runs `node process.argv[1] ...`; record pid, then sleep
  const pidFile = join(dir, "pid");
  const fake = join(dir, "fake-pi.mjs");
  writeFileSync(fake, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`);
  process.argv[1] = fake;
  mkdirSync(join(dir, "agents"), { recursive: true });
  writeFileSync(join(dir, "agents", "sleeper.md"), "---\nname: sleeper\ndescription: sleeps\n---\nsleep\n");

  const sent = [];
  const widgets = [];
  const runtime = createExtensionRuntime();
  runtime.sendMessage = (...a) => sent.push(a);
  const loaded = await loadExtensions([new URL("../subagent/index.ts", import.meta.url).pathname], dir, createEventBus(), runtime);
  assert.deepEqual(loaded.errors, []);
  const ext = loaded.extensions[0];
  const tool = ext.tools.get("subagent").definition;
  const ctx = { cwd: dir, hasUI: true, ui: { setStatus() {}, setWidget: (...a) => widgets.push(a) }, sessionManager: { getSessionFile: () => join(dir, "sessions", "p.jsonl") }, isProjectTrusted: () => true };

  const abort = new AbortController();
  const started = await tool.execute("k1", { agent: "sleeper", task: "t", background: true }, abort.signal, undefined, ctx);
  assert.match(started.content[0].text, /Started background job k1/);
  const until = async (fn) => { for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 50)); };
  await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8"));
  const pid = Number(readFileSync(pidFile, "utf8"));
  childPid = pid;
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.ok(alive());
  // the first progress update sets a summary line (exercises summarize)
  await until(() => widgets.some((w) => Array.isArray(w[1])));
  const line = widgets.find((w) => Array.isArray(w[1]));
  assert.equal(line[0], "subagent");
  assert.match(line[1][0], /^k1 sleeper ⏳ \d+ turns/);

  abort.abort();
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(alive(), "aborting the tool call must not kill the background job");
  assert.equal(sent.length, 0);

  const [shutdown] = ext.handlers.get("session_shutdown");
  shutdown({}, ctx);
  assert.deepEqual(widgets.at(-1), ["subagent", undefined], "shutdown clears the widget");
  await until(() => !alive());
  assert.ok(!alive(), "shutdown must kill the job");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(sent.length, 0);
});

test("subagent background without UI runs synchronously", async (t) => {
  const { ctx, ext } = await loadSubagent(t);
  const tool = ext.tools.get("subagent").definition;
  const r = await tool.execute("c", { agent: "nope", task: "t", background: true }, undefined, undefined, ctx);
  assert.match(r.content[0].text, /Unknown agent[\s\S]*background ignored \(no UI\); ran synchronously\./);
});
