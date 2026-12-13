import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const install = join(homedir(), ".pi/agent/install");
const piRoot = process.env.PI_TEST_PACKAGE_ROOT ?? join(install, "releases", readFileSync(join(install, "current-version"), "utf8").trim(), "node_modules/@earendil-works/pi-coding-agent");
const { loadExtensions, createExtensionRuntime } = await import(pathToFileURL(join(piRoot, "dist/core/extensions/loader.js")));
const { createEventBus } = await import(pathToFileURL(join(piRoot, "dist/core/event-bus.js")));
const path = fileURLToPath(new URL("../questionnaire.ts", import.meta.url));
const loaded = await loadExtensions([path], process.cwd(), createEventBus(), createExtensionRuntime());
assert.deepEqual(loaded.errors, []);
const tool = loaded.extensions[0].tools.get("questionnaire").definition;

// Scripted dialogs: each call shifts the next answer and records [kind, title, options/placeholder].
function run(questions, script, { hasUI = true, signal } = {}) {
  const calls = [];
  const next = (kind) => (title, arg) => { calls.push([kind, title, arg]); return Promise.resolve(script.shift()); };
  const ctx = { hasUI, ui: { select: next("select"), input: next("input") } };
  return { calls, done: tool.execute("q-1", { questions }, signal, undefined, ctx) };
}
const qs = [
  { id: "db", prompt: "Which DB?", options: [{ label: "pg" }, { label: "sqlite" }] },
  { id: "name", prompt: "Name?", placeholder: "e.g. app" },
];

test("answers come back as id: answer lines with (i/N) titles", async () => {
  const { calls, done } = run(qs, ["pg", "  demo ", undefined]);
  const r = await done;
  assert.equal(r.content[0].text, "db: pg\nname: demo");
  assert.deepEqual(calls.map((c) => c[1]), ["(1/2) Which DB?", "(2/2) Name?", "Anything else? (optional)"]);
  assert.deepEqual(calls[2], ["input", "Anything else? (optional)", "Press Enter to skip"]);
  assert.deepEqual(calls[0][2], ["pg", "sqlite", "Other…"]);
  assert.deepEqual(r.details, { answers: [{ id: "db", answer: "pg", custom: false }, { id: "name", answer: "demo", custom: true }], cancelled: false });
});

test("Other… asks for free text and marks the answer custom", async () => {
  const { calls, done } = run(qs.slice(0, 1), ["Other…", "mysql", ""]);
  const r = await done;
  assert.equal(r.content[0].text, "db: mysql");
  assert.deepEqual(calls[1], ["input", "(1/1) Which DB?", "Your answer"]);
  assert.equal(r.details.answers[0].custom, true);
});

test("allowOther:false omits Other…", async () => {
  const { calls, done } = run([{ ...qs[0], allowOther: false }], ["sqlite"]);
  await done;
  assert.deepEqual(calls[0][2], ["pg", "sqlite"]);
});

test("owner note is appended after the answers", async () => {
  const r = await run(qs.slice(0, 1), ["pg", "  also use WAL "]).done;
  assert.equal(r.content[0].text, "db: pg\n\nNote from the owner:\nalso use WAL");
  assert.equal(r.details.note, "also use WAL");
  assert.equal(r.terminate, undefined);
});

test("select shows description and first recommended only, answer is the label", async () => {
  const q = { id: "db", prompt: "DB?", options: [{ label: "pg", description: "solid", recommended: true }, { label: "sqlite", recommended: true }] };
  const { calls, done } = run([q], ["pg — solid (recommended)"]);
  const r = await done;
  assert.deepEqual(calls[0][2], ["pg — solid (recommended)", "sqlite", "Other…"]);
  assert.equal(r.content[0].text, "db: pg");
  assert.deepEqual(r.details.answers, [{ id: "db", answer: "pg", custom: false }]);
});

test("empty answers become (no answer)", async () => {
  const r = await run(qs.slice(1), ["  ", ""]).done;
  assert.equal(r.content[0].text, "name: (no answer)");
});

