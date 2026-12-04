---
name: hub
description: Create or maintain agent hubs. Use when asked to create, set up, or turn a folder into a new hub (agent), add a repo to a hub, check or sync hubs, or update the hub protocol.
---

A hub is a folder with no repo of its own: its agent answers questions and dispatches work to agents in the repos under its Scope (via `hub-dispatch`).

## New hub

1. `agent-profile <dir>`. If empty, stop and ask the user which account applies, and to add the path to `agent-profile`.
2. `new-hub <dir>` (scaffolds the protocol, CLAUDE.md or AGENTS.md, and registers the hub).
3. Fill the domain section of the hub's CLAUDE.md (Claude) or AGENTS.md (pi): the `Scope:` line, the clones table (list the folder's git clones; read each README/CLAUDE.md header), the Jira key (`agent-profile --jira <dir>`), and conventions. Ask the user for gaps.
4. If no herdr workspace has cwd `<dir>`: `herdr workspace create --cwd <dir> --label <name> --no-focus`.
5. pi hub: remind the user to trust the folder (`new-hub` warns when it is not in trust.json).
6. `new-hub --check`; report the result.

## Add a repo to a hub

Add a row to the clones table in the hub's instruction file (and extend `Scope:` if needed).

## Protocol edits

Edit `~/code/dotfiles/hub/protocol.md`, then `new-hub --sync` (re-copies to Claude hubs, then checks).
