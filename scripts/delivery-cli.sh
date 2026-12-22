#!/usr/bin/env bash
# `agmsg delivery`: how incoming messages reach this agent, in one place.
#
#   agmsg delivery [status] [--type <type>] [--project <path>]
#   agmsg delivery agmsgd|desktop|monitor|turn|both|off [--type <type>] [--project <path>]
#
#   agmsg delivery desktop|status|off --global [--type codex|claude-code]
#
# --global manages user hooks without modifying projects or starting services.
# Project choices use daemon.sh and delivery.sh. The mode values are unchanged:
# `monitor` is only SHOWN as "monitor (legacy)". Choosing agmsgd runs
# `daemon enable` (when it is not on yet) and installs the project's SessionStart
# hook (the same hook as monitor mode); session-start.sh reads the recorded choice
# and never arms a Monitor for a project on agmsgd, so there is no fallback.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
. "$SCRIPT_DIR/lib/type-registry.sh"
# shellcheck disable=SC1091
. "$SCRIPT_DIR/lib/compat.sh"
# shellcheck disable=SC1091
. "$SCRIPT_DIR/lib/detect-cli-type.sh"
SKILL_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
export SKILL_DIR
# shellcheck disable=SC1091
. "$SCRIPT_DIR/lib/resolve-project.sh"
# shellcheck disable=SC1091
. "$SCRIPT_DIR/lib/role-session.sh"
# shellcheck disable=SC1091
. "$SCRIPT_DIR/lib/daemon-state.sh"

_usage() {
  cat >&2 <<'USAGE'
usage: agmsg delivery [status] [--type <type>] [--project <path>]
       agmsg delivery agmsgd|desktop|monitor|turn|both|off [--type <type>] [--project <path>]
       agmsg delivery desktop|status|off --global [--type codex|claude-code]
USAGE
}

ACTION="status" TYPE="" PROJECT="" GLOBAL=0
case "${1:-}" in
  status|agmsgd|desktop|monitor|turn|both|off) ACTION="$1"; shift ;;
  ''|--*) ;;
  *) _usage; exit 2 ;;
esac
while [ "$#" -gt 0 ]; do
  case "$1" in
    --type) TYPE="${2:?--type needs a value}"; shift 2 ;;
    --project) PROJECT="${2:?--project needs a value}"; shift 2 ;;
    --global) GLOBAL=1; shift ;;
    *) _usage; exit 2 ;;
  esac
done
if [ "$GLOBAL" = 1 ]; then
  [ -z "$PROJECT" ] || { _usage; exit 2; }
  # shellcheck disable=SC1091
  . "$SCRIPT_DIR/lib/node.sh"
  node_path="$(agmsg_desktop_node "$SKILL_DIR")" || {
    echo "Desktop delivery requires Node.js with node:sqlite." >&2
    exit 1
  }
  global_cmd=("$node_path" --no-warnings "$SCRIPT_DIR/daemon/channels/desktop-global.mjs" "$ACTION" "$TYPE")
  if [ "$ACTION" = status ]; then exec "${global_cmd[@]}"; fi
  _agmsg_role_session_write "${global_cmd[@]}"
  exit
fi
[ -n "$PROJECT" ] || PROJECT="$(pwd)"
[ -n "$TYPE" ] || TYPE="$(agmsg_detect_cli_type)"
if agmsg_desktop_global "$TYPE"; then
  PROJECT="$(agmsg_desktop_project "$TYPE" "$PROJECT")"
fi

offer="$(bash "$SCRIPT_DIR/daemon.sh" offer "$TYPE" 2>/dev/null || true)"
CANON_PROJECT="$(agmsg_canonical_path "$PROJECT")"

# Record what this project chose, in run/delivery-choice ("<type> <project>
# <value>"). Append the choice after any existing user default. Readers
# include the daemon, the shim and the session hooks.
_choice_write_unlocked() {   # <value>
  local file="$SKILL_DIR/run/delivery-choice" tmp
  mkdir -p "$SKILL_DIR/run" 2>/dev/null || return 1
  tmp="$(mktemp "$SKILL_DIR/run/.delivery-choice.XXXXXX")" || return 1
  {
    [ ! -f "$file" ] || AGMSG_CHOICE_PROJECT="$CANON_PROJECT" awk -F'\t' -v t="$TYPE" '!($1 == t && $2 == ENVIRON["AGMSG_CHOICE_PROJECT"])' "$file"
    printf '%s\t%s\t%s\n' "$TYPE" "$CANON_PROJECT" "$1"
  } > "$tmp" || { rm -f "$tmp"; return 1; }
  chmod 600 "$tmp" 2>/dev/null || true
  mv -f "$tmp" "$file"
}
_record_choice() {   # <value>
  case "$CANON_PROJECT" in *$'\t'*|*$'\n'*) echo "agmsg delivery: this project path cannot be recorded; the choice was not saved" >&2; return 1 ;; esac
  _agmsg_role_session_write _choice_write_unlocked "$1" || { echo "agmsg delivery: could not record the choice for this project" >&2; return 1; }
}

# Choosing the monitor for Codex needs the PATH shim back; choosing agmsgd again
# lets it go (codex-shim-install.sh sync decides). Reported, never fatal.
_codex_shim_sync() {
  [ "$TYPE" = codex ] || return 0
  local out
  out="$(bash "$SCRIPT_DIR/drivers/types/codex/codex-shim-install.sh" sync 2>&1)" || { printf 'agmsg delivery: could not update the Codex shim: %s\n' "$out" >&2; return 0; }
  case "$out" in removed:*|installed:*) printf 'agmsg delivery: %s\n' "$out" ;; esac
}

