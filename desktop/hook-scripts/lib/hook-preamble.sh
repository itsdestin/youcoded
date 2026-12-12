#!/usr/bin/env bash
# hook-preamble.sh — Shared infrastructure for YouCoded hook scripts.
# Source this as the first action in a hook script.
# Provides: trap handlers, cleanup registration, log rotation.
#
# WHY trimmed (2026-12 cleanup): _capture_err, _with_timeout, atomic_write and
# the backup.log rotation were left over from the retired backup/sync scripts;
# the only script that sources this file (statusline.sh) uses none of them.

# ---------------------------------------------------------------------------
# Cleanup registration + trap handler
# ---------------------------------------------------------------------------
_CLEANUP_ACTIONS=()

register_cleanup() {
    _CLEANUP_ACTIONS+=("$1")
}

_run_cleanup() {
    # CRITICAL: Disable -e inside trap handler.
    # macOS ships bash 3.2 which has a bug where set -e propagates into
    # EXIT trap handlers, causing premature abort on the first non-zero
    # cleanup command. set +e ensures all cleanup actions run.
    set +e
    local _action
    for _action in "${_CLEANUP_ACTIONS[@]}"; do
        eval "$_action" 2>/dev/null
    done
}

trap _run_cleanup EXIT SIGTERM SIGINT

# ---------------------------------------------------------------------------
# Log rotation — trims log to max_lines when it exceeds 2x threshold.
# Runs on every hook invocation; the wc -l check is <1ms.
# ---------------------------------------------------------------------------
_rotate_log() {
    local _log="$1" _max="${2:-1000}"
    if [[ -f "$_log" ]]; then
        local _lines
        _lines=$(wc -l < "$_log" 2>/dev/null || echo 0)
        if (( _lines > _max * 2 )); then
            tail -n "$_max" "$_log" > "${_log}.tmp.$$" && mv -f "${_log}.tmp.$$" "$_log"
        fi
    fi
}

# Rotate statusline.log on every hook invocation
_rotate_log "${HOME}/.claude/statusline.log" 200
