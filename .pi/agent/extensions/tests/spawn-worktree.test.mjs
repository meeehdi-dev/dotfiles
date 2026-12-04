import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const install = join(homedir(), ".pi/agent/install");
const piRoot = process.env.PI_TEST_PACKAGE_ROOT ?? join(install, "releases", readFileSync(join(install, "current-version"), "utf8").trim(), "node_modules/@earendil-works/pi-coding-agent");
const piRequire = createRequire(join(piRoot, "package.json"));
const jiti = piRequire("jiti").createJiti(import.meta.url, { alias: {
  "@earendil-works/pi-coding-agent": join(piRoot, "dist/index.js"),
  "@earendil-works/pi-ai": join(piRoot, "../pi-ai/dist/index.js"),
  typebox: piRequire.resolve("typebox"),
} });
const mod = await jiti.import(new URL("../spawn-worktree.ts", import.meta.url).pathname);

test("forkableCopy closes dangling tool calls of the last assistant message", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spawn-wt-sess-"));
  const session = join(dir, "s.jsonl");
  const lines = [
    { type: "session", id: "s" },
    { type: "message", id: "a1", message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash" }, { type: "toolCall", id: "t2", name: "spawn_worktree" }] } },
    { type: "message", id: "r1", parentId: "a1", message: { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [] } },
  ];
  writeFileSync(session, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  try {
    const copy = await mod.forkableCopy(session, "ready");
    const out = readFileSync(copy, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(out.length, 4);
    assert.equal(out[3].parentId, "r1");
    assert.equal(out[3].message.toolCallId, "t2");
    assert.equal(out[3].message.content[0].text, "ready");
    rmSync(join(copy, ".."), { recursive: true });
    // Nothing dangling: copy is unchanged.
    writeFileSync(session, lines.slice(0, 1).map((l) => JSON.stringify(l)).join("\n") + "\n");
    const clean = await mod.forkableCopy(session, "ready");
    assert.equal(readFileSync(clean, "utf8").trim().split("\n").length, 1);
    rmSync(join(clean, ".."), { recursive: true });
  } finally { rmSync(dir, { recursive: true }); }
});
