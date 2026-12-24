# set vi mode
fish_vi_key_bindings

# remove greeting
set fish_greeting

# theme
fish_config theme choose catppuccin-mocha --color-theme=dark

# global exports
set -gx EDITOR nvim

# exports
set -x BUN_INSTALL "$HOME/.bun"
set -x PNPM_INSTALL "$HOME/Library/pnpm"
set -x LOCAL_INSTALL "$HOME/.local"
set -x HOMEBREW_NO_ENV_HINTS "1"

# interactive rm for folders
alias rm "rm -I"

# bat
alias cat bat

# aseprite
alias aseprite "$HOME/code/gamedev/aseprite/build/bin/aseprite"

# git
abbr ga "git add"
abbr gc "git commit"
abbr gco "git checkout"
abbr gd "git diff"
abbr gds "git diff --staged"
abbr gf "git fetch"
abbr gl "git pull"
abbr gp "git push"
abbr gs "git status"
abbr gca "git commit --amend"

# homebrew
eval "$(/opt/homebrew/bin/brew shellenv)"

set -gx GPG_TTY (tty)

# Typed git/gpg ask for the passphrase in this terminal; other callers keep the GUI dialog.
if status is-interactive
    # The agent keeps its startup env as the default for every caller: start it without the variable.
    function __gpg_agent_launch
        env -u PINENTRY_USER_DATA gpg-connect-agent /bye </dev/null >/dev/null 2>&1
    end
    function git
        __gpg_agent_launch
        PINENTRY_USER_DATA=USE_CURSES=1 command git $argv
    end
    function gpg
        __gpg_agent_launch
        PINENTRY_USER_DATA=USE_CURSES=1 command gpg $argv
    end
end

# bun
fish_add_path $BUN_INSTALL/bin
fish_add_path $LOCAL_INSTALL/bin

# pnpm
fish_add_path $PNPM_INSTALL

# fzf
fzf --fish | source

# zoxide
zoxide init fish | source

# mise
if command -v mise >/dev/null
    mise activate fish | source
end

# claude
# pi-claude-code: pin to Personal; an explicit CLAUDE_CONFIG_DIR selects a different Keychain login than unset
set -gx PI_CLAUDE_CODE_CONFIG_DIR $HOME/.claude

# Work folders pick their account (agent-profile); elsewhere, or with --pick, choose in fzf.
function claude
    set -l profile
    if test "$argv[1]" = --pick
        set -e argv[1]
    else
        switch (agent-profile)
            case claude-vo2
                set profile VO2
            case claude-lvmh
                set profile LVMH
        end
    end
    if test -z "$profile"
        set profile (printf '%s\n' None Personal VO2 LVMH | fzf --prompt='Claude account> ')
    end
    if test -z "$profile"
        return
    end

    switch $profile
        case None
            return
        case Personal
            env CLAUDE_CONFIG_DIR="$HOME/.claude" claude $argv
        case VO2
            env CLAUDE_CONFIG_DIR="$HOME/.claude-vo2" claude $argv
        case LVMH
            env CLAUDE_CONFIG_DIR="$HOME/.claude-lvmh" maison $argv
    end
end

# acli: one config dir per Jira account, picked from the repo (agent-profile --jira); agents inherit it.
function __acli_config_dir --on-variable PWD
    set -l account (agent-profile --jira)
    if test -n "$account"
        set -gx ACLI_CONFIG_DIR $HOME/.config/acli-$account
    else
        set -e ACLI_CONFIG_DIR
    end
end
__acli_config_dir
