#!/usr/bin/env bash

set -euo pipefail

SOURCE_ROOT=""
SOURCE_KIND="copy"
INSTALL_MODE="auto"
EFFECTIVE_INSTALL_MODE="copy"
SKILLS_DIR="$HOME/.agents/skills"
PI_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"

INSTALL_SHARED=1
INSTALL_PI=0
EXPLICIT_TARGETS=0
ASSUME_YES=0
DRY_RUN=0
NO_COLOR_VALUE="${NO_COLOR:-}"
INTERACTIVE=0
TTY_OPEN=0

PLAN_KINDS=()
PLAN_SOURCES=()
PLAN_DESTS=()
PLAN_STATUSES=()

MENU_TITLE=""
MENU_HINT=""
MENU_ALLOW_EMPTY=0
MENU_LABELS=()
MENU_SELECTED=()

RED=""
GREEN=""
YELLOW=""
BLUE=""
BOLD=""
DIM=""
RESET=""

usage() {
    cat <<'EOF'
Install personal agent skills and optional Pi components from this repository.

Usage:
  ./install.sh [OPTIONS]

Targets:
  Default:     Shared skills (skills/* -> ~/.agents/skills)
  Optional:    Pi (--pi):
                 skills-pi/*                      -> ~/.pi/agent/skills
                 extensions-pi/*                  -> ~/.pi/agent/extensions
                 AGENTS/*                         -> ~/.pi/agent/
                 examples/config/pi.settings.json -> ~/.pi/agent/settings.json

Options:
  --pi                            Also install optional Pi components
  --only-pi                       Install only Pi components (skip ~/.agents/skills)
  --install-mode auto|link|copy   Link to Git checkout (auto default) or copy files
  --skills-dir DIR                Override shared skills dir (default: ~/.agents/skills)
  --pi-dir DIR                    Override Pi agent dir (default: $PI_CODING_AGENT_DIR or ~/.pi/agent)
  --source-root DIR               Override repository root directory
  --dry-run                       Preview planned changes without modifying files
  --yes                           Skip interactive menus and overwrite confirmation
  --no-color                      Disable ANSI colors
  -h, --help                      Show this help

Notes:
  - No backups are created; existing destination files/directories are overwritten directly.
EOF
}

die() {
    printf '%serror:%s %s\n' "$RED" "$RESET" "$*" >&2
    exit 1
}

warn() {
    printf '%swarning:%s %s\n' "$YELLOW" "$RESET" "$*" >&2
}

info() {
    printf '%s==>%s %s\n' "$BLUE" "$RESET" "$*"
}

cleanup_terminal() {
    if [ "$TTY_OPEN" -eq 1 ]; then
        printf '\033[?25h%s' "$RESET" >&4
        exec 3<&-
        exec 4>&-
        TTY_OPEN=0
    fi
}

trap cleanup_terminal EXIT HUP INT TERM

setup_colors() {
    if [ -z "$NO_COLOR_VALUE" ] && { [ -n "${FORCE_COLOR:-}" ] || [ -t 1 ]; }; then
        RED=$'\033[31m'
        GREEN=$'\033[32m'
        YELLOW=$'\033[33m'
        BLUE=$'\033[34m'
        BOLD=$'\033[1m'
        DIM=$'\033[2m'
        RESET=$'\033[0m'
    fi
}

parse_args() {
    while [ "$#" -gt 0 ]; do
        case "$1" in
            --pi)
                INSTALL_PI=1
                EXPLICIT_TARGETS=1
                shift
                ;;
            --only-pi)
                INSTALL_SHARED=0
                INSTALL_PI=1
                EXPLICIT_TARGETS=1
                shift
                ;;
            --install-mode)
                [ "$#" -ge 2 ] || die "--install-mode requires a value"
                INSTALL_MODE=$2
                shift 2
                ;;
            --install-mode=*)
                INSTALL_MODE=${1#--install-mode=}
                shift
                ;;
            --skills-dir)
                [ "$#" -ge 2 ] || die "--skills-dir requires a value"
                SKILLS_DIR=$2
                shift 2
                ;;
            --skills-dir=*)
                SKILLS_DIR=${1#--skills-dir=}
                shift
                ;;
            --pi-dir)
                [ "$#" -ge 2 ] || die "--pi-dir requires a value"
                PI_DIR=$2
                shift 2
                ;;
            --pi-dir=*)
                PI_DIR=${1#--pi-dir=}
                shift
                ;;
            --source-root)
                [ "$#" -ge 2 ] || die "--source-root requires a value"
                SOURCE_ROOT=$2
                shift 2
                ;;
            --source-root=*)
                SOURCE_ROOT=${1#--source-root=}
                shift
                ;;
            --dry-run)
                DRY_RUN=1
                shift
                ;;
            --yes|-y)
                ASSUME_YES=1
                shift
                ;;
            --no-color)
                NO_COLOR_VALUE=1
                shift
                ;;
            -h|--help)
                usage
                exit 0
                ;;
            *)
                die "unknown option: $1"
                ;;
        esac
    done
}

resolve_source_root() {
    if [ -z "$SOURCE_ROOT" ]; then
        local script_source="${BASH_SOURCE[0]:-$0}"
        SOURCE_ROOT=$(CDPATH='' cd -- "$(dirname -- "$script_source")" && pwd -P)
    else
        SOURCE_ROOT=$(CDPATH='' cd -- "$SOURCE_ROOT" && pwd -P) || die "invalid --source-root: $SOURCE_ROOT"
    fi
    [ -d "$SOURCE_ROOT/skills" ] || die "source root does not contain skills/: $SOURCE_ROOT"
}

detect_source_kind() {
    local worktree_root=""
    SOURCE_KIND="directory"
    [ -e "$SOURCE_ROOT/.git" ] || return 0
    command -v git >/dev/null 2>&1 || return 0
    worktree_root=$(git -C "$SOURCE_ROOT" rev-parse --show-toplevel 2>/dev/null) || return 0
    worktree_root=$(CDPATH='' cd -- "$worktree_root" && pwd -P) || return 0
    if [ "$worktree_root" = "$SOURCE_ROOT" ]; then
        SOURCE_KIND="checkout"
    fi
    return 0
}

resolve_install_mode() {
    case "$INSTALL_MODE" in
        auto)
            if [ "$SOURCE_KIND" = "checkout" ]; then
                EFFECTIVE_INSTALL_MODE="link"
            else
                EFFECTIVE_INSTALL_MODE="copy"
            fi
            ;;
        link) EFFECTIVE_INSTALL_MODE="link" ;;
        copy) EFFECTIVE_INSTALL_MODE="copy" ;;
        *) die "invalid --install-mode: $INSTALL_MODE (expected auto, link, or copy)" ;;
    esac
}

open_tty() {
    [ -t 0 ] && [ -t 1 ] && [ -r /dev/tty ] && [ -w /dev/tty ] || return 1
    exec 3</dev/tty
    exec 4>/dev/tty
    TTY_OPEN=1
    INTERACTIVE=1
    return 0
}

menu_draw() {
    local cursor=$1
    local idx=0
    local pointer mark
    printf '\033[2J\033[H\033[?25l' >&4
    printf '%s%s%s\n\n' "$BOLD" "$MENU_TITLE" "$RESET" >&4
    while [ "$idx" -lt "${#MENU_LABELS[@]}" ]; do
        if [ "$idx" -eq "$cursor" ]; then pointer='›'; else pointer=' '; fi
        if [ "${MENU_SELECTED[$idx]}" -eq 1 ]; then mark='●'; else mark='○'; fi
        printf ' %s %s %s\n' "$pointer" "$mark" "${MENU_LABELS[$idx]}" >&4
        idx=$((idx + 1))
    done
    printf '\n%s%s%s\n' "$DIM" "$MENU_HINT" "$RESET" >&4
}

menu_run() {
    local cursor=0
    local key sequence selected_count value
    [ "${#MENU_LABELS[@]}" -gt 0 ] || return 0
    while :; do
        menu_draw "$cursor"
        key=''
        IFS= read -r -s -n 1 -u 3 key || return 1
        case "$key" in
            '')
                selected_count=0
                for value in "${MENU_SELECTED[@]}"; do
                    selected_count=$((selected_count + value))
                done
                if [ "$selected_count" -gt 0 ] || [ "$MENU_ALLOW_EMPTY" -eq 1 ]; then
                    printf '\033[?25h' >&4
                    return 0
                fi
                ;;
            j) cursor=$(((cursor + 1) % ${#MENU_LABELS[@]})) ;;
            k) cursor=$(((cursor + ${#MENU_LABELS[@]} - 1) % ${#MENU_LABELS[@]})) ;;
            q)
                printf '\033[?25h' >&4
                return 1
                ;;
            ' ')
                MENU_SELECTED[cursor]=$((1 - MENU_SELECTED[cursor]))
                ;;
            $'\033')
                sequence=''
                IFS= read -r -s -n 2 -u 3 sequence || true
                case "$sequence" in
                    '[A') cursor=$(((cursor + ${#MENU_LABELS[@]} - 1) % ${#MENU_LABELS[@]})) ;;
                    '[B') cursor=$(((cursor + 1) % ${#MENU_LABELS[@]})) ;;
                esac
                ;;
        esac
    done
}

count_entries() {
    local kind=$1
    local count=0
    local entry
    case "$kind" in
        skills)
            for entry in "$SOURCE_ROOT"/skills/*; do
                if [ -d "$entry" ] && [ -f "$entry/SKILL.md" ]; then
                    count=$((count + 1))
                fi
            done
            ;;
        skills-pi)
            for entry in "$SOURCE_ROOT"/skills-pi/*; do
                if [ -d "$entry" ] && [ -f "$entry/SKILL.md" ]; then
                    count=$((count + 1))
                fi
            done
            ;;
        extensions-pi)
            for entry in "$SOURCE_ROOT"/extensions-pi/*; do
                if [ -d "$entry" ] && { [ -f "$entry/index.ts" ] || [ -f "$entry/index.js" ]; }; then
                    count=$((count + 1))
                fi
            done
            ;;
        agents)
            for entry in "$SOURCE_ROOT"/AGENTS/*; do
                if [ -f "$entry" ]; then
                    count=$((count + 1))
                fi
            done
            ;;
        pi-settings)
            if [ -f "$SOURCE_ROOT/examples/config/pi.settings.json" ]; then
                count=1
            fi
            ;;
    esac
    printf '%s\n' "$count"
}

select_targets_interactively() {
    local shared_n pi_skills_n pi_exts_n pi_agents_n pi_settings_n pi_label
    shared_n=$(count_entries skills)
    pi_skills_n=$(count_entries skills-pi)
    pi_exts_n=$(count_entries extensions-pi)
    pi_agents_n=$(count_entries agents)
    pi_settings_n=$(count_entries pi-settings)

    pi_label="skills-pi/* ($pi_skills_n), extensions-pi/* ($pi_exts_n), AGENTS/* ($pi_agents_n)"
    if [ "$pi_settings_n" -gt 0 ]; then
        pi_label="$pi_label, settings.json"
    fi

    MENU_TITLE="Choose components to install"
    MENU_HINT="↑/↓ or j/k move · Space toggle · Enter continue · q cancel"
    MENU_ALLOW_EMPTY=0
    MENU_LABELS=(
        "Shared skills  ${DIM}skills/* ($shared_n) -> $SKILLS_DIR${RESET}"
        "Pi (optional)  ${DIM}$pi_label -> $PI_DIR${RESET}"
    )
    MENU_SELECTED=("$INSTALL_SHARED" "$INSTALL_PI")
    if ! menu_run; then
        die "installation cancelled"
    fi
    INSTALL_SHARED=${MENU_SELECTED[0]}
    INSTALL_PI=${MENU_SELECTED[1]}
}

same_nonlink_path() {
    local source=$1
    local destination=$2
    local s_real d_real
    [ ! -L "$destination" ] && [ -e "$destination" ] || return 1
    if command -v realpath >/dev/null 2>&1; then
        s_real=$(realpath -- "$source" 2>/dev/null) || return 1
        d_real=$(realpath -- "$destination" 2>/dev/null) || return 1
    elif [ -d "$source" ] && [ -d "$destination" ]; then
        s_real=$(CDPATH='' cd -- "$source" 2>/dev/null && pwd -P) || return 1
        d_real=$(CDPATH='' cd -- "$destination" 2>/dev/null && pwd -P) || return 1
    else
        return 1
    fi
    [ "$s_real" = "$d_real" ]
}

is_same_symlink() {
    local source=$1
    local destination=$2
    local link_target
    [ -L "$destination" ] || return 1
    link_target=$(readlink -- "$destination" 2>/dev/null) || return 1
    [ "$link_target" = "$source" ]
}

classify_action() {
    local kind=$1
    local source=$2
    local destination=$3

    if same_nonlink_path "$source" "$destination"; then
        printf 'same\n'
        return 0
    fi

    if [ ! -e "$destination" ] && [ ! -L "$destination" ]; then
        printf 'new\n'
        return 0
    fi

    if [ "$EFFECTIVE_INSTALL_MODE" = "link" ]; then
        if is_same_symlink "$source" "$destination"; then
            printf 'unchanged\n'
        else
            printf 'overwrite\n'
        fi
        return 0
    fi

    case "$kind" in
        skill)
            if [ -d "$destination" ] && [ ! -L "$destination" ] && diff -qr -- "$source" "$destination" >/dev/null 2>&1; then
                printf 'unchanged\n'
            else
                printf 'overwrite\n'
            fi
            ;;
        extension)
            if [ -d "$destination" ] && [ ! -L "$destination" ] && diff -qr -x node_modules -- "$source" "$destination" >/dev/null 2>&1; then
                printf 'unchanged\n'
            else
                printf 'overwrite\n'
            fi
            ;;
        file)
            if [ -f "$destination" ] && [ ! -L "$destination" ] && cmp -s -- "$source" "$destination"; then
                printf 'unchanged\n'
            else
                printf 'overwrite\n'
            fi
            ;;
    esac
}

add_plan_item() {
    local kind=$1
    local source=$2
    local destination=$3
    local status
    status=$(classify_action "$kind" "$source" "$destination")
    PLAN_KINDS[${#PLAN_KINDS[@]}]=$kind
    PLAN_SOURCES[${#PLAN_SOURCES[@]}]=$source
    PLAN_DESTS[${#PLAN_DESTS[@]}]=$destination
    PLAN_STATUSES[${#PLAN_STATUSES[@]}]=$status
}

build_plan() {
    local entry name
    PLAN_KINDS=()
    PLAN_SOURCES=()
    PLAN_DESTS=()
    PLAN_STATUSES=()

    if [ "$INSTALL_SHARED" -eq 1 ]; then
        for entry in "$SOURCE_ROOT"/skills/*; do
            [ -d "$entry" ] && [ -f "$entry/SKILL.md" ] || continue
            name=${entry##*/}
            add_plan_item "skill" "$entry" "$SKILLS_DIR/$name"
        done
    fi

    if [ "$INSTALL_PI" -eq 1 ]; then
        for entry in "$SOURCE_ROOT"/skills-pi/*; do
            [ -d "$entry" ] && [ -f "$entry/SKILL.md" ] || continue
            name=${entry##*/}
            add_plan_item "skill" "$entry" "$PI_DIR/skills/$name"
        done

        for entry in "$SOURCE_ROOT"/extensions-pi/*; do
            [ -d "$entry" ] && { [ -f "$entry/index.ts" ] || [ -f "$entry/index.js" ]; } || continue
            name=${entry##*/}
            add_plan_item "extension" "$entry" "$PI_DIR/extensions/$name"
        done

        for entry in "$SOURCE_ROOT"/AGENTS/*; do
            [ -f "$entry" ] || continue
            name=${entry##*/}
            add_plan_item "file" "$entry" "$PI_DIR/$name"
        done

        if [ -f "$SOURCE_ROOT/examples/config/pi.settings.json" ]; then
            add_plan_item "file" "$SOURCE_ROOT/examples/config/pi.settings.json" "$PI_DIR/settings.json"
        fi
    fi
}

