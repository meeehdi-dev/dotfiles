---
name: cli-safety
description: Safety rules for external service CLIs. Use before running or planning any command with Jira/Confluence/Atlassian (acli), Cloudflare (cf, Wrangler), Coolify (coolify), Shopify CLI (shopify), or Heroku (heroku) - auth handling, scoping, and which writes need explicit authority.
---

# CLI safety

- Use `acli` for Jira, Confluence, and other Atlassian work. fish sets `ACLI_CONFIG_DIR` per repo (`agent-profile --jira` names the expected account); never run `acli ... auth` or switch accounts. If it says unauthorized or the account looks wrong, stop and ask me.
- Use the `cf` CLI for Cloudflare actions and load the `cf-cli` skill. Use Wrangler only in projects that already have a Wrangler config. If `cf auth whoami` fails, ask me to run `cf auth login`.
- Cloudflare writes (create, update, delete, deploy) need explicit task authority; preview them with `--dry-run` first.
- Use the `coolify` CLI for Coolify work; pass `--context <name>` instead of switching the default (`context use`/`set-default`), and never add, edit, or delete contexts or tokens. If `coolify context verify` fails, stop and ask me.
- Coolify writes (deploy, start/stop/restart, create, update, delete, env changes) need explicit task authority; the CLI has no dry-run, so show me the exact command first. Never pass `--show-sensitive` unless I ask.
- Use the `shopify` CLI for Shopify work (themes, apps, Hydrogen, stores) and `shopify search` / `shopify doc` for shopify.dev docs. Never run `shopify auth` or `shopify store auth`; if it says unauthenticated, stop and ask me.
- Shopify writes (theme push/publish/delete, app deploy/release, `store execute` mutations, bulk operations, store create/delete) need explicit task authority; show me the exact command and target store first.
- Use the `heroku` CLI for Heroku work and always pass `--app <name>` instead of relying on the git remote. Never run `heroku login`, `logout`, or `authorizations:*`, and never print `auth:token`; if `heroku auth:whoami` fails, stop and ask me.
- Heroku writes (deploys/pushes, `config:set/unset`, `ps:scale`, restart, `run`, addons create/destroy, `pg:reset`/`pg:promote`, app create/destroy) need explicit task authority; the CLI has no dry-run, so show me the exact command and target app first. Don't dump `heroku config` values unless I ask.