_mode_label() { case "$1" in monitor) printf 'monitor (legacy)' ;; *) printf '%s' "$1" ;; esac; }

case "$ACTION" in
  status)
    case "$offer" in
      agmsgd=on) echo "delivery: agmsgd (on) — notices go directly to each session that has recorded a destination" ;;
      agmsgd=not-running*) echo "delivery: agmsgd (on, but not running: ${offer#*reason=}) — start it with: agmsg delivery agmsgd" ;;
      agmsgd=available) echo "delivery: agmsgd (off) — available; turn it on with: agmsg delivery agmsgd" ;;
      agmsgd=unavailable*) echo "delivery: agmsgd (unavailable) — ${offer#*reason=}" ;;
      *) echo "delivery: agmsgd (unknown)" ;;
    esac
    out="$(bash "$SCRIPT_DIR/delivery.sh" status "$TYPE" "$PROJECT")"
    mode="$(sed -n 's/^mode: *\([a-z]*\).*/\1/p' <<<"$out" | head -1)"
    chosen="$(agmsg_delivery_choice_get "$TYPE" "$PROJECT")"
    if [ "$chosen" = desktop ]; then
      if agmsg_desktop_global "$TYPE"; then
        echo "this project: desktop (user hooks)"
      else
        echo "this project: desktop (opt-in hooks)"
      fi
    elif [ -n "$chosen" ] && [ "$chosen" != agmsgd ]; then
      echo "this project: $(_mode_label "$chosen") chosen — agmsgd does not deliver here"
    elif [ "$mode" = agmsgd ] || { [ "$TYPE" != claude-code ] && { [ "$chosen" = agmsgd ] || { [ -z "$chosen" ] && [ "$offer" = agmsgd=on ]; }; }; }; then
      # For Claude Code delivery.sh decides (agmsgd only while it is on), so this
      # line cannot say agmsgd where SessionStart and actas use the Monitor.
      echo "this project: agmsgd — no Monitor is armed here; the session hooks only start agmsgd's delivery"
    elif [ -n "$mode" ]; then
      echo "this project: $(_mode_label "$mode")"
    fi
    printf '%s\n' "$out"
    ;;
  desktop)
    bash "$SCRIPT_DIR/delivery.sh" set desktop "$TYPE" "$CANON_PROJECT"
    _record_choice desktop
    if [ "$TYPE" = codex ] && [ "$offer" != agmsgd=on ]; then
      echo "Codex idle wake needs this fork's running agmsgd. No service was started."
    fi
    ;;
  agmsgd)
    case "$offer" in
      agmsgd=on) ;;
      agmsgd=not-running*)
        bash "$SCRIPT_DIR/daemon.sh" start || { echo "agmsg delivery: agmsgd is turned on but could not be started; this project's delivery is unchanged" >&2; exit 1; }
        ;;
      agmsgd=available)
        bash "$SCRIPT_DIR/daemon.sh" enable || { echo "agmsg delivery: agmsgd was not turned on; this project's delivery is unchanged" >&2; exit 1; }
        ;;
      agmsgd=unavailable*)
        echo "agmsg delivery: agmsgd is not available here: ${offer#*reason=}" >&2
        exit 1
        ;;
      *) echo "agmsg delivery: could not tell whether agmsgd is available" >&2; exit 1 ;;
    esac
    # The session hook that starts agmsgd's delivery is the same hook monitor mode
    # installs; session-start.sh reads the recorded choice and arms no Monitor for
    # a project on agmsgd. Say what happens to this session, without a Monitor
    # directive (monitor mode's own output is for monitor mode).
    #
    # grok-build is the one type whose own agmsgd delivery is not "the
    # session hooks monitor already installs, minus the Monitor directive"
    # -- its channel (grok-queue) talks to the TUI over ACP instead, which
    # needs its OWN real hooks (.grok/hooks/agmsg.json: SessionStart +
    # Stop, not the rule-file monitor mode writes) and its own config edit
    # (use_leader). delivery.sh's own `agmsgd` mode in grok-build's
    # delivery_modes= does exactly that.
    if [ "$TYPE" = grok-build ]; then
      bash "$SCRIPT_DIR/delivery.sh" set agmsgd "$TYPE" "$PROJECT" >/dev/null
      echo "agmsgd delivers to this project via the leader socket; no rule file or watcher is installed for it."
    elif [ "$TYPE" = claude-code ]; then
      bash "$SCRIPT_DIR/delivery.sh" set monitor "$TYPE" "$PROJECT" >/dev/null
      echo "agmsgd delivers to this project. This session moves to it when it restarts or runs actas; no Monitor is armed for it."
    else
      echo "This session keeps its current delivery until it restarts or runs actas; agmsgd can take over once it confirms this session's destination."
      # Same as the two types above: the hooks are installed for the session that
      # moves over later, but monitor mode's setup text is not printed for agmsgd.
      bash "$SCRIPT_DIR/delivery.sh" set monitor "$TYPE" "$PROJECT" >/dev/null
    fi
    _record_choice agmsgd
    _codex_shim_sync
    ;;
  *)
    bash "$SCRIPT_DIR/delivery.sh" set "$ACTION" "$TYPE" "$PROJECT"
    _record_choice "$ACTION"
    _codex_shim_sync
    case "$offer" in
      agmsgd=on|agmsgd=not-running*)
        echo "agmsgd does not deliver to this project now ($(_mode_label "$ACTION") chosen). agmsgd itself stays on for the other projects of this install; to turn it off for all of them: agmsg daemon disable"
        ;;
    esac
    ;;
esac
