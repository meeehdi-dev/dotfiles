# Global agent instructions

## Decisions and authority

- Use your judgment for implementation details and relevant edge cases. Ask when ambiguity materially affects scope, risk, or the intended result.
- In pi, every question to me goes through the `questionnaire` tool, batching related ones into a single call; write the context the questions depend on (the plan, its slices, the findings) as reply text right before the call. This includes a planner's open questions and end-of-reply offers ("Should I…?", "Want me to…?", "Say go and I'll…"); never leave a question in reply text. If I dismiss the questionnaire, stop and wait for my reply.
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

## Jira, Cloudflare, Coolify, Shopify, and Heroku

- Use `acli` for Jira, Confluence, and other Atlassian work. fish sets `ACLI_CONFIG_DIR` per repo (`agent-profile --jira` names the expected account); never run `acli ... auth` or switch accounts. If it says unauthorized or the account looks wrong, stop and ask me.
- Use the `cf` CLI for Cloudflare actions and load the `cf-cli` skill. Use Wrangler only in projects that already have a Wrangler config. If `cf auth whoami` fails, ask me to run `cf auth login`.
- Cloudflare writes (create, update, delete, deploy) need explicit task authority; preview them with `--dry-run` first.
- Use the `coolify` CLI for Coolify work; pass `--context <name>` instead of switching the default (`context use`/`set-default`), and never add, edit, or delete contexts or tokens. If `coolify context verify` fails, stop and ask me.
- Coolify writes (deploy, start/stop/restart, create, update, delete, env changes) need explicit task authority; the CLI has no dry-run, so show me the exact command first. Never pass `--show-sensitive` unless I ask.
- Use the `shopify` CLI for Shopify work (themes, apps, Hydrogen, stores) and `shopify search` / `shopify doc` for shopify.dev docs. Never run `shopify auth` or `shopify store auth`; if it says unauthenticated, stop and ask me.
- Shopify writes (theme push/publish/delete, app deploy/release, `store execute` mutations, bulk operations, store create/delete) need explicit task authority; show me the exact command and target store first.
- Use the `heroku` CLI for Heroku work and always pass `--app <name>` instead of relying on the git remote. Never run `heroku login`, `logout`, or `authorizations:*`, and never print `auth:token`; if `heroku auth:whoami` fails, stop and ask me.
- Heroku writes (deploys/pushes, `config:set/unset`, `ps:scale`, restart, `run`, addons create/destroy, `pg:reset`/`pg:promote`, app create/destroy) need explicit task authority; the CLI has no dry-run, so show me the exact command and target app first. Don't dump `heroku config` values unless I ask.
- Before concluding that access or a permission is missing (`heroku access`, `config:get` forbidden, a CLI 401/403), read the full, unfiltered output (no `head`, `tail` or `grep`), then retry the failing read once. Report a blocker only with the exact command and its full output.

## Subagents

- Planning requests always go to `planner` (after `explorer` when the cause or code location is unknown); never plan inline. Show the plan in chat.
- Building always goes to `builder`, even for a single slice; run builders in parallel when slices touch disjoint files.
- Reviewing always goes to `reviewer`, with the plan or request and the change scope (files or diff base); never review inline.
- Use `explorer` on your own for broad read-only searches (many files, unknown location) instead of reading them in the main context.
- I glue the steps together: don't chain plan → build → review automatically unless I ask. Handle other small tasks (not a plan, build, or review request) directly.

## Communication

- Show relevant file paths clearly.
- Do not create reports or journals unless requested or required by applicable instructions.
