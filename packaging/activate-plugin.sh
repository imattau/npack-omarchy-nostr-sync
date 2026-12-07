#!/usr/bin/env bash
set -euo pipefail

plugin_id="lostcause.nostr-sync"
source_dir="$(dirname "$(readlink -f "$0")")/../share/npack-omarchy-nostr-sync/plugin"
plugins_dir="${HOME:?HOME is not set}/.config/omarchy/plugins"
target="$plugins_dir/$plugin_id"

if ! command -v omarchy >/dev/null 2>&1; then
  echo "omarchy is not installed or omarchy is not on PATH" >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1 && [[ ! -x /usr/bin/node ]]; then
  echo "Node.js 20 or newer is required for the Nostr Sync daemon" >&2
  exit 1
fi
if [[ ! -d "$source_dir" ]]; then
  echo "npack plugin payload is missing: $source_dir" >&2
  exit 1
fi
stop_existing_daemon() {
  local daemon_pat="$target/daemon/sync-daemon.mjs"
  local uid
  uid=$(id -u)
  omarchy plugin disable "$plugin_id" >/dev/null 2>&1 || true
  if [[ -x "$target/daemon/run.sh" ]]; then
    "$target/daemon/run.sh" --stop >/dev/null 2>&1 || true
  fi
  if ! command -v pgrep >/dev/null 2>&1; then
    return 0
  fi
  local i pids=""
  for i in 1 2 3 4 5 6 7 8 9 10; do
    pids=$(pgrep -u "$uid" -f "$daemon_pat" 2>/dev/null || true)
    [[ -z "$pids" ]] && return 0
    sleep 0.2
  done
  local pid children=""
  for pid in $pids; do
    children="$children $(pgrep -u "$uid" -P "$pid" 2>/dev/null || true)"
  done
  kill -TERM $pids $children 2>/dev/null || true
  for i in 1 2 3 4 5 6 7 8 9 10; do
    pids=$(pgrep -u "$uid" -f "$daemon_pat" 2>/dev/null || true)
    [[ -z "$pids" ]] && return 0
    sleep 0.2
  done
  kill -KILL $pids $children 2>/dev/null || true
}

if [[ -e "$target" || -L "$target" ]]; then
  if [[ -f "$target/.npack-managed" || "${1:-}" == "--force" ]]; then
    stop_existing_daemon
    rm -rf -- "$target"
  else
    echo "$target already exists and is not npack-managed; remove or rename it (or pass --force) before activating this npack copy" >&2
    exit 1
  fi
fi

mkdir -p "$plugins_dir"
stage=$(mktemp -d "$plugins_dir/.npack-activate.XXXXXX")
cleanup() { rm -rf -- "$stage"; }
trap cleanup EXIT
cp -a "$source_dir/." "$stage/"
: > "$stage/.npack-managed"
chmod +x "$stage/daemon/run.sh" "$stage/bin/omarchy-nostr-sync" "$stage/bin/omarchy-nostr-sync.mjs" 2>/dev/null || true
omarchy plugin validate "$stage"
mv -- "$stage" "$target"
trap - EXIT

omarchy-shell shell rescanPlugins >/dev/null 2>&1 || true
omarchy plugin enable "$plugin_id" --section right
if omarchy-shell shell ping >/dev/null 2>&1; then
  if ! omarchy restart shell >/dev/null 2>&1; then
    echo "npack-omarchy-nostr-sync: could not restart Omarchy shell automatically; run 'omarchy restart shell' when ready." >&2
  fi
fi
echo "Activated $plugin_id."