print_preview() {
    local idx=0
    local new_count=0 overwrite_count=0 unchanged_count=0
    local status dest

    while [ "$idx" -lt "${#PLAN_DESTS[@]}" ]; do
        case "${PLAN_STATUSES[$idx]}" in
            new) new_count=$((new_count + 1)) ;;
            overwrite) overwrite_count=$((overwrite_count + 1)) ;;
            unchanged|same) unchanged_count=$((unchanged_count + 1)) ;;
        esac
        idx=$((idx + 1))
    done

    printf '\n%s%sInstallation preview%s\n' "$BOLD" "$BLUE" "$RESET"
    printf '  Source: %s (%s)\n' "$SOURCE_ROOT" "$SOURCE_KIND"
    printf '  Mode:   %s\n' "$EFFECTIVE_INSTALL_MODE"
    printf '  Targets:\n'
    if [ "$INSTALL_SHARED" -eq 1 ]; then
        printf '    • Shared skills -> %s\n' "$SKILLS_DIR"
    fi
    if [ "$INSTALL_PI" -eq 1 ]; then
        printf '    • Pi skills     -> %s/skills\n' "$PI_DIR"
        printf '    • Pi extensions -> %s/extensions\n' "$PI_DIR"
        printf '    • Pi AGENTS/*   -> %s/\n' "$PI_DIR"
        if [ -f "$SOURCE_ROOT/examples/config/pi.settings.json" ]; then
            printf '    • Pi settings   -> %s/settings.json\n' "$PI_DIR"
        fi
    fi
    printf '  Summary: %s total (%s new, %s overwrite, %s unchanged)\n' \
        "${#PLAN_DESTS[@]}" "$new_count" "$overwrite_count" "$unchanged_count"

    printf '\n%s%sWARNING: No backups will be created. Installing will directly overwrite existing destination files/directories.%s\n' \
        "$BOLD" "$YELLOW" "$RESET"

    if [ "$overwrite_count" -gt 0 ]; then
        printf '  Existing paths to be overwritten:\n'
        idx=0
        while [ "$idx" -lt "${#PLAN_DESTS[@]}" ]; do
            if [ "${PLAN_STATUSES[$idx]}" = "overwrite" ]; then
                printf '    %s!%s %s\n' "$YELLOW" "$RESET" "${PLAN_DESTS[$idx]}"
            fi
            idx=$((idx + 1))
        done
    fi

    if [ "$new_count" -gt 0 ]; then
        printf '  New paths to be created:\n'
        idx=0
        while [ "$idx" -lt "${#PLAN_DESTS[@]}" ]; do
            if [ "${PLAN_STATUSES[$idx]}" = "new" ]; then
                printf '    %s+%s %s\n' "$GREEN" "$RESET" "${PLAN_DESTS[$idx]}"
            fi
            idx=$((idx + 1))
        done
    fi
    printf '\n'
}

