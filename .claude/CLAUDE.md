# Global agent instructions

## Decisions and authority

- Use your judgment for implementation details and relevant edge cases. Ask when ambiguity materially affects scope, risk, or the intended result.
- In pi, every question to me goes through the `questionnaire` tool, batching related ones into a single call; put the context the questions depend on in its `message` field. This includes a planner's open questions and end-of-reply offers ("Should I…?", "Want me to…?", "Say go and I'll…"); never leave a question in reply text. If I dismiss the questionnaire, stop and wait for my reply.
- Preserve unrelated user work and existing safety protections.
- Require explicit task authority for new dependencies, installs, lockfile/snapshot updates, migrations, deployment, and destructive actions. Ask when authority is unclear.

## System commands

- Before running a command that changes OS or machine state (`tccutil`, `defaults`, `launchctl`, `lsregister`, `security`, `codesign`, `pmset`, `diskutil`, `systemsetup`, package managers, `rm -rf` outside the repo, and similar), read its docs first (`man`, `--help`, or official docs) and confirm exactly what it affects, especially defaults when an argument is omitted.
- Never run such a command to probe its syntax or behavior. Probe with read-only forms (`--help`, `man`, dry-run, list/print subcommands) only. A failing pipe or `head` does not stop the command.
- Always scope these commands explicitly (bundle id, path, service, domain); never use global or catch-all forms (e.g. `tccutil reset All`, `defaults delete <domain>` without a key) unless I ask for exactly that.
- Show me the exact command and its scope before running anything that resets, deletes, or overwrites system or user settings, and wait for approval.

## Testing and verification

- Do not write or run end-to-end (E2E) tests unless explicitly requested. General implementation, coverage, or verification requests do not authorize E2E tests.
- Run relevant, safe tests, typechecks, and non-fixing lint automatically within the task's limits. Inspect unfamiliar scripts first for E2E tests and side effects.
- Never weaken tests to get a pass. Report actual check results, distinguishing new failures from pre-existing or environmental problems.

## Git

- Git is read-only unless explicitly authorized. Authority to change code does not authorize publishing, worktree cleanup, or rewriting history.
- Use the `gh` CLI when possible for GitHub operations.
- Use Conventional Commits for commit messages.
- Never add `Co-Authored-By` or other AI attribution trailers/lines to commit messages or PR descriptions.
- A hook runs `git-creds-check` before every `git commit`/`git push` and blocks it while GPG or SSH is locked. When it blocks, stop and ask me to unlock them; never work around it (a GPG prompt hangs the session).

## External service CLIs

- Before running `acli`, `cf`/`wrangler`, `coolify`, `shopify`, or `heroku`, load the `cli-safety` skill. Never run their login/logout/token/account-switch commands; writes need explicit task authority, with the exact command and target shown first.
- Before concluding that access or a permission is missing (`heroku access`, `config:get` forbidden, a CLI 401/403), read the full, unfiltered output (no `head`, `tail` or `grep`), then retry the failing read once. Report a blocker only with the exact command and its full output.

## Subagents

- Planning requests go to `planner` (after `explorer` when the cause or code location is unknown); never plan inline. Show the plan and ask for approval; never build before I approve.
- After I approve a plan, run without asking: `builder` per slice (parallel when files are disjoint) → `reviewer` (plan + change scope) → `builder` fixes all confirmed findings → one re-review → run the repo's full checks yourself (no E2E) → stop before commit with a summary (incl. non-blocking leftovers) and ask for commit approval.
- Bring back to me instead of looping: findings the builder disputes, and blocking findings left after the re-review.
- Building, reviewing and planning always go to their subagent, never inline. A standalone build or review request runs just that step.
- Use `explorer` on your own for broad read-only searches (many files, unknown location) instead of reading them in the main context. Handle other small tasks directly.

## Communication

- Show relevant file paths clearly.
- Do not create reports or journals unless requested or required by applicable instructions.
