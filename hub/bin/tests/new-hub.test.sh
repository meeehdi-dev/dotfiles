#!/usr/bin/env bash
# new-hub checks in temp dirs with a stub agent-profile.
set -euo pipefail
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
T=$(mktemp -d); trap 'rm -rf -- "$T"' EXIT
T=$(cd "$T" && pwd -P)
mkdir -p "$T/hub" "$T/c" "$T/p"
cp "$ROOT/protocol.md" "$ROOT/domain.tmpl.md" "$T/hub/"; : >"$T/hub/hubs"; echo '{}' >"$T/trust.json"
printf '#!/bin/sh\ncase "$1" in */c/*) echo claude-vo2;; */p/*) echo pi;; esac\n' >"$T/ap"; chmod +x "$T/ap"
export HUB_HOME=$T/hub AGENT_PROFILE=$T/ap PI_TRUST=$T/trust.json
NH=$ROOT/bin/new-hub
ok() { local n=$1; shift; "$@" || { echo "FAIL $n" >&2; exit 1; }; echo "ok $n"; }
mkdir -p "$T/c/a" "$T/c/b" "$T/p/x" "$T/u"
printf 'Scope: ~/code/old\nmine\n' >"$T/c/b/CLAUDE.md"
ok 'claude scaffold' "$NH" "$T/c/a" >/dev/null
ok 'pi scaffold warns untrusted' bash -c "'$NH' '$T/p/x' | grep -q WARN"
ok 'claude import first line' test "$(head -n1 "$T/c/a/CLAUDE.md")" = @hub-protocol.md
"$NH" "$T/c/b" >/dev/null
ok 'existing preserved + import' bash -c "test \"\$(head -n1 '$T/c/b/CLAUDE.md')\" = @hub-protocol.md && grep -q '^mine' '$T/c/b/CLAUDE.md'"
ok 'unknown profile errors' bash -c "! '$NH' '$T/u' 2>/dev/null"
ok 'hubs listed' test "$(wc -l <"$T/hub/hubs" | tr -d ' ')" = 3
ok 'check ok' bash -c "'$NH' --check >/dev/null"
echo junk >"$T/c/a/hub-protocol.md"
ok 'corrupt copy FAILs' bash -c "'$NH' --check | grep -q '^FAIL.*c/a'"
ok 'sync fixes' "$NH" --sync >/dev/null
ok 'pi refuses a different APPEND_SYSTEM.md' bash -c "mkdir -p '$T/p/y/.pi' && echo mine >'$T/p/y/.pi/APPEND_SYSTEM.md' && ! '$NH' '$T/p/y' 2>/dev/null && test \"\$(cat '$T/p/y/.pi/APPEND_SYSTEM.md')\" = mine"
mv "$T/hub/hubs" "$T/hub/hubs.bak"
ok 'check fails without hubs file' bash -c "! '$NH' --check 2>/dev/null"