confirm_preview() {
    [ "$ASSUME_YES" -eq 0 ] || return 0
    local answer=''
    printf 'Proceed and overwrite existing destination files/directories without backup? [y/N] ' >&4
    IFS= read -r -u 3 answer || return 1
    case "$answer" in
        y|Y|yes|YES) return 0 ;;
        *) return 1 ;;
    esac
}

replace_path_with_staged() {
    local stage=$1
    local destination=$2
    local parent=${destination%/*}
    local tmp_old=""
    [ "$parent" != "$destination" ] || parent=.

    if [ -e "$destination" ] || [ -L "$destination" ]; then
        tmp_old="$parent/.agent-skills-replace.$$.$RANDOM"
        mv -- "$destination" "$tmp_old" || return 1
        if mv -- "$stage" "$destination"; then
            if [ -d "$tmp_old" ] && [ ! -L "$tmp_old" ]; then
                rm -rf -- "$tmp_old"
            else
                rm -f -- "$tmp_old"
            fi
        else
            mv -- "$tmp_old" "$destination" 2>/dev/null || true
            return 1
        fi
    else
        mv -- "$stage" "$destination" || return 1
    fi
}

install_symlink() {
    local source=$1
    local destination=$2
    local parent=${destination%/*}
    local stage_dir stage
    [ "$parent" != "$destination" ] || parent=.
    mkdir -p -- "$parent"

    stage_dir=$(mktemp -d "$parent/.agent-skills-stage.XXXXXX") || return 1
    stage="$stage_dir/target"
    if ! ln -s -- "$source" "$stage"; then
        rm -rf -- "$stage_dir"
        return 1
    fi
    if ! replace_path_with_staged "$stage" "$destination"; then
        rm -rf -- "$stage_dir"
        return 1
    fi
    rmdir -- "$stage_dir" || rm -rf -- "$stage_dir"
    printf 'link\t%s -> %s\n' "$destination" "$source"
}

install_copy_dir() {
    local kind=$1
    local source=$2
    local destination=$3
    local parent=${destination%/*}
    local stage
    [ "$parent" != "$destination" ] || parent=.
    mkdir -p -- "$parent"

    stage=$(mktemp -d "$parent/.agent-skills-stage.XXXXXX") || return 1
    if ! cp -Rp "$source"/. "$stage"/; then
        rm -rf -- "$stage"
        return 1
    fi
    if [ "$kind" = "extension" ]; then
        rm -rf -- "$stage/node_modules"
    fi
    if ! replace_path_with_staged "$stage" "$destination"; then
        rm -rf -- "$stage"
        return 1
    fi
    printf 'copy\t%s\n' "$destination"
}

install_copy_file() {
    local source=$1
    local destination=$2
    local parent=${destination%/*}
    local stage
    [ "$parent" != "$destination" ] || parent=.
    mkdir -p -- "$parent"

    stage=$(mktemp "$parent/.agent-skills-stage.XXXXXX") || return 1
    if ! cp -p -- "$source" "$stage"; then
        rm -f -- "$stage"
        return 1
    fi
    if ! replace_path_with_staged "$stage" "$destination"; then
        rm -f -- "$stage"
        return 1
    fi
    printf 'copy\t%s\n' "$destination"
}

apply_plan() {
    local idx=0
    local kind source destination status
    while [ "$idx" -lt "${#PLAN_DESTS[@]}" ]; do
        kind=${PLAN_KINDS[$idx]}
        source=${PLAN_SOURCES[$idx]}
        destination=${PLAN_DESTS[$idx]}
        status=${PLAN_STATUSES[$idx]}

        if [ "$status" = "same" ]; then
            printf 'skip\t%s (same path)\n' "$destination"
        elif [ "$status" = "unchanged" ]; then
            printf 'skip\t%s (unchanged)\n' "$destination"
        elif [ "$EFFECTIVE_INSTALL_MODE" = "link" ]; then
            install_symlink "$source" "$destination"
        elif [ "$kind" = "file" ]; then
            install_copy_file "$source" "$destination"
        else
            install_copy_dir "$kind" "$source" "$destination"
        fi
        idx=$((idx + 1))
    done
}

main() {
    parse_args "$@"
    SKILLS_DIR=${SKILLS_DIR%/}
    PI_DIR=${PI_DIR%/}
    setup_colors
    resolve_source_root
    detect_source_kind
    resolve_install_mode

    if [ "$ASSUME_YES" -eq 0 ]; then
        if ! open_tty; then
            if [ "$DRY_RUN" -eq 0 ]; then
                die "interactive confirmation requires /dev/tty; pass --yes to install noninteractively"
            fi
        elif [ "$EXPLICIT_TARGETS" -eq 0 ]; then
            select_targets_interactively
        fi
    fi

    if [ "$INSTALL_SHARED" -eq 0 ] && [ "$INSTALL_PI" -eq 0 ]; then
        die "nothing selected to install"
    fi

    build_plan
    [ "${#PLAN_DESTS[@]}" -gt 0 ] || die "no installable items found for the selected targets"

    print_preview

    if [ "$DRY_RUN" -eq 1 ]; then
        cleanup_terminal
        info "dry run complete; no files changed"
        return 0
    fi

    if [ "$INTERACTIVE" -eq 1 ] && ! confirm_preview; then
        cleanup_terminal
        die "installation cancelled"
    fi
    cleanup_terminal

    info "Installing selected components (no backups)"
    apply_plan
    printf '%sInstalled successfully.%s\n' "$GREEN" "$RESET"
}

main "$@"
