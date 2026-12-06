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
    if [[ -x "$target/daemon/run.sh" ]]; then
      "$target/daemon/run.sh" --stop >/dev/null 2>&1 || true
    fi
    omarchy plugin disable "$plugin_id" >/dev/null 2>&1 || true
    rm -rf -- "$target"
  else
    echo "npack-omarchy-nostr-sync: $target already exists and is not npack-managed; leaving it alone." >&2
    echo "Run npack-omarchy-nostr-sync-activate --force to replace it with the npack copy." >&2
    exit 0
  fi
fi

mkdir -p "$plugins_dir"
stage=$(mktemp -d "$plugins_dir/.npack-activate.XXXXXX")
cleanup() { rm -rf -- "$stage"; }
trap cleanup EXIT
cp -a "$payload/." "$stage/"
: > "$stage/$marker"
chmod +x "$stage/daemon/run.sh" "$stage/bin/omarchy-nostr-sync" "$stage/bin/omarchy-nostr-sync.mjs" 2>/dev/null || true
omarchy plugin validate "$stage"
mv -- "$stage" "$target"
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
