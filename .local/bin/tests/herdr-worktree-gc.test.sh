#!/usr/bin/env bash
# Run with: bash .local/bin/tests/herdr-worktree-gc.test.sh
# Fakes herdr and gh on PATH; uses a real git repo with a bare remote and one linked worktree.
set -uo pipefail
bin=$(cd "$(dirname "$0")/.." && pwd)/herdr-worktree-gc
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export PATH="$T/fake:$PATH" T
fail=0

mkdir -p "$T/fake"
cat >"$T/fake/herdr" <<'EOF'
#!/usr/bin/env bash
case "$1 $2" in
  "workspace list") echo '{"result":{"workspaces":[{"workspace_id":"w1","worktree":{"is_linked_worktree":false}}]}}' ;;
  "worktree list")
    wts='{"is_linked_worktree":false,"is_detached":false,"open_workspace_id":"w1","branch":"main","path":"'$T/c/repo'"}'
    [ -d "$T/c/wt" ] && wts+=',{"is_linked_worktree":true,"is_detached":false,"open_workspace_id":"w2","branch":"feat","path":"'$T/c/wt'"}'
    [ -n "${EXTRA_WT:-}" ] && wts+=',{"is_linked_worktree":true,"is_detached":false,"open_workspace_id":null,"branch":"other","path":"/x"}'
    echo '{"result":{"source":{"repo_root":"'$T/c/repo'"},"worktrees":['"$wts"']}}' ;;
  "worktree remove") git -C "$T/c/repo" worktree remove --force "$T/c/wt" ;;
  "pane list") echo '{"result":{"panes":[{"pane_id":"w1:p1","workspace_id":"w1","agent":'"${AGENT:-null}"'},{"pane_id":"w9:p1","workspace_id":"w9","agent":"pi"}]}}' ;;
  "pane process-info") echo '{"result":{"process_info":{"shell_pid":1,"foreground_process_group_id":'"${FG:-1}"'}}}' ;;
  "workspace close") echo "$3" >>"$T/closed" ;;
  *) exit 1 ;;
esac
EOF
# gh pr list ... -q: print "number oid" of a merged PR at the worktree's HEAD, unless NO_PR.
cat >"$T/fake/gh" <<'EOF'
#!/usr/bin/env bash
[ -n "${NO_PR:-}" ] || echo "1 $(cat "$T/head")"
EOF
chmod +x "$T/fake/herdr" "$T/fake/gh"

setup() {
  rm -rf "$T/c" "$T/closed"; mkdir -p "$T/c"
  git init -q --bare "$T/c/origin.git"
  git clone -q "$T/c/origin.git" "$T/c/repo" 2>/dev/null
  git -C "$T/c/repo" commit -q --allow-empty -m init && git -C "$T/c/repo" push -q origin HEAD:main 2>/dev/null
  git -C "$T/c/repo" worktree add -q "$T/c/wt" -b feat
  git -C "$T/c/wt" commit -q --allow-empty -m feat && git -C "$T/c/wt" push -q -u origin feat 2>/dev/null
  git -C "$T/c/wt" rev-parse HEAD >"$T/head"
}
check() { # name want(closed|open) [args...]; env vars set by caller
  local name=$1 want=$2 got=open; shift 2
  out=$("$bin" "$@" 2>&1)
  [ -s "$T/closed" ] && got=closed
  [ "$got" = "$want" ] || { echo "FAIL $name: got $got, want $want"; echo "$out" | sed 's/^/  /'; fail=1; }
}

setup; check "clean" closed
setup; touch "$T/c/repo/f"; check "untracked" open
setup; echo x >"$T/c/repo/f"; git -C "$T/c/repo" add f; check "uncommitted" open
setup; git -C "$T/c/repo" commit -q --allow-empty -m x; check "unpushed" open
setup; git -C "$T/c/repo" branch nopush && git -C "$T/c/repo" commit -q --allow-empty -m x && git -C "$T/c/repo" reset -q --hard HEAD~1 && git -C "$T/c/repo" branch -f nopush HEAD@{1}
check "local branch without upstream" open
setup; AGENT='"pi"' check "idle agent" open
setup; FG=2 check "busy pane" open
setup; EXTRA_WT=1 check "other worktree left" open
setup; NO_PR=1 check "nothing removed" open
setup; out=$("$bin" --dry-run 2>&1)
{ [ ! -s "$T/closed" ] && [ -d "$T/c/wt" ] && grep -q "would close workspace w1" <<<"$out"; } || { echo "FAIL dry-run"; echo "$out"; fail=1; }

[ $fail = 0 ] && echo "ok herdr-worktree-gc"
exit $fail
