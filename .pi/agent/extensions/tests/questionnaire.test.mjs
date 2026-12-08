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
  { id: "db", prompt: "Which DB?", options: ["pg", "sqlite"] },
  { id: "name", prompt: "Name?", placeholder: "e.g. app" },
];

test("answers come back as id: answer lines with (i/N) titles", async () => {
  const { calls, done } = run(qs, ["pg", "  demo "]);
  const r = await done;
  assert.equal(r.content[0].text, "db: pg\nname: demo");
  assert.deepEqual(calls.map((c) => c[1]), ["(1/2) Which DB?", "(2/2) Name?"]);
  assert.deepEqual(calls[0][2], ["pg", "sqlite", "Other…"]);
  assert.deepEqual(r.details, { answers: [{ id: "db", answer: "pg", custom: false }, { id: "name", answer: "demo", custom: true }], cancelled: false });
});

test("Other… asks for free text and marks the answer custom", async () => {
  const { calls, done } = run(qs.slice(0, 1), ["Other…", "mysql"]);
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

test("empty answers become (no answer)", async () => {
  const r = await run(qs.slice(1), ["  "]).done;
  assert.equal(r.content[0].text, "name: (no answer)");
});

test("cancel at q2 returns earlier answers and a cancel message", async () => {
  const r = await run(qs, ["pg", undefined]).done;
  assert.equal(r.details.cancelled, true);
  assert.match(r.content[0].text, /^User cancelled at question "name" \(2\/2\)\. Answers so far:\ndb: pg\. Do not assume/);
});

test("no UI or pre-aborted signal throws", async () => {
  await assert.rejects(run(qs, [], { hasUI: false }).done, /interactive UI/);
  await assert.rejects(run(qs, [undefined], { signal: AbortSignal.abort() }).done, /Aborted/);
});
