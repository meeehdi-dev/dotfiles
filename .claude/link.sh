#!/usr/bin/env bash
# Install the shared Claude setup into Claude config dirs. Idempotent: a second run changes nothing.
# - Links CLAUDE.md, agents/*.md (relative
#   links, like stow), plus skills/gh, herdr, cli-safety, godot from ~/.agents/skills (shared with pi). Never replaces a real file or folder, or a symlink pointing elsewhere (even dangling).
# - Removes dangling symlinks in skills/, agents/, rules/ and the retired workflow/ link whose chain ends inside dotfiles.
# - Merges the git-creds-check PreToolUse hook (Bash), the ponytail marketplace and enabledPlugins into settings.json with jq,
#   removing only the exact obsolete phase-hook and statusLine registrations. Other keys are kept; writes only on change.
#   A key the user set differently, or invalid JSON, skips that whole config dir.
# - Deep-merges settings.base.json (shared settings) into settings.json; a key the dir already has wins.
# - Per-account layer: settings.<acct>.json (acct = lvmh, vo2; none for ~/.claude) is deep-merged over the base first.
#   enabledPlugins does not download: on a fresh machine run `CLAUDE_CONFIG_DIR=~/.claude-vo2 claude plugin install shopify-ai-toolkit@claude-plugins-official`.
# - Hides the ponytail band above the prompt: writes .ponytail-band=off when missing
#   (an existing value is kept; `/ponytail band` toggles it).
# Usage: link.sh [config dirs…]   (default: ~/.claude ~/.claude-lvmh ~/.claude-vo2)
set -u
[ $# -gt 0 ] || set -- "$HOME/.claude" "$HOME/.claude-lvmh" "$HOME/.claude-vo2"
status=0

# rel <target> <dir>: target relative to dir (both canonical, absolute)
rel() {
  local t=$1 d=$2 up=""
  while [ "${t#"$d"/}" = "$t" ]; do d=${d%/*}; up="../$up"; done
  printf '%s%s\n' "$up" "${t#"$d"/}"
}

# follow <path>: end of its symlink chain (not canonical)
follow() {
  local p=$1 t n=0
  while [ -L "$p" ] && [ $n -lt 20 ]; do
    t=$(readlink "$p"); case $t in /*) ;; *) t="$(dirname "$p")/$t" ;; esac
    p=$t n=$((n + 1))
  done
  printf '%s\n' "$p"
}

# Resolve physically, even when run through a stowed link (~/.claude/link.sh).
src="$(cd -P "$(dirname "$(follow "${BASH_SOURCE[0]}")")" && pwd -P)"

# canon <path>: canonical path of an existing file or folder, following symlinks
canon() {
  local p; p=$(follow "$1")
  if [ -d "$p" ]; then (cd "$p" && pwd -P)
  else printf '%s/%s\n' "$(cd "$(dirname "$p")" && pwd -P)" "$(basename "$p")"; fi
}

# stale <link>: a dangling symlink whose chain ends inside $src
stale() {
  local d
  [ -L "$1" ] && [ ! -e "$1" ] || return 1
  # The target's folder may be gone too (retired skills/): check its nearest existing ancestor.
  d=$(dirname "$(follow "$1")")
  while [ ! -d "$d" ] && [ "$d" != / ] && [ "$d" != . ]; do d=$(dirname "$d"); done
  d=$(cd "$d" 2>/dev/null && pwd -P) || return 1
  case "$d/" in "$src"/*) return 0 ;; esac
  return 1
}

# link <canonical path> <dest>: relative symlink; never replaces anything else at dest
link() {
  local path=$1 dest=$2 dir
  dir=$(dirname "$dest")
  mkdir -p "$dir" || { status=1; return; }
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    [ -e "$dest" ] && [ "$(canon "$dest")" = "$path" ] && return
    if [ -L "$dest" ]; then echo "skip $dest: symlink points elsewhere ($(readlink "$dest"))"
    else echo "skip $dest: real file or folder exists"; fi
    status=1; return
  fi
  ln -s "$(rel "$path" "$(cd "$dir" && pwd -P)")" "$dest" && echo "linked $dest" || status=1
}

# Skills pi reads from ~/.agents/skills (gh/herdr via `gh skill`; cli-safety/godot symlinked by hand from dotfiles/.agents/skills), shared with Claude by link.
shared_skills="gh herdr cli-safety godot"

# Find stale links in every dir first: a chain can run through another config dir's link.
stale_list=""
for cfg in "$@"; do
  for sub in skills agents rules; do
    [ -d "$cfg/$sub" ] && [ ! -L "$cfg/$sub" ] || continue
    for l in "$cfg/$sub"/*; do stale "$l" && stale_list="$stale_list$l"$'\n'; done
  done
  stale "$cfg/workflow" && stale_list="$stale_list$cfg/workflow"$'\n'
done

# Exact former registrations only; preserve custom hooks and mixed hook groups.
hook='{"matcher":"Skill|Agent","hooks":[{"type":"command","command":"bash ~/.claude/workflow/phase-hook.sh"}]}'
prompt_hook='{"hooks":[{"type":"command","command":"bash ~/.claude/workflow/phase-hook.sh"}]}'
statusline='{"type":"command","command":"bash ~/.claude/workflow/statusline.sh"}'
creds_hook='{"matcher":"Bash","hooks":[{"type":"command","command":"~/.local/bin/git-creds-check --hook"}]}'
market='{"source":{"source":"github","repo":"DietrichGebert/ponytail"}}'
# Prints {conflicts, settings}. A conflict is a workflow key already set to something else.
merge='
  def has_path(p): try (getpath(p) != null) catch true;
  { conflicts: [
      (if has_path(["extraKnownMarketplaces","ponytail"]) and .extraKnownMarketplaces.ponytail != $mk then "extraKnownMarketplaces.ponytail" else empty end),
      (if has_path(["enabledPlugins","ponytail@ponytail"]) and .enabledPlugins["ponytail@ponytail"] != true then "enabledPlugins.ponytail@ponytail" else empty end)
    ],
    settings: (
      ($base * .)
      | (if (.hooks.PreToolUse? | type) == "array" then .hooks.PreToolUse |= map(select(. != $hook)) else . end)
      | (if (.hooks.UserPromptSubmit? | type) == "array" then .hooks.UserPromptSubmit |= map(select(. != $ph)) else . end)
      | .hooks.PreToolUse |= (. // [] | if index([$ch]) then . else . + [$ch] end)
      | (if .statusLine == $sl then del(.statusLine) else . end)
      | .extraKnownMarketplaces.ponytail //= $mk
      | .enabledPlugins["ponytail@ponytail"] //= true
    ) }'

for cfg in "$@"; do
  [ -d "$cfg" ] || { echo "skip $cfg: not a directory"; status=1; continue; }

  acct=${cfg##*/}; acct=${acct#.claude}; acct=${acct#-}
  base=$(cat "$src/settings.base.json") || exit 1
  if [ -n "$acct" ] && [ -e "$src/settings.$acct.json" ]; then
    base=$(jq -s '.[0] * .[1]' "$src/settings.base.json" "$src/settings.$acct.json") || { echo "skip $cfg: bad settings.$acct.json"; status=1; continue; }
  fi

  # Settings first: a conflict or bad file skips the whole dir.
  file="$cfg/settings.json"
  if [ -L "$file" ]; then echo "skip $cfg: settings.json is a symlink"; status=1; continue; fi
  if [ -e "$file" ]; then cur=$(cat "$file") || { echo "skip $cfg: cannot read settings.json"; status=1; continue; }
  else cur='{}'; fi
  out=$(jq -e --argjson hook "$hook" --argjson ph "$prompt_hook" --argjson sl "$statusline" --argjson ch "$creds_hook" --argjson mk "$market" --argjson base "$base" \
    'if type == "object" then . else error("not an object") end | '"$merge" <<<"$cur" 2>/dev/null) \
    || { echo "skip $cfg: settings.json is not a JSON object, or a workflow key has an unexpected type"; status=1; continue; }
  conflicts=$(jq -r '.conflicts | join(", ")' <<<"$out")
  if [ -n "$conflicts" ]; then echo "skip $cfg: set differently by you: $conflicts"; status=1; continue; fi

  # Links
  printf '%s' "$stale_list" | while IFS= read -r l; do
    case $l in "$cfg"/*) rm "$l" && echo "removed dangling $l" ;; esac
  done
  for item in CLAUDE.md agents/*.md; do
    for path in "$src"/$item; do
      [ -e "$path" ] && link "$path" "$cfg/${path#"$src"/}"
    done
  done
  for name in $shared_skills; do
    path="$HOME/.agents/skills/$name"
    [ -e "$path" ] && link "$(canon "$path")" "$cfg/skills/$name"
  done

  [ -e "$cfg/.ponytail-band" ] || { printf 'off\n' >"$cfg/.ponytail-band" && echo "hid ponytail band in $cfg"; } || status=1

  # Write settings only when they change in meaning.
  new=$(jq '.settings' <<<"$out")
  if [ "$(jq -n --argjson a "$cur" --argjson b "$new" '$a == $b')" = true ]; then continue; fi
  tmp=$(mktemp "$file.XXXXXX") || { status=1; continue; }
  if [ -e "$file" ]; then chmod "$(stat -f %Lp "$file" 2>/dev/null || stat -c %a "$file")" "$tmp"; else chmod 644 "$tmp"; fi
  printf '%s\n' "$new" >"$tmp" && mv "$tmp" "$file" && echo "updated $file" || { rm -f "$tmp"; status=1; }
done
exit $status
