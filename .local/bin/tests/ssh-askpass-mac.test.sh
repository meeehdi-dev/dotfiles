#!/usr/bin/env bash
# Run with: bash .local/bin/tests/ssh-askpass-mac.test.sh
set -uo pipefail
bin=$(cd "$(dirname "$0")/.." && pwd)/ssh-askpass-mac
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
unset SSH_ASKPASS_PROMPT
export SSH_ASKPASS_PINENTRY=$T/pinentry T PINENTRY_USER_DATA=USE_CURSES=1
fail=0

# Fake pinentry: records that it ran, what it got, and replays the reply to GETPIN.
cat >"$T/pinentry" <<'FAKE'
#!/usr/bin/env bash
: >"$T/ran"
[ -z "${PINENTRY_USER_DATA+x}" ] || : >"$T/user-data"
echo "OK Pleased to meet you"
while IFS= read -r line; do
  printf '%s\n' "$line" >>"$T/stdin"
  case $line in
    GETPIN) cat "$T/reply" ;;
    BYE) echo "OK closing connection" ;;
    *) echo OK ;;
  esac
done
FAKE
chmod +x "$T/pinentry"

prompt="Enter passphrase for key '/Users/x/.ssh/id_ed25519': "
run() { # prompt; sets $status, leaves stdout in $T/out
  rm -f "$T/ran" "$T/stdin" "$T/user-data"
  "$bin" "$1" >"$T/out" 2>"$T/err"; status=$?
}
bad() { echo "FAIL $1"; fail=1; }

passes() { # name, expected passphrase, reply lines...
  local name=$1 want=$2; shift 2
  printf '%s\n' "$@" >"$T/reply"
  run "$prompt"
  printf '%s\n' "$want" >"$T/want"
  [ $status = 0 ] && cmp -s "$T/out" "$T/want" || bad "$name: status $status, got '$(cat "$T/out")'"
  [ ! -e "$T/user-data" ] || bad "$name: PINENTRY_USER_DATA reached pinentry"
}
fails() { # name, reply lines...
  local name=$1; shift
  printf '%s\n' "$@" >"$T/reply"
  run "$prompt"
  [ $status != 0 ] && [ -e "$T/ran" ] && [ ! -s "$T/out" ] || bad "$name: status $status, got '$(cat "$T/out")'"
}
refused() { # prompt
  printf 'D secret\nOK\n' >"$T/reply"
  run "$1"
  [ $status != 0 ] && [ ! -e "$T/ran" ] && [ ! -s "$T/out" ] || bad "not refused: $1"
}

passes plain 'hunter2' 'D hunter2' OK
passes percent '100%25 %41' 'D 100%2525 %2541' OK
passes backslash 'a\b\n\x41\\c\' 'D a\b\n\x41\\c\' OK
passes spaces '  two words  ' 'D   two words  ' OK
passes non-ascii 'pässwörd-日本' 'D pässwörd-日本' OK
passes newlines-encoded $'a\rb\nc' 'D a%0Db%0Ac' OK
passes split-data 'abcdef' 'D abc' 'D def' OK
passes status-line 'pw' 'S PASSWORD_FROM_CACHE' 'D pw' OK

fails cancel 'ERR 83886179 Operation cancelled <Pinentry>'
fails error-after-data 'D pw' 'ERR 83886179 Operation cancelled <Pinentry>'
fails empty-no-data OK
fails empty-data 'D ' OK

# Description is percent-encoded onto a single line.
printf 'D pw\nOK\n' >"$T/reply"
run $'Enter passphrase for /k/100%\r\nx: '
grep -qxF 'SETDESC Enter passphrase for /k/100%25%0D%0Ax: ' "$T/stdin" || bad "SETDESC: $(cat "$T/stdin")"

printf 'D pw\nOK\n' >"$T/reply"
run 'Bad passphrase, try again for /Users/x/.ssh/id_ed25519: '
[ $status = 0 ] && [ "$(cat "$T/out")" = pw ] || bad "retry prompt refused"

refused "The authenticity of host 'github.com (140.82.121.3)' can't be established.
ED25519 key fingerprint is SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU.
Are you sure you want to continue connecting (yes/no/[fingerprint])? "
refused "Username for 'https://github.com': "
refused "Password for 'https://me@github.com': "
refused "git@github.com's password: "
refused "(me@host) Enter passphrase for x: "
refused 'Enter passphrase for "/Users/x/.ssh/id_ed25519" (empty for no passphrase): '
refused ''
for kind in confirm none ''; do
  export SSH_ASKPASS_PROMPT=$kind
  refused "$prompt"
done
unset SSH_ASKPASS_PROMPT

# Inherited xtrace/allexport must not leak the passphrase.
printf 'D s3cret\nOK\n' >"$T/reply"
env SHELLOPTS=xtrace:allexport "$bin" "$prompt" >"$T/out" 2>"$T/err"
[ "$(cat "$T/out")" = s3cret ] && ! grep -q s3cret "$T/err" || bad "xtrace leaks"

[ $fail = 0 ] && echo "ok ssh-askpass-mac"
exit $fail
