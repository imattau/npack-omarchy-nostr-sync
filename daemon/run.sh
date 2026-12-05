#!/bin/sh
# Find a usable Node and run the daemon. Quickshell starts this from the
# Service.qml, whose PATH may not include the user's mise/asdf shims.
set -u
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

for NODE in "${OMARCHY_SYNC_NODE:-}" "$(command -v node 2>/dev/null || true)" /usr/bin/node /usr/local/bin/node; do
  [ -n "$NODE" ] || continue
  [ -x "$NODE" ] || continue
  if "$NODE" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' 2>/dev/null; then
    exec "$NODE" "$DIR/sync-daemon.mjs" "$@"
  fi
done

echo "omarchy-nostr-sync: Node.js 20 or newer is required" >&2
exit 1
