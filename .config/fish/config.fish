# set vi mode
fish_vi_key_bindings

# remove greeting
set fish_greeting

# theme
fish_config theme choose catppuccin-mocha --color-theme=dark

# global exports
set -gx EDITOR nvim
set -gx GPG_TTY (tty)
# gpg-agent serves SSH too, so SSH keys get GPG's idle cache (see .gnupg/gpg-agent.conf).
if status is-interactive
    gpgconf --launch gpg-agent
end
set -gx SSH_AUTH_SOCK (gpgconf --list-dirs agent-ssh-socket)
# SSH pinentry opens on gpg-agent's startup tty; point it at the terminal running the command.
function __gpg_update_tty --on-event fish_preexec
    command gpg-connect-agent updatestartuptty /bye >/dev/null 2>&1
end

# exports
set -x BUN_INSTALL "$HOME/.bun"
set -x PNPM_INSTALL "$HOME/Library/pnpm"
set -x LOCAL_INSTALL "$HOME/.local"
set -x HOMEBREW_NO_ENV_HINTS "1"

# interactive rm for folders
alias rm "rm -I"

# Warm credentials; gpg-agent keeps SSH and GPG unlocked while used (1h idle, 24h max).
function work
    set -l signing_key (command git config --get user.signingkey)
    if test $status -ne 0; or test -z "$signing_key"
        printf 'work: Git user.signingkey is required\n' >&2
        return 1
    end
    # SSH pinentry opens on gpg-agent's startup tty; point it at this terminal.
    command gpg-connect-agent updatestartuptty /bye >/dev/null; or return $status
    printf 'work credential warm-up\n' | command ssh-keygen -Y sign -f "$HOME/.ssh/id_ed25519.pub" -n work >/dev/null; or return $status
    printf 'work credential warm-up\n' | command gpg --local-user "$signing_key" --sign --output /dev/null
end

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
