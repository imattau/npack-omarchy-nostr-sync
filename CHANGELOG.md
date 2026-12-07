# Changelog

## 0.11.5

- AI-Assisted Folder Commits & Conflict Resolution: added opt-in `aiCommits` (commit messages generated from staged diffs) and `mergePeerWithAi` (automatic resolution when `conflicts.ai === "auto"` or on-demand **Resolve with AI** button in `FoldersTab.qml`), reusing `daemon/aiconflict.mjs` secret-detection and headless agent safeguards.

## 0.11.4

- Test: `daemon/test/e2e-remote.sh` now configures a synced folder (`~/syncbox`) so `onFolderChange()` triggers during public-relay `EOSE`, `endpoint:` announcements, and `probeRemoteEndpoints` are covered end-to-end.

## 0.11.3

- Fix: `engine.onFolderChange` in `daemon/sync-daemon.mjs` now handles calls with no `folder` argument (triggered by public-relay `EOSE`, `endpoint:` announcements, and `probeRemoteEndpoints`) by calling `scheduleFolderSync()`, preventing an uncaught `TypeError: Cannot read properties of undefined (reading 'deleted')` crash on startup/sync.

## 0.11.2

- Remote Direct Endpoint Auto-Wiring: Remote machines now automatically probe Home's gift-wrapped `endpoint:` announcement (`probeTcpEndpoint` / `probeRemoteEndpoints` in `daemon/engine.mjs`) and route `relayUrl()`, `graspBaseUrl()`, and `blossomBaseUrl()` through it when reachable, falling back cleanly to public relays when unreachable.

## 0.11.1

- Auto-commit folder changes: `autoCommitWorktree` in `daemon/folders.mjs` and `daemon/foldersync.mjs` automatically stages and commits dirty/untracked local changes before snapshotting and merging peer changes so folder sync no longer stalls waiting for manual commits.
- Faster & remote-aware automatic folder sync: `folderTimer` in `daemon/sync-daemon.mjs` now runs every 45 seconds (down from 3 minutes) and uses `engine.isConnected()` so automatic folder sync runs in Remote mode as well as Home mode; incoming `endpoint:` and public-relay `EOSE` events also trigger folder sync.

## 0.11.0

- Remote Sync over Public Relays: sync across public Nostr relays (`wss://nostr-01.yakihonne.com`, `wss://relay.ditto.pub`, `wss://relay.primal.net`, plus any configured NIP-65 relays) using NIP-59 gift-wrapped events (`kind 1059` + `kind 13` seal + ephemeral keys) so metadata and persistent machine keys stay hidden.
- NAT Traversal & External IP Discovery: added `daemon/nat.mjs` with UPnP IGD + NAT-PMP router port mapping and STUN (RFC 5389) → HTTPS IP-echo fallback when the router does not report an outside-facing IP.
- Home / Remote Switch: added a one-click **Home | Remote** toggle in `SyncPopup.qml` and `MeshTab.qml`, bar tooltip indicator in `BarWidget.qml`, and `relay home` / `relay remote` / `relay nat` / `relay public` CLI commands.
- Fix: clicking **Browse…** on Synced Folders now closes the popup before opening `FolderDialog` and automatically reopens the dashboard on accept/cancel, preventing the picker from opening behind the layer-shell popup.

## 0.10.4

- Fix: timed-out `git` commands in Synced Folders (such as `git add -A` on very large directories) now report `git <cmd> timed out after <duration>` instead of a generic `Command failed: git -C ...` error, and `snapshotWorktree` cleans up leftover `.lock` files on its temporary index.
- Fix: `syncFolderNow` awaits `isGitRepo` and preserves `exists` / `isRepo` status when a sync fails.
- Fix: `npack` post-install and activation scripts now disable the plugin, stop the daemon, wait for exit, and terminate any lingering `sync-daemon.mjs` processes and their direct children before replacing the plugin; daemon shutdown also stops `clipboardWatcher`.

## 0.10.3

- Fix: the Publish Note button in Compose no longer hangs off the card edge; the relay field shrinks to make room for it.
- Fix: on the Synced Folders tab, the Remove button stayed inside the card when Create & pull was shown, and the Add folder fields size against their real buttons.
- Fix: identity rows in the vault keep every action button (Post as, Relays, Set Sync, Rename, Delete) inside the card when more than one identity exists.
- Fix: NIP-65 relay input and the Dashboard peer/sharing rows size against their real trailing controls.

## 0.10.2

- Fix: a config created before Synced Folders existed loaded without a `sync.folders` value, so adding a folder failed with "Folder sync is turned off." Migration now defaults `folders` to on, like the other sharing options.
- The Dashboard's "What Syncs" card has a Synced Folders switch, and the Synced Folders tab shows a banner with a Turn on button while folder sync is off.

## 0.10.1

- Fix: the 0.10.0 npack payload shipped `SyncPopup.qml` without the tab and subview QML files it loads (`InviteView.qml`, `Nip65View.qml`, `SessionsTab.qml`, `ParityTab.qml`, and the rest), so the panel failed to load with "X is not a type". The packager now copies every root `*.qml` component instead of a hand-maintained list, and the release archive is checked to contain all 17.

## 0.10.0

