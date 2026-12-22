#!/usr/bin/env bash
# Sourced by the two explicit actas paths. A role-session record points
# forward. The reverse selection prevents a chat that changed roles from
# collecting every role that still has a resume record for that chat.
# shellcheck disable=SC1091
. "$SKILL_DIR/scripts/lib/daemon-state.sh"

_agmsg_desktop_select_locked() {
  local type="$1" sid="$2" project="$3" profile="$4" owner="$5" name="$6" teams="$7" team tmp
  case "$sid" in ''|*[!A-Za-z0-9_-]*) return 1 ;; esac
  [ -n "$profile" ] && [ -n "$teams" ] || return 1
  while IFS= read -r team; do
    agmsg_role_session_load "$team" "$name"
    [ "$AGMSG_ROLE_SESSION_UUID" = "$sid" ] && [ "$AGMSG_ROLE_SESSION_PROJECT" = "$project" ] || return 1
  done <<< "$teams"
  tmp="$(mktemp "$SKILL_DIR/run/.desktop.XXXXXX")" || return 1
  printf '%s\n' "$project" "$profile" "$owner" "$name" "$teams" > "$tmp" &&
    mv -f "$tmp" "$SKILL_DIR/run/desktop-active.$type.$sid"
}

# Verify the registration before changing the role-session destination.
# A linked-only registration is also added to the shared root at actas
# time, so retiring that worktree cannot break delivery.
agmsg_desktop_prepare() {
  local type="$1" project="$2" name="$3" teams="$4" team direct linked pair
  agmsg_storage_load || return 1
  [ "$_AGMSG_STORAGE_LOADED" = sqlite ] || return 1
  if agmsg_desktop_global "$type"; then
    direct="$(AGMSG_RESOLVE_PROJECT=0 "$SKILL_DIR/scripts/identities.sh" "$project" "$type")" || return 1
    while IFS= read -r team; do
      pair="$team"$'\t'"$name"
      grep -Fqx -e "$pair" <<< "$direct" && continue
      linked="$("$SKILL_DIR/scripts/identities.sh" "$project" "$type")" || return 1
      grep -Fqx -e "$pair" <<< "$linked" || {
        echo "agmsg: this role is not registered for this project" >&2
        return 1
      }
      AGMSG_RESOLVE_PROJECT=0 "$SKILL_DIR/scripts/join.sh" "$team" "$name" "$type" "$project" >/dev/null || return 1
    done <<< "$teams"
  fi
  # A fresh install has only the legacy messages table. Bring an existing
  # store up to the normal reader schema before the very first Stop.
  while IFS= read -r team; do
    if storage_store_exists "$team"; then storage_init "$team" >/dev/null || return 1; fi
  done <<< "$teams"
}

agmsg_desktop_select() {
  _agmsg_role_session_write _agmsg_desktop_select_locked "$@" || {
    echo "agmsg: desktop delivery could not confirm this seat. Run actas again." >&2
    return 1
  }
}
