import QtQuick
import QtQuick.Controls as Controls
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui

// Dashboard popup behind the bar icon.
// Split-pane layout (left navigation rail + top account hero + two-column
// composer & mesh status workspace) styled with the dark-glass obsidian theme.
Item {
  id: root

  property Item anchorItem: null
  property var bar: null
  property var status: ({})
  property bool open: false
  property var actionError: ""
  property var inviteInfo: null
  property var publishInfo: null

  signal send(var payload)
  signal copy(string text)
  signal closed()
  signal reopen()

  // ----------------------------------------------------------- status slices
  readonly property var relay: status && status.relay ? status.relay : ({})
  readonly property var sync: status && status.sync ? status.sync : ({})
  readonly property var blossom: status && status.blossom ? status.blossom : ({})
  readonly property var drops: status && status.drops ? status.drops : []
  readonly property var identities: status && status.identities ? status.identities : []
  readonly property var discovered: relay && relay.discovered ? relay.discovered : []
  readonly property var peerList: status && status.peers && status.peers.list ? status.peers.list : []
  readonly property int peersOnline: status && status.peers ? Number(status.peers.online) || 0 : 0
  readonly property int relayClients: Number(relay.clients) || 0
  readonly property var space: status && status.space ? status.space : ({})
  readonly property var nip65Map: status && status.nip65 ? status.nip65 : ({})
  readonly property var recentActivity: status && status.recentActivity ? status.recentActivity : []
  readonly property var storeEntries: status && status.store ? status.store : ({})

  readonly property bool autoMode: relay.mode === "auto"
  readonly property bool joining: relay.mode === "join"
  readonly property bool hosting: relay.hosting === true || relay.mode === "host"
  readonly property bool relayOff: relay.mode === "off"
  readonly property bool isRemoteMode: (relay.networkMode || "home") === "remote"
  readonly property bool connected: relay.connected === true
  readonly property bool synced: sync.synced === true
  readonly property bool discoveryVisible: joining || autoMode

  // ------------------------------------------------ dashboard-1 dark-glass theme
  readonly property color bgBase: "#0D1117"
  readonly property color bgSidebar: "#0B0F14"
  readonly property color bgCard: "#161B22"
  readonly property color bgElevated: "#1C222B"
  readonly property color borderSubtle: "#30363D"
  readonly property color fg: "#F0F6FC"
  readonly property color muted: "#8B949E"
  readonly property color faint: "#6E7681"
  readonly property color cyan: "#38BDF8"
  readonly property color violet: "#A855F7"
  readonly property color emerald: "#22C55E"
  readonly property color amber: "#F59E0B"
  readonly property color urgent: "#F85149"

  readonly property int pad: Style.space(14)
  readonly property int gap: Style.space(12)

  // ---------------------------------------------------------------- UI state
  // Children living in other files reach these two through the popup.
  readonly property var filePickerItem: filePicker
  readonly property var deleteTimer: deleteConfirmTimer

  property string view: "main"           // main | add | invite | join | rename
  property bool showMore: false
  property string activeTab: "dashboard" // dashboard | folders | compose | vault | sessions | parity | mesh | store
  property string localError: ""
  property string copiedKey: ""
  property string confirmDelete: ""
  property string revealedPubkey: ""
  property string publishNotice: ""

  // Composer state
  property string composerPubkey: ""
  property string noteDraft: ""
  property string tagDraft: ""
  property var noteTags: ["omarchy", "nostr"]
  property var attachments: []           // [{ name, path, size }]
  property string attachmentPathDraft: ""
  property bool showAttachmentInput: false
  property bool publishToLan: true
  property bool useNip65Relays: true
  property string customRelayDraft: ""
  property var extraRelays: []

  // NIP-65 subview state
  property string nip65TargetPubkey: ""
  property string nip65TargetLabel: ""
  property string nip65TargetNpub: ""
  property var nip65DraftRelays: []
  property string nip65UrlDraft: ""
  property bool nip65ReadDraft: true
  property bool nip65WriteDraft: true

  // Subview form state
  property string generateLabel: ""
  property string importLabel: ""
  property string addNsec: ""
  property string joinNsec: ""
  property string urlDraft: ""
  property string selectedRelay: ""
  property string renameTarget: ""
  property string renameLabel: ""
  property string portDraft: ""
  property string remoteUrlDraft: ""
  property string remoteBlossomDraft: ""
  property string deviceNameDraft: ""
  property string storeKeyDraft: ""
  property string storeValDraft: ""

  readonly property var activeSigner: {
    var list = root.identities || []
    if (list.length === 0) return null
    for (var i = 0; i < list.length; i++) {
      if (list[i].pubkey === root.composerPubkey) return list[i]
    }
    for (var j = 0; j < list.length; j++) {
      if (list[j].isDefault === true) return list[j]
    }
    return list[0]
  }

  readonly property string errorText: String(
    root.actionError
      || root.localError
      || (root.relay && root.relay.error)
      || (root.sync && root.sync.lastError)
      || ""
  )

  readonly property color statusColor: root.errorText !== ""
    ? root.urgent
    : root.synced
      ? root.emerald
      : root.connected
        ? root.cyan
        : root.amber

  readonly property string relayStatusLabel: root.relayOff
    ? "Relay: Paused"
    : root.isRemoteMode
      ? (root.relay.publicConnected ? "Remote: Gift-Wrapped Relays" : "Remote: Connecting Relays...")
      : root.hosting
        ? (root.autoMode ? "LAN Relay: Auto-Host" : "LAN Relay: Hosting")
        : root.connected
          ? "LAN Relay: Joined"
          : "LAN Relay: Searching"

  readonly property string relayAddress: root.isRemoteMode
    ? ((root.relay.publicRelays ? root.relay.publicRelays.length : 0) + " public relay(s)")
    : root.hosting
      ? (root.relay.lanUrl || "ws://127.0.0.1:" + (root.relay.port || 7777))
      : (root.relay.url || "Discovering on LAN...")

  readonly property string viewTitle: root.view === "add"
    ? "Add Signer to Vault"
    : root.view === "invite"
      ? "Invite Another Desktop"
      : root.view === "join"
        ? "Join a Sync Group"
        : root.view === "rename"
          ? "Rename Signer"
          : root.view === "nip65"
            ? "NIP-65 Relay List"
            : ""

  Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  function close() { root.closed() }

  function request(name, extra) {
    var payload = { cmd: String(name) }
    if (extra) for (var key in extra) payload[key] = extra[key]
    root.send(payload)
  }

  function copyWithFeedback(key, value) {
    if (!value) return
    root.copy(String(value))
    root.copiedKey = key
    copiedTimer.restart()
  }

  function openView(name) {
    root.localError = ""
    root.confirmDelete = ""
    if (name === "add") {
      root.addNsec = ""
      root.generateLabel = ""
      root.importLabel = ""
    } else if (name === "join") {
      root.joinNsec = ""
      root.urlDraft = ""
      root.selectedRelay = ""
    } else if (name === "invite") {
      root.request("invite")
    }
    root.view = name
  }

  function openRename(identity) {
    root.renameTarget = String(identity.pubkey || "")
    root.renameLabel = String(identity.label || "")
    root.openView("rename")
  }

  function signerNip65Relays(pubkey) {
    if (!pubkey || !root.nip65Map || !root.nip65Map[pubkey]) return []
    var list = root.nip65Map[pubkey].relays
    return Array.isArray(list) ? list : []
  }

  function signerWriteRelays(pubkey) {
    var list = root.signerNip65Relays(pubkey)
    var out = []
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].write !== false && list[i].url) out.push(list[i].url)
    }
    return out
  }

  function openNip65(identity) {
    if (!identity || !identity.pubkey) return
    root.nip65TargetPubkey = String(identity.pubkey)
    root.nip65TargetLabel = String(identity.label || "Signer")
    root.nip65TargetNpub = String(identity.npub || "")
    root.nip65DraftRelays = root.signerNip65Relays(identity.pubkey).map(function(r) {
      return { url: r.url, read: r.read !== false, write: r.write !== false }
    })
    root.nip65UrlDraft = ""
    root.nip65ReadDraft = true
    root.nip65WriteDraft = true
    root.openView("nip65")
  }

  function addNip65Relay() {
    var u = root.nip65UrlDraft.trim()
    if (!u || (u.indexOf("ws://") !== 0 && u.indexOf("wss://") !== 0)) {
      root.localError = "Relay URL must start with ws:// or wss://"
      return
    }
    root.localError = ""
    var next = root.nip65DraftRelays.slice()
    for (var i = 0; i < next.length; i++) {
      if (next[i].url === u) {
        next[i] = { url: u, read: root.nip65ReadDraft, write: root.nip65WriteDraft }
        root.nip65DraftRelays = next
        root.nip65UrlDraft = ""
        return
      }
    }
    next.push({ url: u, read: root.nip65ReadDraft, write: root.nip65WriteDraft })
    root.nip65DraftRelays = next
    root.nip65UrlDraft = ""
  }

  function toggleNip65Flag(index, field) {
    var next = root.nip65DraftRelays.slice()
    if (!next[index]) return
    var item = { url: next[index].url, read: next[index].read, write: next[index].write }
    item[field] = !item[field]
    if (!item.read && !item.write) item[field] = true
    next[index] = item
    root.nip65DraftRelays = next
  }

  function removeNip65Relay(index) {
    var next = []
    for (var i = 0; i < root.nip65DraftRelays.length; i++) {
      if (i !== index) next.push(root.nip65DraftRelays[i])
    }
    root.nip65DraftRelays = next
  }

  function saveNip65() {
    if (!root.nip65TargetPubkey) return
    root.request("nip65.set", {
      pubkey: root.nip65TargetPubkey,
      relays: root.nip65DraftRelays,
      publish: true
    })
    root.view = "main"
  }

  onNip65MapChanged: {
    if (root.view === "nip65" && root.nip65TargetPubkey) {
      var updated = root.signerNip65Relays(root.nip65TargetPubkey)
      if (updated.length > 0 && root.nip65DraftRelays.length === 0) {
        root.nip65DraftRelays = updated.map(function(r) {
          return { url: r.url, read: r.read !== false, write: r.write !== false }
        })
      }
    }
  }

  function back() {
    root.localError = ""
    root.confirmDelete = ""
    root.view = "main"
  }

  function shortNpub(npub) {
    var s = String(npub || "")
    if (s.length <= 20) return s
    return s.slice(0, 11) + "..." + s.slice(-5)
  }

  function formatBytes(bytes) {
    var n = Number(bytes) || 0
    if (n < 1024) return n + " B"
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB"
    return (n / (1024 * 1024)).toFixed(1) + " MB"
  }

  function relativeTime(timestamp) {
    var ts = Number(timestamp) || 0
    if (!ts) return "Just now"
    var seconds = Math.max(0, Math.round((Date.now() - ts) / 1000))
    if (seconds < 60) return seconds + "s ago"
    var minutes = Math.round(seconds / 60)
    if (minutes < 60) return minutes + "m ago"
    var hours = Math.round(minutes / 60)
    return hours + "h ago"
  }

  function addTag() {
    var clean = root.tagDraft.trim().replace(/^#+/, "")
    if (!clean) return
    var next = root.noteTags.slice()
    if (next.indexOf(clean) === -1) next.push(clean)
    root.noteTags = next
    root.tagDraft = ""
  }

  function removeTag(tag) {
    var next = []
    for (var i = 0; i < root.noteTags.length; i++) {
      if (root.noteTags[i] !== tag) next.push(root.noteTags[i])
    }
    root.noteTags = next
  }

  function addAttachmentPath(filePath) {
    var p = String(filePath || "").trim()
    if (!p) return
    var parts = p.split("/")
    var name = parts[parts.length - 1] || p
    var next = root.attachments.slice()
    for (var i = 0; i < next.length; i++) {
      if (next[i].path === p) return
    }
    next.push({ name: name, path: p, kind: "local" })
    root.attachments = next
    root.attachmentPathDraft = ""
    root.showAttachmentInput = false
  }

  function removeAttachment(index) {
    var next = []
    for (var i = 0; i < root.attachments.length; i++) {
      if (i !== index) next.push(root.attachments[i])
    }
    root.attachments = next
  }

  function addExtraRelay() {
    var u = root.customRelayDraft.trim()
    if (!u || (u.indexOf("ws://") !== 0 && u.indexOf("wss://") !== 0)) {
      root.localError = "Relay URL must start with ws:// or wss://"
      return
    }
    root.localError = ""
    var next = root.extraRelays.slice()
    if (next.indexOf(u) === -1) next.push(u)
    root.extraRelays = next
    root.customRelayDraft = ""
  }

  function publishNote() {
    root.localError = ""
    var text = root.noteDraft.trim()
    if (!text && root.attachments.length === 0) {
      root.localError = "Write a note or attach a file before publishing."
      return
    }
    var signer = root.activeSigner
    if (!signer || !signer.pubkey) {
      root.localError = "No signer available in your Identity Vault."
      return
    }
    var targetRelays = []
    if (root.publishToLan) targetRelays.push("lan")
    for (var i = 0; i < root.extraRelays.length; i++) targetRelays.push(root.extraRelays[i])

    root.request("note.publish", {
      pubkey: signer.pubkey,
      content: text,
      tags: root.noteTags,
      attachments: root.attachments,
      relays: targetRelays,
      useNip65: root.useNip65Relays
    })
  }

  function submitGenerate() {
    root.request("identity.generate", { label: root.generateLabel.trim() })
    root.generateLabel = ""
    root.view = "main"
    root.activeTab = "vault"
  }

  function submitImport() {
    if (!root.addNsec.trim()) {
      root.localError = "Paste an nsec1... secret key to import."
      return
    }
    root.request("identity.import", { nsec: root.addNsec.trim(), label: root.importLabel.trim() })
    root.importLabel = ""
    root.addNsec = ""
    root.view = "main"
    root.activeTab = "vault"
  }

  function submitRename() {
    if (!root.renameTarget) return
    root.request("identity.rename", { pubkey: root.renameTarget, label: root.renameLabel.trim() })
    root.renameTarget = ""
    root.renameLabel = ""
    root.view = "main"
    root.activeTab = "vault"
  }

  function submitJoin() {
    if (!root.joinNsec.trim()) {
      root.localError = "Paste the sync nsec from your host desktop."
      return
    }
    var url = root.selectedRelay || root.urlDraft.trim()
    root.request("join", { nsec: root.joinNsec.trim(), url: url })
    root.joinNsec = ""
    root.view = "main"
    root.activeTab = "dashboard"
  }

  onPublishInfoChanged: {
    if (!root.publishInfo || !root.publishInfo.eventId) return
    root.noteDraft = ""
    root.attachments = []
    var relays = Array.isArray(root.publishInfo.relays) ? root.publishInfo.relays : []
    var okCount = 0
    for (var i = 0; i < relays.length; i++) if (relays[i] && relays[i].ok) okCount++
    root.publishNotice = relays.length > 0
      ? ("Published (" + okCount + "/" + relays.length + " relays)")
      : ("Published (" + String(root.publishInfo.eventId).slice(0, 10) + "...)")
    publishNoticeTimer.restart()
  }

  onActiveTabChanged: if (mainFlick) mainFlick.contentY = 0
  onViewChanged: if (mainFlick) mainFlick.contentY = 0

  Component.onCompleted: request("status")

  Timer {
    id: copiedTimer
    interval: 1800
    repeat: false
    onTriggered: root.copiedKey = ""
  }

  Timer {
    id: publishNoticeTimer
    interval: 4000
    repeat: false
    onTriggered: root.publishNotice = ""
  }

  Timer {
    id: deleteConfirmTimer
    interval: 3200
    repeat: false
    onTriggered: root.confirmDelete = ""
  }

  Process {
    id: filePicker
    running: false
    command: ["/bin/sh", "-c", "zenity --file-selection --title='Attach Media or File' 2>/dev/null || kdialog --getopenfilename 2>/dev/null"]
    stdout: SplitParser {
      onRead: function(line) {
        var picked = String(line || "").trim()
        if (picked !== "") root.addAttachmentPath(picked)
      }
    }
    onExited: function(code) {
      if (code !== 0 && root.attachments.length === 0) {
        root.showAttachmentInput = true
      }
    }
  }

  // ----------------------------------------------------------------- UI Shell
  PopupCard {
    id: popup
    anchorItem: root.anchorItem
    bar: root.bar
    owner: root
    open: root.open
    contentWidth: popup.fittedContentWidth(Style.space(980))
    contentHeight: popup.fittedContentHeight(Style.space(660), Style.space(760))

    Rectangle {
      anchors.fill: parent
      radius: Style.cornerRadius
      color: root.bgBase
      border.width: 1
      border.color: root.borderSubtle
      clip: true

      Row {
        anchors.fill: parent
        spacing: 0

        // ====================================================== LEFT SIDEBAR
        Rectangle {
          id: sidebar
          width: Style.space(220)
          height: parent.height
          color: root.bgSidebar

          // Right hairline divider
          Rectangle {
            anchors.right: parent.right
            anchors.top: parent.top
            anchors.bottom: parent.bottom
            width: 1
            color: root.borderSubtle
          }

          Column {
            anchors.fill: parent
            anchors.margins: Style.space(14)
            spacing: Style.space(12)

            // App Brand Header
            Row {
              width: parent.width
              spacing: Style.space(10)

              Rectangle {
                width: Style.space(32)
                height: Style.space(32)
                radius: Style.space(8)
                gradient: Gradient {
                  orientation: Gradient.Horizontal
                  GradientStop { position: 0.0; color: root.violet }
                  GradientStop { position: 1.0; color: root.cyan }
                }
                anchors.verticalCenter: parent.verticalCenter

                PlainText {
                  anchors.centerIn: parent
                  text: "󰓦"
                  color: "#FFFFFF"
                  font.family: Style.font.family
                  font.pixelSize: Style.font.heading
                }
              }

              PlainText {
                text: "Nostr Sync"
                color: root.fg
                font.family: Style.font.family
                font.pixelSize: Style.font.title
                font.bold: true
                anchors.verticalCenter: parent.verticalCenter
              }
            }

            // Active Signer Quick-Switcher Pill
            Rectangle {
              width: parent.width
              height: Style.space(38)
              radius: Style.space(8)
              color: root.bgCard
              border.width: 1
              border.color: root.borderSubtle

              Row {
                anchors.fill: parent
                anchors.leftMargin: Style.space(10)
                anchors.rightMargin: Style.space(10)
                spacing: Style.space(6)

                Rectangle {
                  width: Style.space(8)
                  height: Style.space(8)
                  radius: Style.space(4)
                  color: root.cyan
                  anchors.verticalCenter: parent.verticalCenter
                }

                PlainText {
                  width: parent.width - Style.space(28)
                  text: root.activeSigner
                    ? ((root.activeSigner.label || "Signer") + " · " + root.shortNpub(root.activeSigner.npub).slice(0, 10))
                    : "No signer"
                  color: root.fg
                  font.family: Style.font.family
                  font.pixelSize: Style.font.caption
                  font.bold: true
                  elide: Text.ElideRight
                  anchors.verticalCenter: parent.verticalCenter
                }

                PlainText {
                  text: "▾"
                  color: root.muted
                  font.family: Style.font.family
                  font.pixelSize: Style.font.caption
                  anchors.verticalCenter: parent.verticalCenter
                }
              }

              MouseArea {
                anchors.fill: parent
                cursorShape: Qt.PointingHandCursor
                onClicked: {
                  root.view = "main"
                  root.activeTab = "vault"
                }
              }
            }

            // Navigation Menu
            Column {
              width: parent.width
              spacing: Style.space(4)

              Repeater {
                model: {
                  var items = [
                    { id: "dashboard", icon: "󰕮", label: "Dashboard" },
                    { id: "sessions",  icon: "󰍹", label: "Sessions" },
                    { id: "folders",   icon: "󰉋", label: "Synced Folders" },
                    { id: "parity",    icon: "󰏗", label: "Desktops" }
                  ]
                  if (root.showMore) items = items.concat([
                    { id: "compose",   icon: "󰏫", label: "Compose Note" },
                    { id: "vault",     icon: "󰌆", label: "Identity Vault (" + root.identities.length + ")" },
                    { id: "mesh",      icon: "󰒍", label: "Mesh & Relays" },
                    { id: "store",     icon: "󰉋", label: "Shared Store" }
                  ])
                  return items
                }

                delegate: Rectangle {
                  width: parent.width
                  height: Style.space(36)
                  radius: Style.space(8)
                  color: (root.view === "main" && root.activeTab === modelData.id)
                    ? root.bgElevated
                    : (navMouse.containsMouse ? Commons.Util.alpha(root.fg, 0.04) : "transparent")
                  border.width: (root.view === "main" && root.activeTab === modelData.id) ? 1 : 0
                  border.color: root.borderSubtle

                  // Left cyan accent bar on active item
                  Rectangle {
                    visible: root.view === "main" && root.activeTab === modelData.id
                    width: Style.space(3)
                    height: Style.space(18)
                    radius: Style.space(2)
                    color: root.cyan
                    anchors.left: parent.left
                    anchors.leftMargin: Style.space(4)
                    anchors.verticalCenter: parent.verticalCenter
                  }

                  Row {
                    anchors.fill: parent
                    anchors.leftMargin: Style.space(12)
                    anchors.rightMargin: Style.space(10)
                    spacing: Style.space(10)

                    PlainText {
                      text: modelData.icon
                      color: (root.view === "main" && root.activeTab === modelData.id) ? root.cyan : root.muted
                      font.family: Style.font.family
                      font.pixelSize: Style.font.body
                      anchors.verticalCenter: parent.verticalCenter
                    }

                    PlainText {
                      text: modelData.label
                      color: (root.view === "main" && root.activeTab === modelData.id) ? root.fg : root.muted
                      font.family: Style.font.family
                      font.pixelSize: Style.font.body
                      font.bold: root.view === "main" && root.activeTab === modelData.id
                      elide: Text.ElideRight
                      anchors.verticalCenter: parent.verticalCenter
                    }
                  }

                  MouseArea {
                    id: navMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    cursorShape: Qt.PointingHandCursor
                    onClicked: {
                      root.view = "main"
                      root.activeTab = modelData.id
                    }
                  }
                }
              }
            }

            Button {
              text: root.showMore ? "Fewer" : "More"
              bordered: true
              foreground: root.muted
              onClicked: {
                root.showMore = !root.showMore
                if (!root.showMore && ["compose", "vault", "mesh", "store"].indexOf(root.activeTab) >= 0) root.activeTab = "dashboard"
              }
            }

            // Spacer to push LAN relay widget to bottom
            Item {
              width: parent.width
              height: Math.max(Style.space(8), sidebar.height - Style.space(350))
            }

            // Bottom LAN Relay Status Widget
            Rectangle {
              width: parent.width
              height: Style.space(58)
              radius: Style.space(8)
              color: root.bgCard
              border.width: 1
              border.color: root.borderSubtle

              Column {
                anchors.fill: parent
                anchors.margins: Style.space(10)
                spacing: Style.space(4)

                Row {
                  width: parent.width
                  spacing: Style.space(6)

                  Rectangle {
                    width: Style.space(8)
                    height: Style.space(8)
                    radius: Style.space(4)
                    color: root.statusColor
                    anchors.verticalCenter: parent.verticalCenter
                  }

                  PlainText {
                    text: root.relayStatusLabel
                    color: root.fg
                    font.family: Style.font.family
                    font.pixelSize: Style.font.caption
                    font.bold: true
                    elide: Text.ElideRight
                    anchors.verticalCenter: parent.verticalCenter
                  }
                }

                PlainText {
                  width: parent.width
                  text: root.copiedKey === "relayUrl" ? "Copied relay URL!" : root.relayAddress
                  color: root.copiedKey === "relayUrl" ? root.cyan : root.muted
                  font.family: Style.font.monospace || Style.font.family
                  font.pixelSize: Style.font.caption - 1
                  elide: Text.ElideRight
                }
              }

              MouseArea {
                anchors.fill: parent
                cursorShape: Qt.PointingHandCursor
                onClicked: root.copyWithFeedback("relayUrl", root.relayAddress)
              }
            }
          }
        }

        // ==================================================== MAIN WORKSPACE
        Item {
          width: parent.width - sidebar.width
          height: parent.height

          Flickable {
            id: mainFlick
            anchors.fill: parent
            anchors.margins: Style.space(16)
            contentWidth: width
            contentHeight: mainCol.implicitHeight
            flickableDirection: Flickable.VerticalFlick
            clip: true
            boundsBehavior: Flickable.StopAtBounds
            Controls.ScrollBar.vertical: Controls.ScrollBar { policy: Controls.ScrollBar.AsNeeded }

            WheelHandler {
              acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad
              onWheel: (event) => {
                var maxY = Math.max(0, mainFlick.contentHeight - mainFlick.height)
                if (maxY <= 0) return
                var delta = event.pixelDelta.y !== 0 ? event.pixelDelta.y : (event.angleDelta.y * 0.5)
                mainFlick.contentY = Math.max(0, Math.min(maxY, mainFlick.contentY - delta))
                event.accepted = true
              }
            }

            Column {
              id: mainCol
              width: mainFlick.width
              spacing: root.gap

              // ------------------------------------------------ Error Banner
              Rectangle {
                visible: root.errorText !== ""
                width: parent.width
                height: errorRow.implicitHeight + Style.space(14)
                radius: Style.space(8)
                color: Commons.Util.alpha(root.urgent, 0.14)
                border.width: 1
                border.color: Commons.Util.alpha(root.urgent, 0.45)

                Row {
                  id: errorRow
                  anchors.fill: parent
                  anchors.margins: Style.space(10)
                  spacing: Style.space(8)

                  PlainText {
                    text: "󰀦"
                    color: root.urgent
                    font.family: Style.font.family
                    font.pixelSize: Style.font.body
                    anchors.verticalCenter: parent.verticalCenter
                  }

                  PlainText {
                    width: parent.width - Style.space(52)
                    text: root.errorText
                    color: root.fg
                    font.family: Style.font.family
                    font.pixelSize: Style.font.caption
                    wrapMode: Text.Wrap
                    anchors.verticalCenter: parent.verticalCenter
                  }

                  PlainText {
                    text: "✕"
                    color: root.muted
                    font.family: Style.font.family
                    font.pixelSize: Style.font.caption
                    anchors.verticalCenter: parent.verticalCenter
                    MouseArea {
                      anchors.fill: parent
                      cursorShape: Qt.PointingHandCursor
                      onClicked: root.localError = ""
                    }
                  }
                }
              }

              // ---------------------------------------------- Subview Header
              Row {
                visible: root.view !== "main"
                width: parent.width
                spacing: Style.space(10)

                Rectangle {
                  width: Style.space(32)
                  height: Style.space(32)
                  radius: Style.space(8)
                  color: root.bgCard
                  border.width: 1
                  border.color: root.borderSubtle
                  anchors.verticalCenter: parent.verticalCenter

                  PlainText {
                    anchors.centerIn: parent
                    text: "←"
                    color: root.fg
                    font.family: Style.font.family
                    font.pixelSize: Style.font.body
                  }

                  MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.back()
                  }
                }

                PlainText {
                  text: root.viewTitle
                  color: root.fg
                  font.family: Style.font.family
                  font.pixelSize: Style.font.title
                  font.bold: true
                  anchors.verticalCenter: parent.verticalCenter
                }
              }

              // ===================================== HERO ACCOUNT BANNER CARD
              Rectangle {
                visible: root.view === "main"
                width: parent.width
                height: heroContent.implicitHeight + Style.space(22)
                radius: Style.space(12)
                color: root.bgCard
                border.width: 1
                border.color: root.borderSubtle
                clip: true

                // Subtle top gradient accent bar (dashboard-1 cyan/violet)
                Rectangle {
                  anchors.top: parent.top
                  anchors.left: parent.left
                  anchors.right: parent.right
                  height: Style.space(5)
                  gradient: Gradient {
                    orientation: Gradient.Horizontal
                    GradientStop { position: 0.0; color: root.violet }
                    GradientStop { position: 1.0; color: root.cyan }
                  }
                }

                Row {
                  id: heroContent
                  anchors.fill: parent
                  anchors.topMargin: Style.space(14)
                  anchors.bottomMargin: Style.space(12)
                  anchors.leftMargin: Style.space(16)
                  anchors.rightMargin: Style.space(16)
                  spacing: Style.space(14)

                  // Circular Nostr Account Avatar
                  Rectangle {
                    width: Style.space(54)
                    height: Style.space(54)
                    radius: Style.space(27)
                    color: root.bgElevated
                    border.width: 2
                    border.color: root.cyan
                    anchors.verticalCenter: parent.verticalCenter

                    PlainText {
                      anchors.centerIn: parent
                      text: root.activeSigner && root.activeSigner.label
                        ? String(root.activeSigner.label).slice(0, 2).toUpperCase()
                        : "NS"
                      color: root.fg
                      font.family: Style.font.family
                      font.pixelSize: Style.font.heading
                      font.bold: true
                    }
                  }

                  // Account Name, Device Handle, npub Pill
                  Column {
                    width: Math.max(Style.space(180), parent.width - Style.space(430))
                    spacing: Style.space(3)
                    anchors.verticalCenter: parent.verticalCenter

                    Row {
                      spacing: Style.space(6)
                      PlainText {
                        text: root.activeSigner && root.activeSigner.label ? root.activeSigner.label : "Omarchy Nostr"
                        color: root.fg
                        font.family: Style.font.family
                        font.pixelSize: Style.font.title
                        font.bold: true
                        anchors.verticalCenter: parent.verticalCenter
                      }
                      PlainText {
                        text: "󰄬"
                        color: root.cyan
                        font.family: Style.font.family
                        font.pixelSize: Style.font.body
                        anchors.verticalCenter: parent.verticalCenter
                      }
                    }

                    PlainText {
                      text: "@" + (root.status && root.status.deviceName ? root.status.deviceName : "desktop") + ".omarchy"
                      color: root.muted
                      font.family: Style.font.family
                      font.pixelSize: Style.font.caption
                    }

                    Rectangle {
                      width: npubText.implicitWidth + Style.space(14)
                      height: Style.space(22)
                      radius: Style.space(6)
                      color: root.bgBase
                      border.width: 1
                      border.color: root.borderSubtle

                      PlainText {
                        id: npubText
                        anchors.centerIn: parent
                        text: root.copiedKey === "heroNpub"
                          ? "Copied npub!"
                          : (root.activeSigner ? root.shortNpub(root.activeSigner.npub) : "No npub")
                        color: root.copiedKey === "heroNpub" ? root.cyan : root.muted
                        font.family: Style.font.monospace || Style.font.family
                        font.pixelSize: Style.font.caption - 1
                      }

                      MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.PointingHandCursor
                        onClicked: if (root.activeSigner) root.copyWithFeedback("heroNpub", root.activeSigner.npub)
                      }
                    }
                  }

                  // Right Metric Pills + Sync Now CTA
                  Column {
                    width: Style.space(340)
                    spacing: Style.space(6)
                    anchors.verticalCenter: parent.verticalCenter

                    Row {
                      anchors.right: parent.right
                      spacing: Style.space(6)

                      // Home / Remote Laptop Switch
                      Rectangle {
                        height: Style.space(24)
                        width: netModeRow.implicitWidth + Style.space(6)
                        radius: Style.space(12)
                        color: root.bgBase
                        border.width: 1
                        border.color: root.isRemoteMode ? root.violet : root.borderSubtle

                        Row {
                          id: netModeRow
                          anchors.centerIn: parent
                          spacing: Style.space(2)

                          Rectangle {
                            height: Style.space(18)
                            width: homeSwitchTxt.implicitWidth + Style.space(10)
                            radius: Style.space(9)
                            color: !root.isRemoteMode ? Commons.Util.alpha(root.cyan, 0.22) : "transparent"
                            PlainText {
                              id: homeSwitchTxt
                              anchors.centerIn: parent
                              text: "Home"
                              color: !root.isRemoteMode ? root.cyan : root.muted
                              font.family: Style.font.family
                              font.pixelSize: Style.font.caption - 1
                              font.bold: !root.isRemoteMode
                            }
                            MouseArea {
                              anchors.fill: parent
                              cursorShape: Qt.PointingHandCursor
                              onClicked: if (root.isRemoteMode) root.request("relay.set", { networkMode: "home" })
                            }
                          }

                          Rectangle {
                            height: Style.space(18)
                            width: remoteSwitchTxt.implicitWidth + Style.space(10)
                            radius: Style.space(9)
                            color: root.isRemoteMode ? Commons.Util.alpha(root.violet, 0.25) : "transparent"
                            PlainText {
                              id: remoteSwitchTxt
                              anchors.centerIn: parent
                              text: "Remote"
                              color: root.isRemoteMode ? root.violet : root.muted
                              font.family: Style.font.family
                              font.pixelSize: Style.font.caption - 1
                              font.bold: root.isRemoteMode
                            }
                            MouseArea {
                              anchors.fill: parent
                              cursorShape: Qt.PointingHandCursor
                              onClicked: if (!root.isRemoteMode) root.request("relay.set", { networkMode: "remote" })
                            }
                          }
                        }
                      }

                      // Signers Count Pill
                      Rectangle {
                        height: Style.space(24)
                        width: signersPillTxt.implicitWidth + Style.space(14)
                        radius: Style.space(12)
                        color: root.bgElevated
                        border.width: 1
                        border.color: root.borderSubtle

                        PlainText {
                          id: signersPillTxt
                          anchors.centerIn: parent
                          text: root.identities.length + (root.identities.length === 1 ? " Signer" : " Signers")
                          color: root.fg
                          font.family: Style.font.family
                          font.pixelSize: Style.font.caption - 1
                        }
                      }

                      // Peers / Relays Pill
                      Rectangle {
                        height: Style.space(24)
                        width: peersPillRow.implicitWidth + Style.space(14)
                        radius: Style.space(12)
                        color: root.bgElevated
                        border.width: 1
                        border.color: root.borderSubtle

                        Row {
                          id: peersPillRow
                          anchors.centerIn: parent
                          spacing: Style.space(5)
                          Rectangle {
                            width: Style.space(6)
                            height: Style.space(6)
                            radius: Style.space(3)
                            color: root.emerald
                            anchors.verticalCenter: parent.verticalCenter
                          }
                          PlainText {
                            text: root.peersOnline + " Online"
                            color: root.fg
                            font.family: Style.font.family
                            font.pixelSize: Style.font.caption - 1
                          }
                        }
                      }
                    }

                    Row {
                      anchors.right: parent.right
                      spacing: Style.space(6)

                      Rectangle {
                        height: Style.space(28)
                        width: nip44Row.implicitWidth + Style.space(14)
                        radius: Style.space(14)
                        color: root.bgElevated
                        border.width: 1
                        border.color: root.borderSubtle

                        Row {
                          id: nip44Row
                          anchors.centerIn: parent
                          spacing: Style.space(5)
                          PlainText {
                            text: "󰌾"
                            color: root.cyan
                            font.family: Style.font.family
                            font.pixelSize: Style.font.caption
                            anchors.verticalCenter: parent.verticalCenter
                          }
                          PlainText {
                            text: "NIP-44 Encrypted"
                            color: root.muted
                            font.family: Style.font.family
                            font.pixelSize: Style.font.caption - 1
                            anchors.verticalCenter: parent.verticalCenter
                          }
                        }
                      }

                      // Sync Now Gradient Button
                      Rectangle {
                        height: Style.space(28)
                        width: Style.space(86)
                        radius: Style.space(14)
                        gradient: Gradient {
                          orientation: Gradient.Horizontal
                          GradientStop { position: 0.0; color: root.violet }
                          GradientStop { position: 1.0; color: root.cyan }
                        }

                        PlainText {
                          anchors.centerIn: parent
                          text: "Sync Now"
                          color: "#FFFFFF"
                          font.family: Style.font.family
                          font.pixelSize: Style.font.caption
                          font.bold: true
                        }

                        MouseArea {
                          anchors.fill: parent
                          cursorShape: Qt.PointingHandCursor
                          onClicked: root.request("sync.now")
                        }
                      }
                    }
                  }
                }
              }

              // ======================================= TAB: DASHBOARD (2-COL)
              DashboardTab {
                root: root
                visible: root.view === "main" && root.activeTab === "dashboard"
              }

              // ===================================== TAB: COMPOSE NOTE (FULL)
              ComposeTab {
                root: root
                visible: root.view === "main" && root.activeTab === "compose"
              }

              // ======================================= TAB: IDENTITY VAULT
              VaultTab {
                root: root
                visible: root.view === "main" && root.activeTab === "vault"
              }

              // ======================================= TAB: MESH & RELAYS
              MeshTab {
                root: root
                visible: root.view === "main" && root.activeTab === "mesh"
              }

              // ======================================= TAB: SESSIONS
              SessionsTab {
                visible: root.view === "main" && root.activeTab === "sessions"
                root: root
              }

              // ====================================== TAB: SYNCED FOLDERS
              FoldersTab {
                visible: root.view === "main" && root.activeTab === "folders"
                root: root
              }

              // ======================================= TAB: PARITY
              ParityTab {
                visible: root.view === "main" && root.activeTab === "parity"
                root: root
              }

              // ======================================= TAB: SHARED STORE
              StoreTab {
                root: root
                visible: root.view === "main" && root.activeTab === "store"
              }

              // ======================================= SUBVIEW: ADD SIGNER
              AddSignerView {
                root: root
                visible: root.view === "add"
              }

              // ======================================= SUBVIEW: INVITE
              InviteView {
                root: root
                visible: root.view === "invite"
              }

              // ======================================= SUBVIEW: JOIN
              JoinView {
                root: root
                visible: root.view === "join"
              }

              // ======================================= SUBVIEW: RENAME
              RenameView {
                root: root
                visible: root.view === "rename"
              }

              // ======================================= SUBVIEW: NIP-65 RELAYS
              Nip65View {
                root: root
                visible: root.view === "nip65"
              }
            }
          }
        }
      }
    }
  }
}