- Synced Folders: a new panel tab and `folders` commands carry chosen folders between desktops as git snapshots. Two-way, push-only or pull-only per folder; auto sync; exclude patterns; per-desktop opt-in; visible conflicts with Keep mine / Use theirs / Try again.
- A local GRASP-01 git server (with NIP-98 access) now runs beside the LAN relay on the same port. It serves `git http-backend` at `/<npub>/<identifier>.git`, requires NIP-98 from a paired desktop, creates repositories from folder documents or signed NIP-34 announcements, and sets HEAD from repository state. Folder announcements and state events are published to the LAN relay; no public GRASP is contacted.
- Git work is done without touching the user's branch, index or staged state: snapshots are built in a temporary index and written to `refs/heads/nostr-sync/<device>-<id>`, then pushed. Pulls merge peers only when the tracked work tree is clean and no untracked file would be overwritten. A conflicting merge is aborted and recorded, so nothing is left half-merged.
- Tests: `daemon/test/folders.test.mjs` (path safety, excludes, snapshot isolation, git smart HTTP push/fetch/auth, conflict abort), `foldersync.test.mjs` (two desktops exchange a folder through a real GRASP and resolve a conflict), and `test/e2e-folders.sh` (two real daemons: folder document, initial pull, push, pull, conflict and resolution).

## 0.9.3

- A terminal running a program the capture does not recognise (for example an agent CLI under the `org.omarchy.agent` window) is now recorded as a plain terminal in its working directory, so resume reopens it instead of skipping it as "not a terminal".

## 0.9.2

- Fix: the periodic session push skipped an unchanged session even when the plugin had been updated, so an updated desktop never published its new version and diagnostics. The plugin version now counts as a change.

## 0.9.1

- Each session now carries its plugin version and a small capture diagnostic (did hyprctl answer, how many windows and processes were visible, which programs sit under each window). `session list` shows them, so an empty capture on another desktop can be explained without running anything there.

## 0.9.0

- Pairing is automatic: a desktop that publishes something we can decrypt holds the same group key (same npub), so it is paired without `pair add` / `pair join`. A desktop you revoke stays revoked (it is not paired again), and key rotation reaches every paired desktop. `pair add` / `pair join` remain for bringing in a desktop that does not have the group key yet. e2e: `test/e2e-autopair.sh`.

## 0.8.8

- Simpler panel: the sidebar shows Dashboard, Sessions and Desktops. Compose Note, Identity Vault, Mesh & Relays and Shared Store sit behind a "More" button.
- The "Parity, Pairing & Conflicts" tab is now "Desktops". It shows what is missing here and the clipboard switches. Conflicts appear only when there is one. Pairing, revoke and key rotation sit behind "Advanced: pairing & access".

## 0.8.7

- Install plan skips a package that conflicts with one already installed on this desktop (for example `chatgpt-bin` vs the ChatGPT desktop app, which both provide `chatgpt`), and says why, instead of failing the install.

## 0.8.6

- Install plan: one command per package, so one unavailable or conflicting package no longer fails the whole batch (it used to: `target not found` on a single package aborted all eight). Each package is routed by where THIS desktop can get it (repo, AUR, or neither, which is shown as skipped), and the terminal ends with a list of what failed.

## 0.8.5

- The install terminal falls back to a detached direct launch when Hyprland is unavailable (0.8.4 only used Hyprland and broke environments without it).

## 0.8.4

- Fix: the terminal opened by "Review & install" closed itself after 5 seconds (the launcher was killed by a timeout). It is now launched through Hyprland like any other window.

## 0.8.3

- Sessions follow the group automatically: each desktop publishes its session shortly after start and whenever it changes (checked every 2 minutes), with no manual `session push`. Periodic pushes describe the desktop only; uncommitted work is uploaded when it is parked (lock/suspend). A "Continue from <device>?" prompt appears for a parked desktop or on unlock, not for routine updates. Turn off with `omarchy-nostr-sync session auto off`. Existing configs are switched to automatic once.

## 0.8.2

- Ignore and drop session/inventory documents that predate machine-key identity (they showed up as a second "local" desktop).

## 0.8.1

- Desktops are identified by machine key, not device name. Two desktops with the same name (a common default) no longer overwrite each other's sessions, inventory or clipboard, and are shown with a short id.

## 0.8.0

Seamless machine swapping (see PLAN.md for the full list and known limits).

- Session handoff: capture open windows, terminals, Claude Code sessions and git state; resume on another desktop (`session ...`), with automatic push on lock/suspend (opt-in).
- Machine parity: inventory of packages, AUR, web apps and themes; reviewable install plan that never runs without confirmation (`inventory ...`, `profile ...`).
- Dotfiles: three-way merge, per-host sections, config history, optional AI conflict help (off by default).
- Trust and reach: pairing by npub, relay auth (NIP-42, opt-in), group key rotation, extra relays with a persistent outbox, hybrid logical clock for store writes with visible conflicts.
- Opt-in clipboard sync (off by default; refuses secrets).
- Activity feed with undo; "Continue from <device>?" notifications.
- Reliability: daemon restart backoff, orphaned avahi reaper, atomic plugin activation scripts in `packaging/`.
- Panel split into tab files; new Sessions and "Parity, Pairing & Conflicts" tabs.

Upgrade notes: nothing changes in how existing desktops sync until you turn features on. `pair enforce on` locks the relay to paired desktops, so pair every desktop first. npack must ship `packaging/` for the atomic activation fix to survive `npack update`.
