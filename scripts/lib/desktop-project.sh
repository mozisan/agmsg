#!/usr/bin/env bash
# Sourced by shell commands and by the user-level hook's project lookup.
# A global choice is recorded once in run/delivery-choice. Earlier agmsgd
# entries (including ones written by a first join) inherit it. Only a later
# explicit choice can switch a project back to native agmsgd delivery.
agmsg_desktop_global() {
  case "$1" in codex|claude-code) ;; *) return 1 ;; esac
  [ -f "$SKILL_DIR/run/delivery-choice" ] &&
    grep -Fqx "$1"$'\t*\tdesktop' "$SKILL_DIR/run/delivery-choice"
}

# Return the shared project of a checkout. Use Git's own list rather than
# inferring a worktree from a directory name or trusting a .git pointer
# alone. A separate clone, a submodule and a non-Git folder remain separate.
agmsg_desktop_project() (
  local type="$1" dir="$2" top first="" entry found=0 file
  dir="$(cd -P -- "$dir" && pwd -P)" || return 1
  case "$dir" in *[[:cntrl:]]*) return 1 ;; esac
  unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_PREFIX
  top="$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null)" || {
    printf '%s\n' "$dir"
    return 0
  }
  top="$(cd -P -- "$top" && pwd -P)" || return 1
  file="$SKILL_DIR/run/delivery-choice"
  # A specific pre-existing checkout override remains local to it.
  if [ -f "$file" ]; then
    local override
    override="$(AGMSG_CWD="$dir" AGMSG_TOP="$top" awk -F'\t' -v t="$type" '
      $1 != t { next }
      $2 == "*" { if (localMode=="agmsgd") localMode=""; if (rootMode=="agmsgd") rootMode=""; next }
      $2 == ENVIRON["AGMSG_CWD"] { localMode=$3 }
      $2 == ENVIRON["AGMSG_TOP"] { rootMode=$3 }
      END { if (localMode!="") print ENVIRON["AGMSG_CWD"]; else if (rootMode!="") print ENVIRON["AGMSG_TOP"] }' "$file")" || return 1
    if [ -n "$override" ]; then printf '%s\n' "$override"; return 0; fi
  fi
  if [ -d "$top/.git" ]; then printf '%s\n' "$top"; return 0; fi
  while IFS= read -r -d '' entry; do
    case "$entry" in
      worktree\ *)
        entry="${entry#worktree }"
        [ -n "$first" ] || first="$entry"
        if [ "$entry" = "$top" ]; then found=1; fi ;;
    esac
  done < <(git -C "$dir" worktree list --porcelain -z 2>/dev/null)
  if [ "$found" = 1 ] && [ -d "$first/.git" ]; then
    (cd -P -- "$first" && pwd -P)
  else
    printf '%s\n' "$top"
  fi
)

# A role might have been registered only in a linked checkout before
# --global existed. Only accept still-attached worktrees whose effective
# project resolves back to this main checkout. No writes on lookup.
agmsg_desktop_siblings() (
  local type="$1" main="$2" entry path registered
  [ -d "$main/.git" ] || return 0
  unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_PREFIX
  registered="$(agmsg_registered_projects "$type")" || return 1
  [ -n "$registered" ] || return 0
  while IFS= read -r -d '' entry; do
    case "$entry" in
      worktree\ *)
        path="${entry#worktree }"
        [ "$path" != "$main" ] && [ -f "$path/.git" ] || continue
        case $'\n'"$registered"$'\n' in *$'\n'"$path"$'\n'*) ;; *) continue ;; esac
        [ "$(agmsg_desktop_project "$type" "$path")" = "$main" ] || continue
        printf '%s\n' "$path" ;;
    esac
  done < <(git -C "$main" worktree list --porcelain -z 2>/dev/null)
)
