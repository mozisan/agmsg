#!/usr/bin/env bash
# This is the stable command trusted by the desktop clients. Keep the hook's
# stdin, stdout and exit status intact, including Claude's asyncRewake exit 2.
set -euo pipefail

lib="$(cd -P -- "${BASH_SOURCE[0]%/*}" && pwd -P)"
# shellcheck disable=SC1091
. "$lib/node.sh"
node="$(agmsg_desktop_node "$lib/../..")" || {
  echo "agmsg: desktop hook needs a working Node.js with node:sqlite. Check Node or AGMSG_NODE." >&2
  exit 1
}
exec "$node" --no-warnings "$lib/../daemon/channels/desktop-hook.mjs" "$@"
