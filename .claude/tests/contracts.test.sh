#!/usr/bin/env bash
# Agent/instruction and installer integration checks in disposable config dirs; no real-profile install.
set -euo pipefail
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
T=$(mktemp -d)
trap 'rm -rf -- "$T"' EXIT
check() { local name=$1; shift; "$@" || { echo "FAIL $name" >&2; exit 1; }; echo "ok $name"; }
for entry in explorer:sonnet:medium planner:opus:high builder:sonnet:high reviewer:opus:high; do
  IFS=: read -r agent model effort <<<"$entry"
  check "$agent model" grep -qx "model: $model" "$ROOT/agents/$agent.md"
  check "$agent effort" grep -qx "effort: $effort" "$ROOT/agents/$agent.md"
done
for agent in explorer planner reviewer; do
  check "$agent read-only" grep -qx 'disallowedTools: Edit, Write, NotebookEdit, Agent' "$ROOT/agents/$agent.md"
done
check 'approval gate before build' grep -q 'never build before I approve' "$ROOT/CLAUDE.md"
check 'stops before commit' grep -q 'stop before commit' "$ROOT/CLAUDE.md"
check 'CLAUDE.md points to cli-safety skill' grep -q 'cli-safety' "$ROOT/CLAUDE.md"
for phrase in '--show-sensitive' 'auth:token' '--context <name>' 'store execute'; do
  check "cli-safety skill has $phrase" grep -qF -- "$phrase" "$ROOT/../.agents/skills/cli-safety/SKILL.md"
done
check 'retro skill exists' grep -qx 'name: retro' "$ROOT/../.agents/skills/retro/SKILL.md"
if grep -q 'disable-model-invocation' "$ROOT/../.agents/skills/retro/SKILL.md"; then
  echo 'FAIL retro skill must stay model-invocable' >&2; exit 1
