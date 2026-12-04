import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// Must match [worktrees] directory in ~/.config/herdr/config.toml.
const WORKTREES_DIR = join(homedir(), ".herdr", "worktrees");
// Absolute path: this file is symlinked into ~/.pi/agent/extensions, so a relative import would resolve from there.
const HUB = pathToFileURL(join(homedir(), "code/dotfiles/hub/bin/hub-dispatch.mjs")).href;

type Workspace = { workspace_id: string; label: string; worktree?: { repo_name: string; repo_root: string; is_linked_worktree: boolean } };

// The fork is taken mid-tool-call; providers reject a trailing tool call without a result, so close it out.
export async function forkableCopy(session: string, note: string): Promise<string> {
  const text = (await readFile(session, "utf8")).trimEnd();
  const entries = text.split("\n").map((line) => JSON.parse(line));
  const done = new Set<string>();
  let calls: { id: string; name: string }[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const message = entries[i].type === "message" ? entries[i].message : undefined;
    if (message?.role === "toolResult") done.add(message.toolCallId);
    else if (message?.role === "assistant") {
      calls = (message.content ?? []).filter((c: { type: string; id: string }) => c.type === "toolCall" && !done.has(c.id));
      break;
    } else if (message) break;
  }
  let parentId = entries.at(-1).id;
  const extra = calls.map((call: { id: string; name: string }) => {
    const id = randomBytes(4).toString("hex");
    const entry = { type: "message", id, parentId, timestamp: new Date().toISOString(), message: {
      role: "toolResult", toolCallId: call.id, toolName: call.name, isError: false, timestamp: Date.now(),
      content: [{ type: "text", text: call.name === "spawn_worktree" ? note : "Not run in this fork." }] } };
    parentId = id;
    return JSON.stringify(entry);
  });
  const copy = join(await mkdtemp(join(tmpdir(), "spawn-worktree-")), "session.jsonl");
  await writeFile(copy, [text, ...extra].join("\n") + "\n", { mode: 0o600 });
  return copy;
}

export default function (pi: ExtensionAPI) {
  pi.on("project_trust", async (event) =>
    event.cwd.startsWith(WORKTREES_DIR + sep) ? { trusted: "yes", remember: true } : { trusted: "undecided" });

  // Tools can't replace the session; once the hub settles after a spawn, start a fresh one via a command.
  let resetHub = false;
  pi.registerCommand("spawn-worktree-reset", {
    description: "Start a new hub session after spawning worktrees",
    handler: async (_args, ctx) => { await ctx.newSession(); },
  });
  pi.on("agent_settled", () => {
    if (!resetHub) return;
    resetHub = false;
    pi.sendUserMessage("/spawn-worktree-reset", { expandPromptTemplates: true });
  });

  pi.registerTool({
    name: "spawn_worktree",
    label: "Spawn Worktree",
    description: "Create a herdr git worktree from a herdr workspace, copy env files, run pnpm install, and start either a pi agent on a fork of the current session, or Claude Code on the chosen account (no fork), kicked off with the given prompt. Returns immediately after the kickoff is sent.",
    promptSnippet: "Create a herdr worktree and start a pi (forked) or Claude Code agent in it on a task",
    promptGuidelines: [
      "Use spawn_worktree when the user wants a task carried out in a separate worktree. Pass the source workspace by its herdr label or repo name (no lookup needed), a conventional branch name like feat/<ticket>-<slug>, and a kickoff that states the plan; call it once per repo for multi-repo tasks.",
      "spawn_worktree picks the account from the repo (agent-profile) when `agent` is omitted, and fails if the repo has no known account; then ask the user. Pass `agent` only to override. When the agent is not pi the new agent sees only the kickoff, so write it self-contained: goal, plan, relevant files, decisions made, constraints.",
    ],
    parameters: Type.Object({
      workspace: Type.String({ description: "Source workspace: herdr label, repo name, or ID of the main checkout (e.g. rearview, spk)" }),
      branch: Type.String({ minLength: 1, description: "Branch name to create, e.g. feat/jda-858-siren-check" }),
      agent: Type.Optional(StringEnum(["pi", "claude-personal", "claude-vo2", "claude-lvmh"] as const, {
        description: "Override the agent. Omit to use the repo's account (agent-profile): pi for personal repos, claude-vo2 for Diptyque/VO2, claude-lvmh for LVMH/LV. pi = forked pi session; claude-* = fresh Claude Code, no fork.",
      })),
      label: Type.Optional(Type.String({ description: "Short herdr workspace label" })),
      kickoff: Type.String({ minLength: 1, description: "First prompt for the new agent: the plan and where to start. For claude-* (no fork) it must be self-contained: goal, plan, relevant files, decisions, constraints" }),
    }),
    async execute(_id, { workspace, branch, agent: requested, label, kickoff }, signal, onUpdate, ctx) {
      if (process.env.HERDR_ENV !== "1") throw new Error("spawn_worktree requires running inside herdr");
      const progress = (text: string) => onUpdate?.({ content: [{ type: "text", text }], details: undefined });

      const { herdr, resolveWorkspace, profileFor, runCmd } = await import(HUB);
      const workspaces: Workspace[] = (await herdr(["workspace", "list"], signal)).result.workspaces;
      const source = resolveWorkspace(workspaces, workspace);
      const agent = requested ?? await profileFor(workspaces.find((w) => w.workspace_id === source)?.worktree?.repo_root, signal);
      if (!agent) throw new Error(`No known account for workspace "${workspace}"; ask the user which agent to use and pass \`agent\`.`);
      const session = ctx.sessionManager.getSessionFile();
      if (agent === "pi" && !session) throw new Error("spawn_worktree requires a persisted session to fork");
      const title = label || branch;
      const fork = agent === "pi"
        ? await forkableCopy(session!, `Worktree ready on branch ${branch}. You are now the agent running in this worktree (your cwd); continue from the next message.`)
        : undefined;
      let run;
      try {
        run = await runCmd({ repo: source, worktree: branch, label: title, kickoff, agent, focus: true, progress,
          piArgs: fork ? ["--fork", fork] : [] }, signal);
      } finally {
        if (fork) await rm(dirname(fork), { recursive: true, force: true }); // pi copied it into its own session store
      }
      if (!pi.getSessionName()) pi.setSessionName(`${run.repoName}: ${title}`);
      resetHub = true;

      return {
        content: [{ type: "text", text: `Spawned ${agent} agent in workspace ${run.workspaceId} (pane ${run.pane}) at ${run.path}.\n${run.notes.join("\n")}` }],
        details: undefined,
      };
    },
  });
}
