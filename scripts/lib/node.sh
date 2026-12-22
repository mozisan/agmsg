#!/usr/bin/env bash
# Resolve a Node binary to run codex-bridge.js.
#
# The bridge is a Node program, but a version-manager Node (nvm / fnm / volta) is
# only placed on PATH by an interactive shell's init. A bridge launched from a
# non-interactive context — e.g. a spawn boot script — therefore cannot find it
# via the `#!/usr/bin/env node` shebang, and Codex monitor silently never starts.
#
# Search order: an explicit override (AGMSG_NODE, then AGMSG_CODEX_NODE for
# back-compat) → active PATH (honours a loaded version manager) → common
# version-manager / system locations (newest nvm/fnm version first). Falls back to
# bare "node" so the behaviour is never worse than relying on PATH today (the
# caller still fails the same way, with the existing delivery.sh preflight
# warning). See #170.
agmsg_resolve_node() {
  # An explicit override is authoritative — return it verbatim, even if it does
  # not exist, so the caller's preflight surfaces a misconfigured value rather
  # than silently falling back. AGMSG_NODE is the canonical name; AGMSG_CODEX_NODE
  # is kept for back-compat with the delivery.sh preflight.
  if [ -n "${AGMSG_NODE:-}" ]; then
    printf '%s\n' "$AGMSG_NODE"
    return 0
  fi
  if [ -n "${AGMSG_CODEX_NODE:-}" ]; then
    printf '%s\n' "$AGMSG_CODEX_NODE"
    return 0
  fi
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  _agmsg_node_outside_path
}

_agmsg_node_outside_path() {
  # Glob the version-manager dirs directly in the for-list (expands in both bash
  # and zsh, unlike an unquoted glob held in a variable). Keep the newest match
  # by version sort. Unmatched globs iterate once as the literal pattern, which
  # the -x test rejects.
  local n best=""
  for n in \
    "$HOME"/.nvm/versions/node/*/bin/node \
    "$HOME"/.fnm/node-versions/*/installation/bin/node \
    "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node; do
    [ -x "$n" ] || continue
    if [ -z "$best" ] || [ "$(printf '%s\n%s\n' "$best" "$n" | sort -V | tail -1)" = "$n" ]; then
      best="$n"
    fi
  done
  if [ -n "$best" ]; then
    printf '%s\n' "$best"
    return 0
  fi

  for n in "$HOME/.volta/bin/node" /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    if [ -x "$n" ]; then
      printf '%s\n' "$n"
      return 0
    fi
  done

  printf '%s\n' "node"
  return 0
}

# A desktop client may have only the system PATH, even when the shell that
# registered the hook had a working Node. Resolve again for every invocation.
# Never use the hook payload or the current project's files as a node hint.
agmsg_desktop_node() {
  local db="$1/run/install.db" recorded="" candidate override data
  override="${AGMSG_NODE:-${AGMSG_CODEX_NODE:-}}"
  if [ -n "$override" ]; then
    # As with agmsg_resolve_node, an explicit override is authoritative.
    case "$override" in */*) ;; *) override="$(type -P -- "$override")" || return 1 ;; esac
    _agmsg_desktop_node_check "$override"
    return
  fi

  if [ -f "$db" ] && [ ! -L "$db" ]; then
    recorded="$(sqlite3 -readonly -init /dev/null -cmd '.timeout 100' "$db" 'SELECT node_path FROM meta LIMIT 1;' </dev/null 2>/dev/null)" || recorded=""
    _agmsg_desktop_node_check "${recorded%$'\r'}" && return 0
  fi

  # Prefer the moving links over mise's shim, which depends on the cwd.
  data="${MISE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/mise}"
  for candidate in "$data/installs/node/"{lts,global,latest}"/bin/node"; do
    _agmsg_desktop_node_check "$candidate" && return 0
  done
  candidate="$(type -P node 2>/dev/null)" || candidate=""
  _agmsg_desktop_node_check "$candidate" && return 0
  _agmsg_desktop_node_check "$(_agmsg_node_outside_path)"
}

_agmsg_desktop_node_check() {
  local candidate="$1"
  case "$candidate" in /*) ;; *) return 1 ;; esac
  [ -f "$candidate" ] && [ -x "$candidate" ] || return 1
  # A stale executable can still exist but no longer run. Keep stdin for
  # the hook's JSON and keep probe output out of the host's response.
  "$candidate" --no-warnings -e 'require("node:sqlite")' </dev/null >/dev/null 2>&1 || return 1
  printf '%s\n' "$candidate"
}

# agmsg_node_usable -- 0 if agmsg_resolve_node's answer is actually usable,
# 1 otherwise. agmsg_resolve_node always returns SOMETHING (falling back to
# the bare string "node" even when nothing was found), so callers that need
# to know whether Node is genuinely available (e.g. a doctor/preflight
# check) must not treat a non-empty return value alone as success. Same
# path-vs-bare-name idiom already used by
# scripts/drivers/storage/jsonl.sh's _jsonl_sync_available, pulled up here
# so every caller shares one resolution+usability contract instead of each
# reimplementing its own judgment of what "usable" means.
agmsg_node_usable() {
  local node; node="$(agmsg_resolve_node)"
  if [ "${node#*/}" != "$node" ]; then
    [ -x "$node" ]
  else
    command -v "$node" >/dev/null 2>&1
  fi
}
