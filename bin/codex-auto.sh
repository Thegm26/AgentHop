#!/bin/sh

# An explicit Codex home takes precedence over the manually selected profile.
if [ -z "${CODEX_HOME:-}" ]; then
    active=
    if [ -r "$HOME/.codex-profiles/.active" ]; then
        IFS= read -r active < "$HOME/.codex-profiles/.active"
    fi
    CODEX_HOME="$HOME/.codex"
    case "$active" in
        default|''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9._-]*) ;;
        *)
            profile="$HOME/.codex-profiles/$active"
            if [ -d "$profile" ] && [ ! -L "$profile" ]; then
                CODEX_HOME="$profile"
            fi
            ;;
    esac
fi

CODEX_SQLITE_HOME="${CODEX_SQLITE_HOME:-$HOME/.codex}"
export CODEX_HOME CODEX_SQLITE_HOME
exec codex --dangerously-bypass-approvals-and-sandbox "$@"
