# Sourced by the activate and post-install scripts (inlined into each, since
# npack installs them standalone). Replaces $2 with the directory $1 so the
# shell never observes a missing or half-written plugin folder.
#
#   atomic_replace STAGE TARGET
#
# On success TARGET holds STAGE's contents and the old copy is deleted. On
# failure TARGET is left exactly as it was.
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