const DISMISSED = "The owner closed the questionnaire to answer in their own words; their next message is the reply. Don't call questionnaire again or guess answers; end your turn.";

test("dismiss at q2 returns DISMISSED, earlier answers, cancelled and terminate", async () => {
  const r = await run(qs, ["pg", undefined]).done;
  assert.equal(r.details.cancelled, true);
  assert.equal(r.terminate, true);
  assert.equal(r.content[0].text, `${DISMISSED}\n\nAnswered before closing:\ndb: pg`);
  assert.deepEqual(r.details.answers, [{ id: "db", answer: "pg", custom: false }]);
});

test("dismiss at q1 returns just DISMISSED", async () => {
  const r = await run(qs, [undefined]).done;
  assert.equal(r.content[0].text, DISMISSED);
  assert.equal(r.terminate, true);
});

test("no UI or pre-aborted signal throws", async () => {
  await assert.rejects(run(qs, [], { hasUI: false }).done, /interactive UI/);
  await assert.rejects(run(qs, [undefined], { signal: AbortSignal.abort() }).done, /Aborted/);
});

// agent_before_settle enforcer
const h = (n) => loaded.extensions[0].handlers.get(n)[0];
const reply = (content) => [{ role: "assistant", content }];
const settle = (messages, { hasUI = true } = {}) => h("agent_before_settle")(
  { entries: [], outcome: "completed", context: { canContinue: true, contextMessages: messages } }, { hasUI });
const text = (t) => [{ type: "text", text: t }];

test("question at end of reply nudges once per run", async () => {
  await h("agent_start")({}, {});
  const r = await settle(reply(text("Done.\nShould I commit?")));
  assert.equal(r.continue, true);
  assert.equal(r.entries[0].customType, "questionnaire-nudge");
  assert.equal(await settle(reply(text("Should I commit?"))), undefined);
  await h("agent_start")({}, {});
  assert.ok(await settle(reply(text("Should I commit?"))));
});

test("no nudge for ? only in code, tool calls, or without UI", async () => {
  await h("agent_start")({}, {});
  assert.equal(await settle(reply(text("Run:\n```js\nx ? 1 : 2\n```\nand `a?b` see https://x.io/?q=1"))), undefined);
  assert.equal(await settle(reply([...text("Why?"), { type: "toolCall", name: "bash" }])), undefined);
  assert.equal(await settle(reply(text("Why?")), { hasUI: false }), undefined);
});

// tool_call gate: the owner must see reply text before the questionnaire
const gate = (branch, toolName = "questionnaire") =>
  h("tool_call")({ toolName, toolCallId: "c1" }, { sessionManager: { getBranch: () => branch } });
const msg = (message) => ({ type: "message", message });
const asst = (...content) => msg({ role: "assistant", content });
const call = { type: "toolCall", id: "c1", name: "questionnaire" };
const nudge = { type: "custom_message", customType: "questionnaire-nudge", content: "x", display: false };

test("tool_call gate allows text in the same or previous assistant message", async () => {
  assert.equal(await gate([asst(...text("Plan: ..."), call)]), undefined);
  assert.equal(await gate([asst(...text("Should I?")), nudge, asst(call)]), undefined);
});

test("tool_call gate ignores other tools and unknown ids", async () => {
  assert.equal(await gate([asst(call)], "bash"), undefined);
  assert.equal(await gate([asst({ ...call, id: "other" })]), undefined);
});

test("tool_call gate blocks without reply text", async () => {
  const toolResult = msg({ role: "toolResult", content: text("long output") });
  for (const branch of [[asst(...text("hi"), { type: "toolCall", id: "t" }), toolResult, asst(call)], [asst(...text("hi")), msg({ role: "user", content: "go" }), asst(call)], [asst(...text("  \n"), call)]]) {
    const r = await gate(branch);
    assert.equal(r.block, true);
    assert.match(r.reason, /reply text first/);
  }
});
