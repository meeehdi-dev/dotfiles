import assert from "node:assert/strict";
import { test } from "node:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const install = join(homedir(), ".pi/agent/install");
const piRoot = process.env.PI_TEST_PACKAGE_ROOT ?? join(install, "releases", readFileSync(join(install, "current-version"), "utf8").trim(), "node_modules/@earendil-works/pi-coding-agent");
const { loadExtensions, createExtensionRuntime } = await import(pathToFileURL(join(piRoot, "dist/core/extensions/loader.js")));
const { createEventBus } = await import(pathToFileURL(join(piRoot, "dist/core/event-bus.js")));
const path = fileURLToPath(new URL("../git-creds-guard.ts", import.meta.url));
const loaded = await loadExtensions([path], process.cwd(), createEventBus(), createExtensionRuntime());
assert.deepEqual(loaded.errors, []);
const [handler] = loaded.extensions[0].handlers.get("tool_call");
const call = (command, toolName = "bash") => handler({ type: "tool_call", toolName, input: { command } }, {});

// Stub script under a fake HOME: exits with the code in $HOME/rc and logs each call.
async function stub(t, rc) {
  const home = await mkdtemp(join(tmpdir(), "pi-creds-test-"));
  const prev = process.env.HOME;
  t.after(async () => { process.env.HOME = prev; await rm(home, { recursive: true, force: true }); });
  process.env.HOME = home;
  if (rc === undefined) return home;
  await mkdir(join(home, ".local/bin"), { recursive: true });
  await writeFile(join(home, ".local/bin/git-creds-check"), `#!/bin/sh\ncat >> "$HOME/calls"\necho locked >&2\nexit ${rc}\n`);
  await chmod(join(home, ".local/bin/git-creds-check"), 0o755);
  return home;
}

test("exit 2 blocks with the script's message", async (t) => {
  const home = await stub(t, 2);
  assert.deepEqual(await call("git commit -m x"), { block: true, reason: "locked" });
  assert.match(readFileSync(join(home, "calls"), "utf8"), /"command":"git commit -m x"/);
});

test("other exits, a missing script, and non-git or non-bash calls pass", async (t) => {
  const home = await stub(t, 1);
  assert.equal(await call("git commit -m x"), undefined);
  assert.equal(await call("ls"), undefined);
  assert.equal(await call("git commit", "read"), undefined);
  assert.equal(readFileSync(join(home, "calls"), "utf8").match(/tool_input/g).length, 1);
});

test("missing script does not block", async (t) => {
  await stub(t);
  assert.equal(await call("git push"), undefined);
});