fi
if grep -En '/work|wf-|workflow phase|rules\.md' "$ROOT/CLAUDE.md" "$ROOT"/agents/*.md; then
  echo 'FAIL stale /work workflow references' >&2; exit 1
fi

mkdir "$T/config" "$T/fresh"
hook='{"matcher":"Skill|Agent","hooks":[{"type":"command","command":"bash ~/.claude/workflow/phase-hook.sh"}]}'
prompt_hook='{"hooks":[{"type":"command","command":"bash ~/.claude/workflow/phase-hook.sh"}]}'
custom='{"matcher":"Bash","hooks":[{"type":"command","command":"echo custom"}]}'
creds='{"matcher":"Bash","hooks":[{"type":"command","command":"~/.local/bin/git-creds-check --hook"}]}'
# A user-modified group containing our old command must not be rewritten or removed.
mixed='{"matcher":"Skill|Agent","hooks":[{"type":"command","command":"bash ~/.claude/workflow/phase-hook.sh"},{"type":"command","command":"echo custom"}]}'
jq -n --argjson h "$hook" --argjson ph "$prompt_hook" --argjson c "$custom" --argjson m "$mixed" --argjson g "$creds" \
  '{worktree:{baseRef:"custom"},unrelated:true,statusLine:{type:"command",command:"bash ~/.claude/workflow/statusline.sh"},hooks:{PreToolUse:[$h,$c,$g,$m],UserPromptSubmit:[$ph],Stop:[$c]}}' > "$T/config/settings.json"
# link.sh writes only into the explicitly supplied disposable fixture dirs.
bash "$ROOT/link.sh" "$T/config" "$T/fresh" > "$T/install-output"
check 'existing worktree preference and unrelated settings preserved' jq -e '.worktree.baseRef == "custom" and .unrelated == true' "$T/config/settings.json"
check 'only exact old hook registrations removed' jq -e --argjson c "$custom" --argjson m "$mixed" \
  '.hooks.PreToolUse == [$c,$m] and .hooks.UserPromptSubmit == [] and .hooks.Stop == [$c]' "$T/config/settings.json"
check 'fresh settings have no hooks and no worktree preference' jq -e \
  '(has("worktree") | not) and (has("hooks") | not)' "$T/fresh/settings.json"
check 'old statusline removed' jq -e 'has("statusLine") | not' "$T/config/settings.json"
check 'no statusline installed' jq -e 'has("statusLine") | not' "$T/fresh/settings.json"
cp "$T/config/settings.json" "$T/before"
bash "$ROOT/link.sh" "$T/config" > "$T/repeat-output"
check 'installer remains idempotent' cmp "$T/before" "$T/config/settings.json"
check 'ponytail extras turned off' jq -e '.skillOverrides["ponytail:ponytail-audit"] == "off"' "$T/fresh/settings.json"
check 'claude.ai connectors disabled' jq -e '.disableClaudeAiConnectors == true' "$T/fresh/settings.json"

# Skills pi reads from ~/.agents/skills are shared by link; a missing one is skipped.
mkdir -p "$T/home/.agents/skills/gh" "$T/shared"
HOME="$T/home" bash "$ROOT/link.sh" "$T/shared" > /dev/null
check 'shared skill linked' test "$(readlink "$T/shared/skills/gh")" = ../../home/.agents/skills/gh
check 'missing shared skill skipped' test ! -e "$T/shared/skills/godot"

# Preserve fail-closed handling of settings conflicts and invalid input.
mkdir "$T/conflict" "$T/invalid"
printf '%s\n' '{"enabledPlugins":{"ponytail@ponytail":false}}' > "$T/conflict/settings.json"
printf '%s\n' 'not json' > "$T/invalid/settings.json"
cp "$T/conflict/settings.json" "$T/conflict-before"
cp "$T/invalid/settings.json" "$T/invalid-before"
if bash "$ROOT/link.sh" "$T/conflict" "$T/invalid" > "$T/conflict-output"; then echo 'FAIL invalid/conflicting settings accepted' >&2; exit 1; fi
check 'conflicting settings unchanged' cmp "$T/conflict-before" "$T/conflict/settings.json"
check 'invalid settings unchanged' cmp "$T/invalid-before" "$T/invalid/settings.json"
check 'conflicting profile not linked' test ! -e "$T/conflict/CLAUDE.md"
check 'invalid profile not linked' test ! -e "$T/invalid/CLAUDE.md"

# Retired /work links whose source is gone are removed; unrelated links stay.
mkdir -p "$T/retired/skills" "$T/retired/agents"
ln -s "$ROOT/skills/work" "$T/retired/skills/work"
ln -s "$ROOT/agents/wf-builder.md" "$T/retired/agents/wf-builder.md"
ln -s /nonexistent/elsewhere "$T/retired/skills/other"
ln -s "$ROOT/workflow" "$T/retired/workflow"
bash "$ROOT/link.sh" "$T/retired" > /dev/null
check 'retired skill link removed' test ! -L "$T/retired/skills/work"
check 'retired agent link removed' test ! -L "$T/retired/agents/wf-builder.md"
check 'retired workflow link removed' test ! -L "$T/retired/workflow"
check 'unrelated dangling link kept' test -L "$T/retired/skills/other"
check 'new agents linked' test -e "$T/retired/agents/planner.md"

# The retired rules/agents.md link is removed; pi's AGENTS.md is the shared CLAUDE.md.
mkdir -p "$T/rules-old/rules"
ln -s "$ROOT/rules/agents.md" "$T/rules-old/rules/agents.md"
bash "$ROOT/link.sh" "$T/rules-old" > /dev/null
check 'retired rules link removed' test ! -L "$T/rules-old/rules/agents.md"
check 'pi AGENTS.md links CLAUDE.md' test "$(readlink "$ROOT/../.pi/agent/AGENTS.md")" = ../../.claude/CLAUDE.md
for agent in builder explorer planner reviewer; do
  check "pi $agent agent symlinks Claude file" test "$(readlink "$ROOT/../.pi/agent/agents/$agent.md")" = "../../../.claude/agents/$agent.md"
  check "pi $agent agent resolves" test "$(cd -P "$ROOT/../.pi/agent/agents" && readlink -f $agent.md)" = "$(cd -P "$ROOT/agents" && pwd)/$agent.md"
done
echo 'all contracts passed'
