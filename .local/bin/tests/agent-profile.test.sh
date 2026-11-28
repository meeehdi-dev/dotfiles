#!/usr/bin/env bash
# Run with: bash .local/bin/tests/agent-profile.test.sh
set -uo pipefail
bin=$(cd "$(dirname "$0")/.." && pwd)/agent-profile
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
export AGENT_PROFILE_CODE=$T/code GIT_CONFIG_GLOBAL=/dev/null
fail=0

repo() { mkdir -p "$1" && git -C "$1" init -q && git -C "$1" -c user.name=t -c user.email=t@t commit -q --allow-empty -m init; }
check() { # expected-profile expected-jira dir
  local p j; p=$("$bin" "$3"); j=$("$bin" --jira "$3")
  [ "$p" = "$1" ] && [ "$j" = "$2" ] || { echo "FAIL $3: got '$p'/'$j', want '$1'/'$2'"; fail=1; }
}

repo "$T/code/vo2/diptyque/shopify"
repo "$T/code/vo2/lvmh/hld-x"
repo "$T/code/vo2/lv/essentials-back"
repo "$T/code/vo2/monthly-tech"
repo "$T/code/spk"
repo "$T/elsewhere/repo"
mkdir -p "$T/code/vo2/lvmh/hld-x/application/backend" "$T/wt"
git -C "$T/code/vo2/diptyque/shopify" worktree add -q "$T/wt/shopify-feat" -b feat
git -C "$T/code/vo2/lvmh/hld-x" worktree add -q "$T/wt/hld-feat" -b feat

check claude-vo2 diptyque "$T/code/vo2/diptyque/shopify"
check claude-vo2 diptyque "$T/wt/shopify-feat"
check claude-lvmh lvmh "$T/code/vo2/lvmh/hld-x/application/backend"
check claude-lvmh lvmh "$T/wt/hld-feat"
check claude-lvmh lvmh "$T/code/vo2/lv/essentials-back"
check claude-vo2 vo2 "$T/code/vo2/monthly-tech"
check claude-vo2 vo2 "$T/code/vo2"
check pi "" "$T/code/spk"
check pi "" "$T/code"
check "" "" "$T/elsewhere/repo"
check "" "" "$T/does-not-exist"

[ $fail = 0 ] && echo "ok agent-profile"
exit $fail
