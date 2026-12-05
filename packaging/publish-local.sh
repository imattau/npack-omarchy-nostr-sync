#!/usr/bin/env bash
# Publish the built package with the publisher key, without GitHub Actions.
#
# The key is the Nostr secret key for the manifest publisher (npub1g3vdg…).
# It is read from NOSTR_SECRET_KEY, or prompted for without echo. Use
# `npack register` once instead if you prefer the OS credential store.
set -euo pipefail

repo_root=$(cd "$(dirname "$0")/.." && pwd)
version=${1:-$(jq -r .version "$repo_root/manifest.json")}
manifest="$repo_root/package-output/npack-omarchy-nostr-sync-${version}.manifest.json"

if [[ ! -f $manifest ]]; then
  echo "Missing $manifest; run packaging/build-npk.sh first" >&2
  exit 1
fi

key=${NOSTR_SECRET_KEY:-}
if [[ -z $key ]]; then
  printf 'Publisher secret key (nsec or 64-hex, input hidden): ' >&2
  IFS= read -rs key
  printf '\n' >&2
fi
if [[ -z $key ]]; then
  echo "No publisher key supplied" >&2
  exit 1
fi

exec npack publish "$manifest" --secret-key "$key" "${@:2}"
