#!/usr/bin/env bash
# npack post-install hook (runs only for `npack install --user` with the
# post-install-script capability). It copies this package's plug-in payload
# into the user's Omarchy plugin directory and enables it.
#
# A copy that was not created by npack is left alone: replacing someone's
# working tree from a package hook would be destructive. The manual
# npack-omarchy-nostr-sync-activate --force command is the explicit override.
set -euo pipefail

plugin_id="lostcause.nostr-sync"
payload="$(dirname "$(readlink -f "$0")")/plugin"
plugins_dir="${HOME:?HOME is not set}/.config/omarchy/plugins"
target="$plugins_dir/$plugin_id"
marker=".npack-managed"

if ! command -v omarchy >/dev/null 2>&1; then
  echo "npack-omarchy-nostr-sync: omarchy is not on PATH; plugin files are installed but not activated" >&2
  exit 0
fi
if [[ ! -d "$payload" ]]; then
  echo "npack-omarchy-nostr-sync: package payload is missing: $payload" >&2
  exit 1
fi

was_installed=0
if [[ -e "$target" || -L "$target" ]]; then
  if [[ -f "$target/$marker" ]]; then
    was_installed=1
  else
    echo "npack-omarchy-nostr-sync: $target already exists and is not npack-managed; leaving it alone." >&2
    echo "Run npack-omarchy-nostr-sync-activate --force to replace it with the npack copy." >&2
    exit 0
  fi
fi

atomic_replace() {
  local stage=$1 target=$2
  if [[ ! -e "$target" && ! -L "$target" ]]; then
    mv -T -- "$stage" "$target"
    return
  fi
  # Single renameat2(RENAME_EXCHANGE): both names exist at every instant.
  if mv --exchange -T -- "$stage" "$target" 2>/dev/null; then
    rm -rf -- "$stage"
    return
  fi
  # Older coreutils: move aside, move in, roll back if the second step fails.
  local old
  old=$(mktemp -u "$(dirname "$target")/.nostr-sync-old.XXXXXX")
  mv -T -- "$target" "$old"
  if ! mv -T -- "$stage" "$target"; then
    mv -T -- "$old" "$target"
    return 1
  fi
  rm -rf -- "$old"
}

# Build and validate the replacement first: a failure here must not cost the
# user a working plugin.
mkdir -p "$plugins_dir"
stage=$(mktemp -d "$plugins_dir/.npack-activate.XXXXXX")
cleanup() { rm -rf -- "$stage"; }
trap cleanup EXIT
cp -a "$payload/." "$stage/"
: > "$stage/$marker"
chmod +x "$stage/daemon/run.sh" "$stage/bin/omarchy-nostr-sync" "$stage/bin/omarchy-nostr-sync.mjs" 2>/dev/null || true
omarchy plugin validate "$stage"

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

if [[ "$was_installed" -eq 1 ]]; then
  stop_existing_daemon
fi
atomic_replace "$stage" "$target"
trap - EXIT

omarchy-shell shell rescanPlugins >/dev/null 2>&1 || true
if ! omarchy plugin enable "$plugin_id" --section right; then
  echo "npack-omarchy-nostr-sync: files are in place; enable $plugin_id from the Omarchy bar settings." >&2
elif [[ "$was_installed" -eq 1 ]]; then
  echo "Refreshed and restarted $plugin_id."
fi
if omarchy-shell shell ping >/dev/null 2>&1; then
  if ! omarchy restart shell >/dev/null 2>&1; then
    echo "npack-omarchy-nostr-sync: could not restart Omarchy shell automatically; run 'omarchy restart shell' when ready." >&2
  fi
fi
if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet ufw 2>/dev/null; then
  if [[ -r /etc/ufw/user.rules ]] && ! grep -q -- "--dport 7777" /etc/ufw/user.rules; then
    echo "npack-omarchy-nostr-sync: ufw is active and port 7777/tcp is not open." >&2
    echo "To allow other desktops on your LAN to connect to this host's relay, run:" >&2
    echo "  sudo ufw allow 7777/tcp" >&2
  fi
fi
echo "Activated $plugin_id."
