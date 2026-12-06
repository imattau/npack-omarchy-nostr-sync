# Nostr Sync

A bar widget and service that links Omarchy desktops over a **private Nostr relay on your LAN**. One desktop hosts the relay; the others find it with mDNS (Avahi). Desktops that already hold the same sync identity can link on discovery with no further steps.

Everything the relay stores is encrypted end to end with [NIP-44](https://github.com/nostr-protocol/nips/blob/master/44.md), so the relay only ever sees ciphertext.

## What syncs

- **Identity vault** — any number of Nostr identities (npub/nsec) with labels. One is the **sync identity**; its key encrypts the group's documents. Keys are added, renamed, deleted, and chosen from the panel, and the vault is mirrored to every desktop in the group.
- **Look & feel** — theme, monospace font, wallpaper, and (on request) the bar layout from `shell.json`. A remote look is applied only if the theme is installed and the wallpaper exists locally; bar layout is applied only when you click **Apply bar layout**.
- **Agent identities** — the agent records in `~/.config/NCC Browser/automation-settings.json` (the same identities the Nostr Navigator Omarchy plugin uses). MCP endpoints and tokens are machine-specific, so they are never copied; the local `lostcause.ncc-browser` plugin is asked to rewrite this machine's MCP configs with its own endpoint after a merge.
- **Generic store** — namespaced key/value documents other plugins and scripts can read and write. It is mirrored to `~/.config/omarchy/nostr-sync/store.json` as `{ "namespace/key": value }`.

## Requirements

- Omarchy with the Quickshell shell.
- Node.js 20 or newer (`node` on `PATH`, or `/usr/bin/node`).
- Avahi for LAN discovery (`avahi-daemon`, `avahi-publish-service`, `avahi-browse`). Without it, paste the relay address and key by hand.

No npm packages are used at runtime: the daemon implements secp256k1/BIP-340, NIP-19, NIP-44, and the WebSocket protocol with Node's standard library.

## Install

### From npack

Install into the user prefix and grant the signed post-install hook, which adds and enables the plugin automatically (requires npack 0.13.0 or newer):

```sh
npack install --user \
  --allow-capability post-install-script \
  npub1g3vdg46zq7xpkmtdnta7l8u9684zd2p4e9wrp3xd7wv4xk7vq03svh653x/npack-omarchy-nostr-sync
```

The hook copies the plugin to `~/.config/omarchy/plugins/`, validates it, and enables it in the right bar section. If a copy already exists and was not installed by npack, the hook leaves it alone and prints the manual command. A system install does not run the hook; use the activation command:

```sh
npack-omarchy-nostr-sync-activate
```

Update with the same capability:

```sh
npack update --user --allow-capability post-install-script npack-omarchy-nostr-sync
```

### From the plugin folder

```sh
omarchy plugin enable lostcause.nostr-sync
omarchy bar put lostcause.nostr-sync --section right
```

The plugin is both a bar widget and a service, so the daemon runs whenever the plugin is enabled, even if the widget is not placed on the bar.

## First desktop

1. Open the panel. The first run creates a sync identity. The default relay mode is **Auto**: with no compatible relay on the network, this desktop hosts one on port `7777`.
2. The panel shows the LAN address, e.g. `ws://192.168.1.20:7777`, and Avahi advertises it as `_omarchy-sync._tcp`.
3. If another desktop should join, it either already has the same sync identity or you send it an invite (**Invite another desktop**).

If port `7777` is taken, set another port under Relay → Host.

Omarchy enables `ufw` by default, which drops incoming LAN connections on port `7777/tcp` and causes joining desktops to time out. Open the relay port on any desktop that may host:

```bash
sudo ufw allow 7777/tcp
```

## Joining desktop

**If both desktops already use the same signer** (the same npub and nsec), there is nothing to paste. Turn on **Auto-connect** under Relay on the new desktop and leave it in **Auto** mode. It discovers the existing relay, recognises that it advertises its own sync identity, and joins. No relay address, no invite, no approval step.

**If this desktop does not have the identity yet**, open the panel, choose **Join**, then **Join a sync group**, and paste the sync key from the host. The relay address is discovered on the LAN; if discovery is unavailable, paste the address too.

The **npub identifies** the group. Reading the group's NIP-44 documents requires the matching secret: the nsec, or a signer that can use it. Discovery alone does not grant access; the invite is that secret.

### Auto mode

- **Auto** hosts when no compatible relay is visible.
- With **Auto-connect** on, Auto joins the best discovered relay that advertises the same sync identity, and stops hosting.
- If the hosting desktop disappears, another Auto + Auto-connect desktop takes over hosting after discovery notices, so the group keeps working.
- If two Auto desktops start together, the one whose relay started earlier keeps hosting (then device name, then instance id); the other yields and joins. They converge without manual steps.

### Auto-connect (off by default)

**Auto-connect** is the opt-in switch for automatic joining. It only considers relays advertising the **same sync identity** this desktop is already using. It never joins an unrelated relay and never imports a key on its own. Turn it on under Relay (Auto or Join mode), or:

```sh
omarchy-nostr-sync relay autoconnect on
```

## Panel

Left-click the bar icon opens the panel; right-click runs a sync now. The panel is split into four cards — **Relay**, **Connections**, **Sharing**, and **Identity vault** — plus a fixed footer with the last-sync time and **Sync now**. **Connections** shows the relay's client count and which other desktops are online, with their device name and last-seen time. Relay role buttons, auto-connect, and the three sharing switches are grouped by purpose; **Invite**, **Join**, **Add identity**, and **Rename** each open a dedicated view with a back button, so typing and pairing never mix with the status read-out. Dynamic text is rendered as plain text, so labels and errors from another desktop cannot inject markup.

Each desktop publishes a small encrypted presence document every 30 seconds. Presence carries only the device name and a timestamp, is NIP-44 encrypted to the sync identity, and exists so the Connections card can distinguish online desktops from ones last seen earlier.

## CLI

The bundled CLI talks to the same control socket as the widget:

```sh
omarchy-nostr-sync status
omarchy-nostr-sync device "Laptop"
omarchy-nostr-sync invite
omarchy-nostr-sync join <nsec> [ws://relay:7777] [label]
omarchy-nostr-sync relay auto | host | join [url] | off | port 7777 | autoconnect on|off
omarchy-nostr-sync relay remote <wss-url> [https-blossom-url]
omarchy-nostr-sync relay off-lan on|off
omarchy-nostr-sync identity generate "Work key"
omarchy-nostr-sync identity import <nsec> "Label"
omarchy-nostr-sync identity default <pubkey>
omarchy-nostr-sync identity delete <pubkey>
omarchy-nostr-sync identity reveal <pubkey>
omarchy-nostr-sync store set notes:todo '{"text":"ship it"}'
omarchy-nostr-sync store get notes:todo
omarchy-nostr-sync store list | conflicts | resolve <ns/key> local|remote
omarchy-nostr-sync look push | apply
omarchy-nostr-sync apply-bar
omarchy-nostr-sync blob put <file> | get <sha256> <out> [key iv tag] | list
omarchy-nostr-sync snapshot list [look|ai-configs|dotfiles] | restore <category> <id>
omarchy-nostr-sync drop clip | file <path> | screenshot | pull [id] [--copy] | list | clear
omarchy-nostr-sync dotfiles apply | diff <id> | history <id> | conflicts | resolve <id> mine|theirs|ai | accept <id>
omarchy-nostr-sync dotfiles ai off|ask|auto [default|claude|codex|opencode]
omarchy-nostr-sync handoff push [repo-path] [note] | pull [id] [repo-path] | list
omarchy-nostr-sync session push [note] | list | show <device> | resume [device] [--dry-run] | auto on|off
omarchy-nostr-sync relay mirror [add|remove <wss://relay>]   # extra relays carrying the same ciphertext; queued while offline
omarchy-nostr-sync clipboard [send|receive on|off]      # live clipboard sync, off by default; short plain text only, secrets and password-manager copies are never sent
omarchy-nostr-sync pair                                  # this desktop's npub, paired desktops
omarchy-nostr-sync pair add <npub> [name]                # host: allow a new desktop and send it the group key (wrapped to its npub)
omarchy-nostr-sync pair join <ws://host:7777> <host-npub> # new desktop: wait for the host, then join
omarchy-nostr-sync pair revoke <npub> | pair enforce on|off
omarchy-nostr-sync pair rotate                           # host: new group key, wrapped only to desktops still paired (use after revoke)
omarchy-nostr-sync activity | activity undo [index]   # what other desktops changed here, with undo
omarchy-nostr-sync inventory push | list | diff [device] | install [device] [--only=packages,aur,webapps,themes] [--yes]
omarchy-nostr-sync profile | profile tag add|remove <tag> | profile exclude add|remove packages|webapps|themes <value> | profile system on|off
omarchy-nostr-sync sync-now
```

Run it as `~/.config/omarchy/plugins/lostcause.nostr-sync/bin/omarchy-nostr-sync` if it is not on your `PATH`.

Store lookups do not require the daemon: other programs can read `~/.config/omarchy/nostr-sync/store.json`.

## Files

- `~/.config/omarchy/nostr-sync/config.json` — sync identity, identity vault, relay and sync settings (`0600`).
- `~/.config/omarchy/nostr-sync/store.json` — flat mirror of the generic store.
- `~/.local/state/omarchy/nostr-sync/relay-events.json` — relay event store (`0600`), capped at 5000 events.
- `~/.local/state/omarchy/nostr-sync/daemon.log` — daemon log.
- `$XDG_RUNTIME_DIR/omarchy-nostr-sync.sock` — control socket (`0600`).

## Security model

- The relay binds `0.0.0.0` on the LAN so other desktops can reach it. Do not forward that port on your router.
- Every document is NIP-44 encrypted to the sync identity and signed by the sending machine's own keypair. A member without the sync identity can fetch the ciphertext but cannot read it.
- The relay is a plain NIP-01 store: it verifies event ids/signatures, caps frames and stored events, and keeps only the newest replaceable version. It does not authenticate subscriptions; privacy comes from encryption, not from the relay.
- Anyone who obtains the sync key can read the vault, including every identity's nsec. Treat the invite as a secret and rotate identities if it leaks.
- Relay authentication (NIP-42) is not implemented yet: the relay accepts signed events from any LAN host and relies on NIP-44 for confidentiality. NIP-42, not NIP-98, is the relay-auth NIP; NIP-98 is HTTP-only and would apply only if the relay grew an HTTP enrollment API.
- Identity deletion is a synced tombstone. Deleting the sync identity itself is refused; choose another default first.
- Changing the sync identity starts a **new sync group** for that desktop. Other desktops must switch to the same identity to continue sharing.

## Limitations

- Sync is LAN-only for now; there is no Tor, Nostr DM, or public-relay transport.
- The generic store is last-write-wins with device clocks; a machine with a badly skewed clock can win conflicts it should lose.
- Agent deletions are not propagated (only additions and identity updates).
- Bar layout is explicit because plugin ids and widget availability differ between desktops.
- Themes and wallpapers that are not installed locally are skipped rather than installed.

## Development

```sh
cd daemon
node --test test/
omarchy plugin validate ..
omarchy agent look plugin ..
```

The tests pin the cryptography against published vectors (BIP-340 and NIP-44 v2), exercise the relay, and run two engines that exchange an encrypted store document and an unrelated engine that cannot read it.

`OMARCHY_SYNC_DRY_RUN=1` makes look/agent application a no-op, for tests. `OMARCHY_SYNC_SOCKET` overrides the control socket path.

## Send to another desktop from a keybinding

No binding is added for you. To send this desktop's session on a key, add to
`~/.config/hypr/bindings.conf`:

    bindd = SUPER ALT, S, Send session to other desktops, exec, omarchy-nostr-sync session push
