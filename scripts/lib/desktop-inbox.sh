#!/usr/bin/env bash
set -euo pipefail
export AGMSG_DAEMON_NOTICE_SKIP=1
SKILL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck disable=SC1091
. "$SKILL_DIR/scripts/lib/storage.sh"
# shellcheck disable=SC1091
. "$SKILL_DIR/scripts/lib/actas-lock.sh"
# shellcheck disable=SC1091
. "$SKILL_DIR/scripts/lib/role-session.sh"
# shellcheck disable=SC1091
. "$SKILL_DIR/scripts/lib/resolve-project.sh"

case "$1" in
  project)
    agmsg_desktop_project "$2" "$3"
    ;;
  hook)
    # Serialize handoff with role record writers and manual inbox displays.
    # The background listener never takes this lock while waiting.
    shift
    export AGMSG_LOCK_SECONDS=3
    _agmsg_role_session_write "$@"
    ;;
  check)
    team="$2" agent="$3" owner="$4"
    [ "$(actas_lock_read "$team" "$agent")" = "ok"$'\t'"$owner" ] || exit 1
    [ "$(agmsg_instance_id "$(agmsg_instance_bare_sid "$owner")" claude-code 2>/dev/null)" = "$owner" ]
    ;;
  list|mark)
    op="$1" team="$2" agent="$3"
    shift 3
    agmsg_storage_load
    [ "$_AGMSG_STORAGE_LOADED" = sqlite ] && storage_store_exists "$team" || exit 1
    if [ "$op" = list ]; then
      storage_list_unread "$team" "$agent" --limit 100
    else
      storage_mark_read_batch "$team" "$agent" "$@" >/dev/null
    fi
    ;;
  *) exit 1 ;;
esac
