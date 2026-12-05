#!/usr/bin/env bash
# Run with: bash .local/bin/tests/git-creds-check.test.sh
set -uo pipefail
bin=$(cd "$(dirname "$0")/.." && pwd)/git-creds-check
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
# Stub gpg (exit $GPG_RC) and gpg-connect-agent (key cached flag $SSH_CACHED, or no keys when SSH_NONE=1).
mkdir "$T/bin"
printf '#!/bin/sh\nexit ${GPG_RC:-0}\n' >"$T/bin/gpg"
cat >"$T/bin/gpg-connect-agent" <<'S'
#!/bin/sh
[ "${SSH_NONE:-0}" = 1 ] || echo "S KEYINFO GRIP D - - ${SSH_CACHED:-1} P - - -"
echo OK
S
chmod +x "$T/bin/"*
export PATH="$T/bin:$PATH" GIT_CONFIG_GLOBAL=$T/gitconfig
git config --global user.signingkey ABC
fail=0

hook() { # expected-exit command
  local rc; jq -n --arg c "$2" '{tool_input:{command:$c}}' | "$bin" --hook 2>/dev/null; rc=$?
  [ "$rc" = "$1" ] || { echo "FAIL hook '$2' (GPG_RC=${GPG_RC:-0} SSH_CACHED=${SSH_CACHED:-1}): got $rc, want $1"; fail=1; }
}

"$bin" >/dev/null || { echo "FAIL unlocked check"; fail=1; }
GPG_RC=2 "$bin" >/dev/null && { echo "FAIL locked gpg passed"; fail=1; }
SSH_CACHED=- "$bin" >/dev/null && { echo "FAIL uncached ssh passed"; fail=1; }
SSH_NONE=1 "$bin" >/dev/null && { echo "FAIL no ssh keys passed"; fail=1; }

hook 0 'git commit -m x'
export GPG_RC=2
hook 2 'git commit -m x'
hook 2 'git push'
hook 2 'git -C repo commit -qm "fix: y"'
hook 2 'cd x && git add . && git commit -m z'
hook 0 'git status'
hook 0 'git log --oneline'
hook 0 'echo commit'
hook 0 'git-creds-check'
hook 0 ''
echo 'not json' | "$bin" --hook || { echo "FAIL bad stdin blocked"; fail=1; }

[ $fail = 0 ] && echo ok
exit $fail
