#!/usr/bin/env bash
# adpc-muse hook: pending events wake an agent; a dead watcher with
# desired=running is first revived LOCALLY (zero Muse quota).
#
# Why local restart first: /etc resets on VM replacement, so the systemd
# system unit can vanish while home (state, canonical unit, this hook's
# registration) persists. The hook is the replacement-recovery path:
#   desired=running + watcher dead
#     -> adpc-muse install   (restores /etc unit + enable, best-effort)
#     -> systemctl start adpc-muse-watcher, else adpc-muse watcher start
#     -> success + no pending events = silent (no agent run, no quota)
#     -> failure = wake agent with type watcher_dead
#   desired=stopped -> never revive (intentional stop wins).
# Pending events wake as before. Exactly one silent/wake per run.
# No secrets: linear CLI auth is file-based under ~/workspace/linear-work.
set -uo pipefail
source "$HATCH_HOOK_RUNTIME"

ADPC_HOME="${ADPC_MUSE_HOME:-$HOME/.adpc-muse}"
STATE_DIR="$ADPC_HOME/state"
EVENTS_FILE="$STATE_DIR/events.json"
DESIRED_FILE="$STATE_DIR/desired.json"
WATCHER_FILE="$STATE_DIR/watcher.json"
ATTEMPT_FILE="$STATE_DIR/hook-restart-attempt.json"
BIN="$HOME/.local/bin/adpc-muse"
export ADPC_MUSE_HOME="$ADPC_HOME"
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"

desired="stopped"
if [[ -f "$DESIRED_FILE" ]]; then
    desired="$(jq -r '.desired // "stopped"' "$DESIRED_FILE" 2>/dev/null || echo stopped)"
fi

watcher_alive=0
watcher_pid=""
if [[ -f "$WATCHER_FILE" ]]; then
    watcher_pid="$(jq -r '.pid // empty' "$WATCHER_FILE" 2>/dev/null || true)"
    if [[ -n "$watcher_pid" ]] && kill -0 "$watcher_pid" 2>/dev/null; then
        if [[ ! -r "/proc/$watcher_pid/cmdline" ]] || tr '\0' ' ' <"/proc/$watcher_pid/cmdline" | grep -q "adpc-muse.*watcher"; then
            watcher_alive=1
        fi
    fi
fi

restarted=0
restart_error=""
if [[ "$desired" == "running" && "$watcher_alive" -eq 0 ]]; then
    # Throttle revival attempts/wakes to once per 10 minutes so a
    # persistently broken watcher cannot burn quota every hook tick.
    now_epoch="$(date +%s)"
    last_attempt=0
    if [[ -f "$ATTEMPT_FILE" ]]; then
        last_attempt="$(jq -r '.attemptedAtEpoch // 0' "$ATTEMPT_FILE" 2>/dev/null || echo 0)"
    fi
    if [[ $((now_epoch - last_attempt)) -lt 600 && "${ADPC_MUSE_HOOK_FORCE_RESTART:-}" != "1" ]]; then
        log "adpc-muse: watcher dead, desired=running, revival throttled" \
            "$(jq -cn --argjson last "$last_attempt" '{lastAttemptEpoch:$last}')"
    else
        mkdir -p "$STATE_DIR"
        jq -cn --argjson t "$now_epoch" --arg at "$(date -u +%FT%TZ)" \
            '{attemptedAtEpoch:$t, attemptedAt:$at}' >"$ATTEMPT_FILE.tmp" \
            && mv "$ATTEMPT_FILE.tmp" "$ATTEMPT_FILE"
        log "adpc-muse: watcher dead, desired=running, attempting local revival" \
            "$(jq -cn --arg pid "${watcher_pid:-}" '{oldPid:$pid}')"
        "$BIN" install >/dev/null 2>&1 || true
        if systemctl start adpc-muse-watcher.service >/dev/null 2>&1; then
            restarted=1
        elif "$BIN" watcher start >/dev/null 2>&1; then
            restarted=1
        else
            restart_error="systemctl start and adpc-muse watcher start both failed"
        fi
        if [[ "$restarted" -eq 1 ]]; then
            # Foreground start runs doctor first (~seconds) before writing
            # its pid; poll up to 15s instead of declaring failure at 1s.
            new_pid=""
            for _ in $(seq 1 15); do
                new_pid="$(jq -r '.pid // empty' "$WATCHER_FILE" 2>/dev/null || true)"
                if [[ -n "$new_pid" ]] && kill -0 "$new_pid" 2>/dev/null; then break; fi
                sleep 1
            done
            if [[ -n "$new_pid" ]] && kill -0 "$new_pid" 2>/dev/null; then
                watcher_alive=1
                log "adpc-muse: watcher revived locally" \
                    "$(jq -cn --arg pid "$new_pid" '{newPid:$pid}')"
            else
                restarted=0
                restart_error="restart command succeeded but no live watcher pid recorded"
            fi
        fi
    fi
fi

PENDING_JSON='[]'
if [[ -f "$EVENTS_FILE" ]]; then
    if ! PENDING_JSON="$(jq -ce '
        (if type == "array" then .
         elif (.events | type) == "array" then .events
         else [] end)
        | map(select((.status // "pending") == "pending"))
        | map({id: (.id // null),
               type: (.type // null),
               issue_id: (.issue.identifier // .issue_id // .issueId // null)})
    ' "$EVENTS_FILE" 2>/dev/null)"; then
        log "adpc-muse: events.json unreadable or invalid JSON" \
            "$(jq -cn --arg file "$EVENTS_FILE" '{file: $file}')"
        PENDING_JSON='[]'
    fi
fi
PENDING_COUNT="$(printf '%s' "$PENDING_JSON" | jq 'length')"

if [[ "$desired" == "running" && "$watcher_alive" -eq 0 && -n "$restart_error" ]]; then
    PAYLOAD="$(jq -cn --arg err "$restart_error" --argjson events "$PENDING_JSON" \
        '{pending: ($events|length), events: $events,
          watcher_dead: {desired: "running", error: $err,
            instruction: "Run adpc-muse install, adpc-muse doctor, then systemctl start adpc-muse-watcher (or adpc-muse watcher start); verify adpc-muse watcher status running=true. Do not ack events you have not handled."}}')"
    wake "adpc-muse: watcher dead and local revival failed" "$PAYLOAD"
fi

if [[ "$PENDING_COUNT" -eq 0 ]]; then
    if [[ "$restarted" -eq 1 ]]; then
        silent "adpc-muse: watcher revived locally, no pending events" '{"pending":0,"restarted":true}'
    fi
    silent "adpc-muse: no pending events" '{"pending":0}'
fi

PAYLOAD="$(jq -cn --argjson events "$PENDING_JSON" --argjson restarted "$restarted" \
    '{pending: ($events | length), events: $events, watcherRestarted: ($restarted == 1)}')"
wake "adpc-muse: ${PENDING_COUNT} pending event(s)" "$PAYLOAD"
