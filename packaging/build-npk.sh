#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo "Usage: packaging/build-npk.sh VERSION PUBLISHER OUTPUT_DIR" >&2
  exit 2
fi

version=$1
publisher=$2
output_dir=$(mkdir -p "$3" && cd "$3" && pwd)
repo_root=$(cd "$(dirname "$0")/.." && pwd)
npack_bin=${NPACK_BIN:-$(command -v npack || true)}

[[ -n "$npack_bin" && -x "$npack_bin" ]] || { echo "npack executable not found; set NPACK_BIN" >&2; exit 1; }
command -v jq >/dev/null || { echo "jq is required" >&2; exit 1; }

work=$(mktemp -d)
cleanup() { rm -rf -- "$work"; }
trap cleanup EXIT

root="$work/root"
plugin="$root/share/npack-omarchy-nostr-sync/plugin"
mkdir -p "$root/bin" "$plugin/i18n" "$plugin/daemon" "$plugin/bin" \
  "$root/share/icons/hicolor/scalable/apps"

install -m 0755 "$repo_root/packaging/activate-plugin.sh" "$root/bin/npack-omarchy-nostr-sync-activate"
install -m 0755 "$repo_root/packaging/post-install.sh" "$root/share/npack-omarchy-nostr-sync/post-install.sh"

install -m 0644 \
  "$repo_root/manifest.json" \
  "$repo_root/LICENSE" \
  "$repo_root/README.md" \
  "$plugin/"

# Every root QML component is part of the payload. Keep this a glob: the popup
# loads its tabs and subviews by filename, and a missing file fails the whole
# panel with "X is not a type".
for file in "$repo_root"/*.qml; do
  install -m 0644 "$file" "$plugin/$(basename "$file")"
done

install -m 0644 "$repo_root/i18n/en.json" "$plugin/i18n/"

for file in "$repo_root"/daemon/*.mjs; do
  install -m 0644 "$file" "$plugin/daemon/$(basename "$file")"
done
install -m 0755 "$repo_root/daemon/run.sh" "$plugin/daemon/run.sh"

install -m 0755 "$repo_root/bin/omarchy-nostr-sync" "$plugin/bin/omarchy-nostr-sync"
install -m 0755 "$repo_root/bin/omarchy-nostr-sync.mjs" "$plugin/bin/omarchy-nostr-sync.mjs"

install -m 0644 "$repo_root/packaging/npack-omarchy-nostr-sync.svg" \
  "$root/share/icons/hicolor/scalable/apps/npack-omarchy-nostr-sync.svg"

manifest="$work/npack-omarchy-nostr-sync.json"
jq -n \
  --arg publisher "$publisher" \
  --arg version "$version" \
  --arg artifact "npack-omarchy-nostr-sync-${version}-linux-any.npk" \
  --arg date "$(date -u +%F)" \
  '{publisher:$publisher,name:"npack-omarchy-nostr-sync",version:$version,
    artifact:$artifact,sha256:"",dependencies:[],conflicts:[],os:"linux",arch:"any",format:"npk",
    runtime_requires:[],provides:[],
    post_install:[{action:"run-script",path:"share/npack-omarchy-nostr-sync/post-install.sh"}],
    app:{summary:"Encrypted sync between Omarchy desktops over a private LAN Nostr relay",
      description:"An Omarchy bar widget and service that links desktops over a private Nostr relay on the local network. One desktop hosts the relay; others find it with mDNS. Desktops that already hold the same sync identity join automatically when Auto-connect is enabled. Syncs an encrypted identity vault, theme/font/wallpaper, agent identities, session handoff, synced folders through a local GRASP git server, machine parity, and a generic namespaced key/value store. Documents are NIP-44 encrypted end to end (NIP-34 folder announcements are plaintext on the LAN relay). Requires npack 0.13.0 or newer. Install with npack --user and allow post-install-script to add and enable the widget automatically. A system install or a pre-existing unmanaged copy needs npack-omarchy-nostr-sync-activate.",
      homepage:"https://github.com/imattau/npack-omarchy-nostr-sync",license:"MIT",
      categories:["Omarchy-Plugins","Network","Security"],
      icon:"share/icons/hicolor/scalable/apps/npack-omarchy-nostr-sync.svg",
      release_date:$date}}' > "$manifest"

mkdir -p "$root/.npack"
cp "$manifest" "$root/.npack/manifest.json"
cat > "$root/.npack/path-allow.txt" <<'ALLOW'
/tmp
/usr/bin/node
/usr/local/bin/node
/usr/share/omarchy
ALLOW

"$npack_bin" pack "$root" --output "$output_dir/npack-omarchy-nostr-sync-${version}-linux-any.npk" --strict
"$npack_bin" manifest "$output_dir/npack-omarchy-nostr-sync-${version}-linux-any.npk" \
  --output "$output_dir/npack-omarchy-nostr-sync-${version}.manifest.json"
(
  cd "$output_dir"
  sha256sum "npack-omarchy-nostr-sync-${version}-linux-any.npk" > SHA256SUMS
)
