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
  property string view: "main"           // main | add | invite | join | rename
  property string activeTab: "dashboard" // dashboard | compose | vault | mesh | store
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
    ? "LAN Relay: Paused"
    : root.hosting
      ? (root.autoMode ? "LAN Relay: Auto-Host" : "LAN Relay: Hosting")
      : root.connected
        ? "LAN Relay: Joined"
        : "LAN Relay: Searching"

  readonly property string relayAddress: root.hosting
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
    Qt.callLater(function() {
      renameInput.forceActiveFocus()
      renameInput.selectAll()
    })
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
  KeyboardPanel {
    id: popup
    anchorItem: root.anchorItem
    bar: root.bar
    owner: root
    open: root.open
    padding: 0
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
                model: [
                  { id: "dashboard", icon: "󰕮", label: "Dashboard" },
                  { id: "compose",   icon: "󰏫", label: "Compose Note" },
                  { id: "vault",     icon: "󰌆", label: "Identity Vault (" + root.identities.length + ")" },
                  { id: "mesh",      icon: "󰒍", label: "Mesh & Relays" },
                  { id: "store",     icon: "󰉋", label: "Shared Store" }
                ]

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
                    width: Math.max(Style.space(180), parent.width - Style.space(390))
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
                    width: Style.space(300)
                    spacing: Style.space(6)
                    anchors.verticalCenter: parent.verticalCenter

                    Row {
                      anchors.right: parent.right
                      spacing: Style.space(6)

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
              Row {
                visible: root.view === "main" && root.activeTab === "dashboard"
                width: parent.width
                spacing: root.gap

                // ----------------------- LEFT COLUMN (~60%): NEW NOSTR POST
                Rectangle {
                  id: composerCard
                  width: Math.floor((parent.width - root.gap) * 0.60)
                  height: composerCol.implicitHeight + Style.space(28)
                  radius: Style.space(12)
                  color: root.bgCard
                  border.width: 1
                  border.color: root.borderSubtle

                  Column {
                    id: composerCol
                    anchors.fill: parent
                    anchors.margins: Style.space(14)
                    spacing: Style.space(10)

                    // Card Header + Publish Notice
                    Row {
                      width: parent.width
                      spacing: Style.space(8)

                      PlainText {
                        text: "New Nostr Post"
                        color: root.fg
                        font.family: Style.font.family
                        font.pixelSize: Style.font.subtitle
                        font.bold: true
                        anchors.verticalCenter: parent.verticalCenter
                      }

                      Item { width: Math.max(0, parent.width - Style.space(260)); height: 1 }

                      PlainText {
                        visible: root.publishNotice !== ""
                        text: root.publishNotice
                        color: root.emerald
                        font.family: Style.font.family
                        font.pixelSize: Style.font.caption
                        font.bold: true
                        anchors.verticalCenter: parent.verticalCenter
                      }
                    }

                    // Posting as: Segmented Signer Selector
                    Flow {
                      width: parent.width
                      spacing: Style.space(6)

                      PlainText {
                        text: "Posting as:"
                        color: root.muted
                        font.family: Style.font.family
                        font.pixelSize: Style.font.caption
                        height: Style.space(26)
                        verticalAlignment: Text.AlignVCenter
                      }

                      Repeater {
                        model: root.identities

                        delegate: Rectangle {
                          readonly property bool isChosen: root.activeSigner && root.activeSigner.pubkey === modelData.pubkey
                          height: Style.space(26)
                          width: signerChipText.implicitWidth + Style.space(18)
                          radius: Style.space(13)
                          color: isChosen ? Commons.Util.alpha(root.cyan, 0.16) : root.bgBase
                          border.width: 1
                          border.color: isChosen ? root.cyan : root.borderSubtle

                          PlainText {
                            id: signerChipText
                            anchors.centerIn: parent
                            text: (modelData.label || root.shortNpub(modelData.npub)) + (isChosen ? " ✓" : "")
                            color: isChosen ? root.cyan : root.fg
                            font.family: Style.font.family
                            font.pixelSize: Style.font.caption
                            font.bold: isChosen
                          }

                          MouseArea {
                            anchors.fill: parent
                            cursorShape: Qt.PointingHandCursor
                            onClicked: root.composerPubkey = modelData.pubkey
                          }
                        }
                      }
                    }

                    // Writing Area
                    Rectangle {
                      width: parent.width
                      height: Style.space(126)
                      radius: Style.space(8)
                      color: root.bgBase
                      border.width: 1
                      border.color: noteInput.activeFocus ? root.cyan : root.borderSubtle

                      Flickable {
                        anchors.fill: parent
                        anchors.margins: Style.space(8)
                        contentWidth: width
                        contentHeight: noteInput.implicitHeight
                        clip: true

                        Controls.TextArea {
                          id: noteInput
                          width: parent.width
                          text: root.noteDraft
                          placeholderText: "Write a note to broadcast from your selected signer..."
                          placeholderTextColor: root.faint
                          color: root.fg
                          font.family: Style.font.family
                          font.pixelSize: Style.font.body
                          wrapMode: Text.Wrap
                          background: Item {}
                          onTextChanged: root.noteDraft = text
                        }
                      }
                    }

                    // Attachments Section
                    Column {
                      width: parent.width
                      spacing: Style.space(6)

                      PlainText {
                        text: "Attachments"
                        color: root.muted
                        font.family: Style.font.family
                        font.pixelSize: Style.font.caption
                        font.bold: true
                      }

                      Rectangle {
                        width: parent.width
                        height: attachInner.implicitHeight + Style.space(16)
                        radius: Style.space(8)
                        color: root.bgBase
                        border.width: 1
                        border.color: root.borderSubtle

                        Column {
                          id: attachInner
                          anchors.fill: parent
                          anchors.margins: Style.space(8)
                          spacing: Style.space(8)

                          Flow {
                            width: parent.width
                            spacing: Style.space(6)

                            Repeater {
                              model: root.attachments

                              delegate: Rectangle {
                                height: Style.space(28)
                                width: attRow.implicitWidth + Style.space(14)
                                radius: Style.space(6)
                                color: root.bgCard
                                border.width: 1
                                border.color: root.borderSubtle

                                Row {
                                  id: attRow
                                  anchors.centerIn: parent
                                  spacing: Style.space(6)

                                  PlainText {
                                    text: "󰈔"
                                    color: root.cyan
                                    font.family: Style.font.family
                                    font.pixelSize: Style.font.caption
                                    anchors.verticalCenter: parent.verticalCenter
                                  }

                                  PlainText {
                                    text: modelData.name + " · Blossom"
                                    color: root.fg
                                    font.family: Style.font.family
                                    font.pixelSize: Style.font.caption - 1
                                    anchors.verticalCenter: parent.verticalCenter
                                  }

                                  PlainText {
                                    text: "✕"
                                    color: root.muted
                                    font.family: Style.font.family
                                    font.pixelSize: Style.font.caption - 1
                                    anchors.verticalCenter: parent.verticalCenter
                                    MouseArea {
                                      anchors.fill: parent
                                      cursorShape: Qt.PointingHandCursor
                                      onClicked: root.removeAttachment(index)
                                    }
                                  }
                                }
                              }
                            }

                            // Add Media / File Button
                            Rectangle {
                              height: Style.space(28)
                              width: Style.space(120)
                              radius: Style.space(6)
                              color: root.bgElevated
                              border.width: 1
                              border.color: root.borderSubtle

                              PlainText {
                                anchors.centerIn: parent
                                text: "+ Add Media / File"
                                color: root.cyan
                                font.family: Style.font.family
                                font.pixelSize: Style.font.caption - 1
                                font.bold: true
                              }

                              MouseArea {
                                anchors.fill: parent
                                cursorShape: Qt.PointingHandCursor
                                onClicked: {
                                  if (!filePicker.running) filePicker.running = true
                                }
                              }
                            }

                            // Toggle manual path entry
                            Rectangle {
                              height: Style.space(28)
                              width: Style.space(78)
                              radius: Style.space(6)
                              color: root.bgCard
                              border.width: 1
                              border.color: root.borderSubtle

                              PlainText {
                                anchors.centerIn: parent
                                text: "Path..."
                                color: root.muted
                                font.family: Style.font.family
                                font.pixelSize: Style.font.caption - 1
                              }

                              MouseArea {
                                anchors.fill: parent
                                cursorShape: Qt.PointingHandCursor
                                onClicked: root.showAttachmentInput = !root.showAttachmentInput
                              }
                            }
                          }

                          // Inline manual path input
                          Row {
                            visible: root.showAttachmentInput
                            width: parent.width
                            spacing: Style.space(6)

                            TextField {
                              width: parent.width - Style.space(76)
                              placeholderText: "/path/to/image-or-file"
                              text: root.attachmentPathDraft
                              onTextChanged: root.attachmentPathDraft = text
                              onAccepted: root.addAttachmentPath(root.attachmentPathDraft)
                            }

                            Button {
                              text: "Attach"
                              bordered: true
                              onClicked: root.addAttachmentPath(root.attachmentPathDraft)
                            }
                          }
                        }
                      }
                    }

                    // Footer: Hashtag Pills + Relay Pill + Publish Note CTA
                    Row {
                      width: parent.width
                      spacing: Style.space(6)

                      Flow {
                        width: parent.width - Style.space(124)
                        spacing: Style.space(6)
                        anchors.verticalCenter: parent.verticalCenter

                        Repeater {
                          model: root.noteTags

                          delegate: Rectangle {
                            height: Style.space(24)
                            width: tagLabel.implicitWidth + Style.space(16)
                            radius: Style.space(12)
                            color: root.bgBase
                            border.width: 1
                            border.color: root.borderSubtle

                            PlainText {
                              id: tagLabel
                              anchors.centerIn: parent
                              text: "#" + modelData + " ×"
                              color: root.muted
                              font.family: Style.font.family
                              font.pixelSize: Style.font.caption - 1
                            }

                            MouseArea {
                              anchors.fill: parent
                              cursorShape: Qt.PointingHandCursor
                              onClicked: root.removeTag(modelData)
                            }
                          }
                        }

                        Rectangle {
                          height: Style.space(24)
                          width: Style.space(68)
                          radius: Style.space(12)
                          color: root.publishToLan ? Commons.Util.alpha(root.emerald, 0.14) : root.bgBase
                          border.width: 1
                          border.color: root.publishToLan ? root.emerald : root.borderSubtle

                          PlainText {
                            anchors.centerIn: parent
                            text: root.publishToLan ? "● LAN" : "○ LAN"
                            color: root.publishToLan ? root.emerald : root.muted
                            font.family: Style.font.family
                            font.pixelSize: Style.font.caption - 1
                          }

                          MouseArea {
                            anchors.fill: parent
                            cursorShape: Qt.PointingHandCursor
                            onClicked: root.publishToLan = !root.publishToLan
                          }
                        }

                        // NIP-65 External Write Relays Toggle Pill
                        Rectangle {
                          id: nip65Pill
                          readonly property int nip65WriteCount: root.activeSigner
                            ? root.signerWriteRelays(root.activeSigner.pubkey).length
                            : 0
                          height: Style.space(24)
                          width: nip65PillTxt.implicitWidth + Style.space(16)
                          radius: Style.space(12)
                          color: (root.useNip65Relays && nip65Pill.nip65WriteCount > 0)
                            ? Commons.Util.alpha(root.cyan, 0.14)
                            : root.bgBase
                          border.width: 1
                          border.color: (root.useNip65Relays && nip65Pill.nip65WriteCount > 0)
                            ? root.cyan
                            : root.borderSubtle

                          PlainText {
                            id: nip65PillTxt
                            anchors.centerIn: parent
                            text: nip65Pill.nip65WriteCount > 0
                              ? ((root.useNip65Relays ? "● " : "○ ") + "NIP-65 (" + nip65Pill.nip65WriteCount + ")")
                              : "+ NIP-65 Relays"
                            color: (root.useNip65Relays && nip65Pill.nip65WriteCount > 0) ? root.cyan : root.muted
                            font.family: Style.font.family
                            font.pixelSize: Style.font.caption - 1
                          }

                          MouseArea {
                            anchors.fill: parent
                            cursorShape: Qt.PointingHandCursor
                            onClicked: {
                              if (nip65Pill.nip65WriteCount === 0 && root.activeSigner) {
                                root.openNip65(root.activeSigner)
                              } else {
                                root.useNip65Relays = !root.useNip65Relays
                              }
                            }
                          }
                        }
                      }

                      // Primary Gradient Publish Note Button
                      Rectangle {
                        width: Style.space(118)
                        height: Style.space(34)
                        radius: Style.space(8)
                        gradient: Gradient {
                          orientation: Gradient.Horizontal
                          GradientStop { position: 0.0; color: root.violet }
                          GradientStop { position: 1.0; color: root.cyan }
                        }
                        opacity: (root.noteDraft.trim() !== "" || root.attachments.length > 0) ? 1.0 : 0.45
                        anchors.verticalCenter: parent.verticalCenter

                        PlainText {
                          anchors.centerIn: parent
                          text: "Publish Note"
                          color: "#FFFFFF"
                          font.family: Style.font.family
                          font.pixelSize: Style.font.body
                          font.bold: true
                        }

                        MouseArea {
                          anchors.fill: parent
                          cursorShape: Qt.PointingHandCursor
                          onClicked: root.publishNote()
                        }
                      }
                    }
                  }
                }

                // ------------------- RIGHT COLUMN (~40%): MESH & SYNC STATUS
                Column {
                  width: parent.width - composerCard.width - root.gap
                  spacing: root.gap

                  PlainText {
                    text: "Mesh & Sync Status"
                    color: root.fg
                    font.family: Style.font.family
                    font.pixelSize: Style.font.subtitle
                    font.bold: true
                  }

                  // Desktops on LAN Card
                  Rectangle {
                    width: parent.width
                    height: peersCol.implicitHeight + Style.space(20)
                    radius: Style.space(10)
                    color: root.bgCard
                    border.width: 1
                    border.color: root.borderSubtle

                    Column {
                      id: peersCol
                      anchors.fill: parent
                      anchors.margins: Style.space(12)
                      spacing: Style.space(8)

                      PlainText {
                        text: "Desktops on LAN"
                        color: root.fg
                        font.family: Style.font.family
                        font.pixelSize: Style.font.body
                        font.bold: true
                      }

                      PlainText {
                        visible: root.peerList.length === 0
                        text: "No other desktops seen yet"
                        color: root.faint
                        font.family: Style.font.family
                        font.pixelSize: Style.font.caption
                      }

                      Repeater {
                        model: root.peerList

                        delegate: Row {
                          width: parent.width
                          spacing: Style.space(8)

                          PlainText {
                            text: "󰌢"
                            color: modelData.online ? root.cyan : root.faint
                            font.family: Style.font.family
                            font.pixelSize: Style.font.body
                            anchors.verticalCenter: parent.verticalCenter
                          }

                          PlainText {
                            width: parent.width - Style.space(90)
                            text: String(modelData.deviceName || modelData.name || "Desktop")
                            color: root.fg
                            font.family: Style.font.family
                            font.pixelSize: Style.font.caption
                            elide: Text.ElideRight
                            anchors.verticalCenter: parent.verticalCenter
                          }

                          Row {
                            spacing: Style.space(4)
                            anchors.verticalCenter: parent.verticalCenter

                            Rectangle {
                              width: Style.space(7)
                              height: Style.space(7)
                              radius: Style.space(4)
                              color: modelData.online ? root.emerald : root.faint
                              anchors.verticalCenter: parent.verticalCenter
                            }

                            PlainText {
                              text: modelData.online ? "Online" : root.relativeTime(modelData.lastSeenAt)
                              color: modelData.online ? root.emerald : root.muted
                              font.family: Style.font.family
                              font.pixelSize: Style.font.caption - 1
                            }
                          }
                        }
                      }
                    }
                  }

                  // What Syncs Card
                  Rectangle {
                    width: parent.width
                    height: syncsCol.implicitHeight + Style.space(20)
                    radius: Style.space(10)
                    color: root.bgCard
                    border.width: 1
                    border.color: root.borderSubtle

                    Column {
                      id: syncsCol
                      anchors.fill: parent
                      anchors.margins: Style.space(12)
                      spacing: Style.space(8)

                      PlainText {
                        text: "What Syncs"
                        color: root.fg
                        font.family: Style.font.family
                        font.pixelSize: Style.font.body
                        font.bold: true
                      }

                      Repeater {
                        model: [
                          { key: "look",    icon: "󰏘", label: "Theme & Wallpaper", enabled: root.sync.look === true },
                          { key: "agents",  icon: "󰚩", label: "Agent Identities",  enabled: root.sync.agents === true },
                          { key: "blossom", icon: "󰆼", label: "Blossom Media",     enabled: root.sync.blossom === true }
                        ]

                        delegate: Row {
                          width: parent.width
                          spacing: Style.space(8)

                          PlainText {
                            text: modelData.icon
                            color: modelData.enabled ? root.cyan : root.muted
                            font.family: Style.font.family
                            font.pixelSize: Style.font.body
                            anchors.verticalCenter: parent.verticalCenter
                          }

                          PlainText {
                            width: parent.width - Style.space(90)
                            text: modelData.label
                            color: root.fg
                            font.family: Style.font.family
                            font.pixelSize: Style.font.caption
                            anchors.verticalCenter: parent.verticalCenter
                          }

                          PlainText {
                            text: modelData.enabled ? "On" : "Off"
                            color: modelData.enabled ? root.emerald : root.faint
                            font.family: Style.font.family
                            font.pixelSize: Style.font.caption - 1
                            anchors.verticalCenter: parent.verticalCenter
                          }

                          // Toggle pill
                          Rectangle {
                            width: Style.space(34)
                            height: Style.space(18)
                            radius: Style.space(9)
                            color: modelData.enabled ? root.cyan : root.bgElevated
                            border.width: 1
                            border.color: modelData.enabled ? root.cyan : root.borderSubtle
                            anchors.verticalCenter: parent.verticalCenter

                            Rectangle {
                              width: Style.space(14)
                              height: Style.space(14)
                              radius: Style.space(7)
                              color: "#FFFFFF"
                              x: modelData.enabled ? parent.width - width - Style.space(2) : Style.space(2)
                              anchors.verticalCenter: parent.verticalCenter
                            }

                            MouseArea {
                              anchors.fill: parent
                              cursorShape: Qt.PointingHandCursor
                              onClicked: {
                                var p = {}
                                p[modelData.key] = !modelData.enabled
                                root.request("sync.set", p)
                              }
                            }
                          }
                        }
                      }
                    }
                  }

                  // Recent Activity Card
                  Rectangle {
                    width: parent.width
                    height: activityCol.implicitHeight + Style.space(20)
                    radius: Style.space(10)
                    color: root.bgCard
                    border.width: 1
                    border.color: root.borderSubtle

                    Column {
                      id: activityCol
                      anchors.fill: parent
                      anchors.margins: Style.space(12)
                      spacing: Style.space(6)

                      PlainText {
                        text: "Recent Activity"
                        color: root.fg
                        font.family: Style.font.family
                        font.pixelSize: Style.font.body
                        font.bold: true
                      }

                      PlainText {
                        visible: root.recentActivity.length === 0
                        text: "No recent signed events"
                        color: root.faint
                        font.family: Style.font.family
                        font.pixelSize: Style.font.caption
                      }

                      Repeater {
                        model: root.recentActivity.slice(0, 4)

                        delegate: Row {
                          width: parent.width
                          spacing: Style.space(6)

                          PlainText {
                            width: parent.width - Style.space(56)
                            text: String(modelData.title || "Event")
                            color: root.muted
                            font.family: Style.font.family
                            font.pixelSize: Style.font.caption - 1
                            elide: Text.ElideRight
                          }

                          PlainText {
                            width: Style.space(50)
                            horizontalAlignment: Text.AlignRight
                            text: root.relativeTime(modelData.at)
                            color: root.faint
                            font.family: Style.font.family
                            font.pixelSize: Style.font.caption - 1
                          }
                        }
                      }
                    }
                  }
                }
              }

              // ===================================== TAB: COMPOSE NOTE (FULL)
              Rectangle {
                visible: root.view === "main" && root.activeTab === "compose"
                width: parent.width
                height: fullComposeCol.implicitHeight + Style.space(28)
                radius: Style.space(12)
                color: root.bgCard
                border.width: 1
                border.color: root.borderSubtle

                Column {
                  id: fullComposeCol
                  anchors.fill: parent
                  anchors.margins: Style.space(14)
                  spacing: Style.space(10)

                  PlainText {
                    text: "Compose & Broadcast Note"
                    color: root.fg
                    font.family: Style.font.family
                    font.pixelSize: Style.font.subtitle
                    font.bold: true
                  }

                  Flow {
                    width: parent.width
                    spacing: Style.space(6)

                    PlainText {
                      text: "Signer:"
                      color: root.muted
                      font.family: Style.font.family
                      font.pixelSize: Style.font.caption
                      height: Style.space(26)
                      verticalAlignment: Text.AlignVCenter
                    }

                    Repeater {
                      model: root.identities

                      delegate: Rectangle {
                        readonly property bool isChosen: root.activeSigner && root.activeSigner.pubkey === modelData.pubkey
                        height: Style.space(26)
                        width: fcSignerTxt.implicitWidth + Style.space(18)
                        radius: Style.space(13)
                        color: isChosen ? Commons.Util.alpha(root.cyan, 0.16) : root.bgBase
                        border.width: 1
                        border.color: isChosen ? root.cyan : root.borderSubtle

                        PlainText {
                          id: fcSignerTxt
                          anchors.centerIn: parent
                          text: (modelData.label || root.shortNpub(modelData.npub)) + (isChosen ? " ✓" : "")
                          color: isChosen ? root.cyan : root.fg
                          font.family: Style.font.family
                          font.pixelSize: Style.font.caption
                          font.bold: isChosen
                        }

                        MouseArea {
                          anchors.fill: parent
                          cursorShape: Qt.PointingHandCursor
                          onClicked: root.composerPubkey = modelData.pubkey
                        }
                      }
                    }
                  }

                  Rectangle {
                    width: parent.width
                    height: Style.space(150)
                    radius: Style.space(8)
                    color: root.bgBase
                    border.width: 1
                    border.color: root.borderSubtle

                    Flickable {
                      anchors.fill: parent
                      anchors.margins: Style.space(8)
                      contentWidth: width
                      contentHeight: fcNoteInput.implicitHeight
                      clip: true

                      Controls.TextArea {
                        id: fcNoteInput
                        width: parent.width
                        text: root.noteDraft
                        placeholderText: "Compose a longer note, attach Blossom media, and add custom wss:// relays..."
                        placeholderTextColor: root.faint
                        color: root.fg
                        font.family: Style.font.family
                        font.pixelSize: Style.font.body
                        wrapMode: Text.Wrap
                        background: Item {}
                        onTextChanged: root.noteDraft = text
                      }
                    }
                  }

                  Row {
                    width: parent.width
                    spacing: Style.space(8)

                    TextField {
                      width: Style.space(200)
                      placeholderText: "Add #tag"
                      text: root.tagDraft
                      onTextChanged: root.tagDraft = text
                      onAccepted: root.addTag()
                    }
                    Button { text: "+ Tag"; bordered: true; onClicked: root.addTag() }

                    TextField {
                      width: Math.max(Style.space(180), parent.width - Style.space(450))
                      placeholderText: "wss://relay.example.com"
                      text: root.customRelayDraft
                      onTextChanged: root.customRelayDraft = text
                      onAccepted: root.addExtraRelay()
                    }
                    Button { text: "+ Relay"; bordered: true; onClicked: root.addExtraRelay() }

                    Rectangle {
                      width: Style.space(120)
                      height: Style.space(34)
                      radius: Style.space(8)
                      gradient: Gradient {
                        orientation: Gradient.Horizontal
                        GradientStop { position: 0.0; color: root.violet }
                        GradientStop { position: 1.0; color: root.cyan }
                      }
                      PlainText {
                        anchors.centerIn: parent
                        text: "Publish Note"
                        color: "#FFFFFF"
                        font.family: Style.font.family
                        font.pixelSize: Style.font.body
                        font.bold: true
                      }
                      MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.PointingHandCursor
                        onClicked: root.publishNote()
                      }
                    }
                  }
                }
              }

              // ======================================= TAB: IDENTITY VAULT
              Rectangle {
                visible: root.view === "main" && root.activeTab === "vault"
                width: parent.width
                height: vaultCol.implicitHeight + Style.space(28)
                radius: Style.space(12)
                color: root.bgCard
                border.width: 1
                border.color: root.borderSubtle

                Column {
                  id: vaultCol
                  anchors.fill: parent
                  anchors.margins: Style.space(14)
                  spacing: Style.space(10)

                  Row {
                    width: parent.width
                    spacing: Style.space(8)

                    PlainText {
                      text: "Identity Vault (" + root.identities.length + ")"
                      color: root.fg
                      font.family: Style.font.family
                      font.pixelSize: Style.font.subtitle
                      font.bold: true
                      anchors.verticalCenter: parent.verticalCenter
                    }

                    Item { width: Math.max(0, parent.width - Style.space(340)); height: 1 }

                    Button {
                      text: "+ Add Signer"
                      bordered: true
                      onClicked: root.openView("add")
                    }
                  }

                  Repeater {
                    model: root.identities

                    delegate: Rectangle {
                      width: parent.width
                      height: idRow.implicitHeight + Style.space(18)
                      radius: Style.space(8)
                      color: root.bgBase
                      border.width: 1
                      border.color: (root.activeSigner && root.activeSigner.pubkey === modelData.pubkey)
                        ? root.cyan
                        : root.borderSubtle

                      Row {
                        id: idRow
                        anchors.fill: parent
                        anchors.margins: Style.space(10)
                        spacing: Style.space(10)

                        Column {
                          width: Math.max(Style.space(180), parent.width - Style.space(330))
                          spacing: Style.space(2)
                          anchors.verticalCenter: parent.verticalCenter

                          Row {
                            spacing: Style.space(6)
                            PlainText {
                              text: modelData.label || "Unnamed Signer"
                              color: root.fg
                              font.family: Style.font.family
                              font.pixelSize: Style.font.body
                              font.bold: true
                            }
                            Rectangle {
                              visible: modelData.isDefault === true
                              height: Style.space(18)
                              width: Style.space(66)
                              radius: Style.space(9)
                              color: Commons.Util.alpha(root.violet, 0.22)
                              border.width: 1
                              border.color: root.violet
                              PlainText {
                                anchors.centerIn: parent
                                text: "Sync Key"
                                color: root.violet
                                font.family: Style.font.family
                                font.pixelSize: Style.font.caption - 2
                                font.bold: true
                              }
                            }
                          }

                          PlainText {
                            text: String(modelData.npub || "") + " · NIP-65: " + root.signerNip65Relays(modelData.pubkey).length + " relays"
                            color: root.muted
                            font.family: Style.font.monospace || Style.font.family
                            font.pixelSize: Style.font.caption - 1
                            elide: Text.ElideMiddle
                            width: parent.width
                          }
                        }

                        Row {
                          spacing: Style.space(6)
                          anchors.verticalCenter: parent.verticalCenter

                          Button {
                            text: "Post as"
                            bordered: true
                            onClicked: {
                              root.composerPubkey = modelData.pubkey
                              root.activeTab = "dashboard"
                            }
                          }
                          Button {
                            text: "Relays"
                            bordered: true
                            onClicked: root.openNip65(modelData)
                          }
                          Button {
                            visible: modelData.isDefault !== true
                            text: "Set Sync"
                            bordered: true
                            onClicked: root.request("identity.default", { pubkey: modelData.pubkey })
                          }
                          Button {
                            text: "Rename"
                            bordered: true
                            onClicked: root.openRename(modelData)
                          }
                          Button {
                            visible: root.identities.length > 1
                            text: root.confirmDelete === modelData.pubkey ? "Confirm?" : "Delete"
                            bordered: true
                            foreground: root.urgent
                            onClicked: {
                              if (root.confirmDelete === modelData.pubkey) {
                                root.request("identity.delete", { pubkey: modelData.pubkey })
                                root.confirmDelete = ""
                              } else {
                                root.confirmDelete = modelData.pubkey
                                deleteConfirmTimer.restart()
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }

              // ======================================= TAB: MESH & RELAYS
              Rectangle {
                visible: root.view === "main" && root.activeTab === "mesh"
                width: parent.width
                height: meshCol.implicitHeight + Style.space(28)
                radius: Style.space(12)
                color: root.bgCard
                border.width: 1
                border.color: root.borderSubtle

                Column {
                  id: meshCol
                  anchors.fill: parent
                  anchors.margins: Style.space(14)
                  spacing: Style.space(12)

                  PlainText {
                    text: "Mesh & Relay Configuration"
                    color: root.fg
                    font.family: Style.font.family
                    font.pixelSize: Style.font.subtitle
                    font.bold: true
                  }

                  Row {
                    spacing: Style.space(8)
                    Repeater {
                      model: [
                        { id: "auto", label: "Auto" },
                        { id: "host", label: "Host" },
                        { id: "join", label: "Join" },
                        { id: "off",  label: "Off" }
                      ]
                      delegate: Button {
                        text: modelData.label
                        bordered: true
                        foreground: root.relay.mode === modelData.id ? root.cyan : root.fg
                        onClicked: root.request("relay.set", { mode: modelData.id })
                      }
                    }
                    Button {
                      text: root.relay.autoConnect ? "Auto-Connect: ON" : "Auto-Connect: OFF"
                      bordered: true
                      foreground: root.relay.autoConnect ? root.emerald : root.muted
                      onClicked: root.request("relay.set", { autoConnect: !root.relay.autoConnect })
                    }
                  }

                  Row {
                    spacing: Style.space(8)
                    Button { text: "Invite Another Desktop"; bordered: true; onClicked: root.openView("invite") }
                    Button { text: "Join a Sync Group"; bordered: true; onClicked: root.openView("join") }
                    Button { text: "Scan LAN"; bordered: true; onClicked: root.request("relay.discover") }
                  }

                  PlainText {
                    visible: root.discovered.length > 0
                    text: "Discovered LAN Relays"
                    color: root.muted
                    font.family: Style.font.family
                    font.pixelSize: Style.font.caption
                    font.bold: true
                  }

                  Repeater {
                    model: root.discovered
                    delegate: Rectangle {
                      width: parent.width
                      height: Style.space(36)
                      radius: Style.space(8)
                      color: root.bgBase
                      border.width: 1
                      border.color: root.borderSubtle

                      Row {
                        anchors.fill: parent
                        anchors.margins: Style.space(8)
                        spacing: Style.space(8)
                        PlainText {
                          width: parent.width - Style.space(90)
                          text: (modelData.device || "Desktop") + " · ws://" + modelData.address + ":" + modelData.port
                          color: root.fg
                          font.family: Style.font.monospace || Style.font.family
                          font.pixelSize: Style.font.caption
                          anchors.verticalCenter: parent.verticalCenter
                        }
                        Button {
                          text: "Join"
                          bordered: true
                          onClicked: root.request("relay.set", { mode: "join", url: "ws://" + modelData.address + ":" + modelData.port })
                        }
                      }
                    }
                  }
                }
              }

              // ======================================= TAB: SHARED STORE
              Rectangle {
                visible: root.view === "main" && root.activeTab === "store"
                width: parent.width
                height: storeCol.implicitHeight + Style.space(28)
                radius: Style.space(12)
                color: root.bgCard
                border.width: 1
                border.color: root.borderSubtle

                Column {
                  id: storeCol
                  anchors.fill: parent
                  anchors.margins: Style.space(14)
                  spacing: Style.space(10)

                  PlainText {
                    text: "Look, Bar & Shared Store"
                    color: root.fg
                    font.family: Style.font.family
                    font.pixelSize: Style.font.subtitle
                    font.bold: true
                  }

                  Row {
                    spacing: Style.space(8)
                    Button { text: "Push Look & Feel"; bordered: true; onClicked: root.request("look.push") }
                    Button { text: "Apply Remote Look"; bordered: true; onClicked: root.request("look.apply") }
                    Button { text: "Apply Bar Layout"; bordered: true; onClicked: root.request("bar.apply") }
                  }

                  Row {
                    width: parent.width
                    spacing: Style.space(8)
                    TextField {
                      width: Style.space(220)
                      placeholderText: "Device name"
                      text: root.deviceNameDraft
                      onTextChanged: root.deviceNameDraft = text
                    }
                    Button {
                      text: "Save Device Name"
                      bordered: true
                      onClicked: {
                        if (root.deviceNameDraft.trim()) {
                          root.request("device.setName", { name: root.deviceNameDraft.trim() })
                          root.deviceNameDraft = ""
                        }
                      }
                    }
                  }

                  PlainText {
                    text: "Blossom Storage: " + (root.blossom.count || 0) + " blobs · " + root.formatBytes(root.blossom.bytes || 0)
                    color: root.muted
                    font.family: Style.font.family
                    font.pixelSize: Style.font.caption
                  }
                }
              }

              // ======================================= SUBVIEW: ADD SIGNER
              Rectangle {
                visible: root.view === "add"
                width: parent.width
                height: addCol.implicitHeight + Style.space(28)
                radius: Style.space(12)
                color: root.bgCard
                border.width: 1
                border.color: root.borderSubtle

                Column {
                  id: addCol
                  anchors.fill: parent
                  anchors.margins: Style.space(14)
                  spacing: Style.space(10)

                  PlainText {
                    text: "Generate New Signer"
                    color: root.fg
                    font.family: Style.font.family
                    font.pixelSize: Style.font.body
                    font.bold: true
                  }
                  Row {
                    width: parent.width
                    spacing: Style.space(8)
                    TextField {
                      width: parent.width - Style.space(140)
                      placeholderText: "Label (e.g. Work Key)"
                      text: root.generateLabel
                      onTextChanged: root.generateLabel = text
                      onAccepted: root.submitGenerate()
                    }
                    Button { text: "Generate"; bordered: true; onClicked: root.submitGenerate() }
                  }

                  PlainText {
                    text: "Import Existing nsec"
                    color: root.fg
                    font.family: Style.font.family
                    font.pixelSize: Style.font.body
                    font.bold: true
                  }
                  TextField {
                    width: parent.width
                    placeholderText: "nsec1..."
                    echoMode: TextInput.Password
                    text: root.addNsec
                    onTextChanged: root.addNsec = text
                  }
                  Row {
                    width: parent.width
                    spacing: Style.space(8)
                    TextField {
                      width: parent.width - Style.space(140)
                      placeholderText: "Label (optional)"
                      text: root.importLabel
                      onTextChanged: root.importLabel = text
                      onAccepted: root.submitImport()
                    }
                    Button { text: "Import"; bordered: true; onClicked: root.submitImport() }
                  }
                }
              }

              // ======================================= SUBVIEW: INVITE
              Rectangle {
                visible: root.view === "invite"
                width: parent.width
                height: inviteCol.implicitHeight + Style.space(28)
                radius: Style.space(12)
                color: root.bgCard
                border.width: 1
                border.color: root.borderSubtle

                Column {
                  id: inviteCol
                  anchors.fill: parent
                  anchors.margins: Style.space(14)
                  spacing: Style.space(10)

                  PlainText {
                    text: "Share this sync key with your other Omarchy desktop:"
                    color: root.muted
                    font.family: Style.font.family
                    font.pixelSize: Style.font.body
                  }
                  PlainText {
                    width: parent.width
                    text: root.inviteInfo && root.inviteInfo.npub ? "npub: " + root.inviteInfo.npub : ""
                    color: root.fg
                    font.family: Style.font.monospace || Style.font.family
                    font.pixelSize: Style.font.caption
                    wrapMode: Text.WrapAnywhere
                  }
                  Row {
                    spacing: Style.space(8)
                    Button {
                      text: root.copiedKey === "inviteNsec" ? "Copied!" : "Copy Sync nsec"
                      bordered: true
                      onClicked: if (root.inviteInfo && root.inviteInfo.nsec) root.copyWithFeedback("inviteNsec", root.inviteInfo.nsec)
                    }
                    Button {
                      visible: !!(root.inviteInfo && root.inviteInfo.relayUrl)
                      text: root.copiedKey === "inviteUrl" ? "Copied!" : "Copy Relay URL"
                      bordered: true
                      onClicked: if (root.inviteInfo && root.inviteInfo.relayUrl) root.copyWithFeedback("inviteUrl", root.inviteInfo.relayUrl)
                    }
                  }
                }
              }

              // ======================================= SUBVIEW: JOIN
              Rectangle {
                visible: root.view === "join"
                width: parent.width
                height: joinCol.implicitHeight + Style.space(28)
                radius: Style.space(12)
                color: root.bgCard
                border.width: 1
                border.color: root.borderSubtle

                Column {
                  id: joinCol
                  anchors.fill: parent
                  anchors.margins: Style.space(14)
                  spacing: Style.space(10)

                  TextField {
                    width: parent.width
                    placeholderText: "Sync nsec1... from host desktop"
                    echoMode: TextInput.Password
                    text: root.joinNsec
                    onTextChanged: root.joinNsec = text
                  }
                  TextField {
                    width: parent.width
                    placeholderText: "Optional relay URL (ws://192.168.x.x:7777)"
                    text: root.urlDraft
                    onTextChanged: root.urlDraft = text
                    onAccepted: root.submitJoin()
                  }
                  Button { text: "Join Sync Group"; bordered: true; onClicked: root.submitJoin() }
                }
              }

              // ======================================= SUBVIEW: RENAME
              Rectangle {
                visible: root.view === "rename"
                width: parent.width
                height: renameCol.implicitHeight + Style.space(28)
                radius: Style.space(12)
                color: root.bgCard
                border.width: 1
                border.color: root.borderSubtle

                Column {
                  id: renameCol
                  anchors.fill: parent
                  anchors.margins: Style.space(14)
                  spacing: Style.space(10)

                  TextField {
                    id: renameInput
                    width: parent.width
                    placeholderText: "New signer label"
                    foreground: root.fg
                    accent: root.cyan
                    focus: root.view === "rename"
                    text: root.renameLabel
                    onTextChanged: root.renameLabel = text
                    onAccepted: root.submitRename()
                  }
                  Button { text: "Save Label"; bordered: true; onClicked: root.submitRename() }
                }
              }

              // ======================================= SUBVIEW: NIP-65 RELAYS
              Rectangle {
                visible: root.view === "nip65"
                width: parent.width
                height: nip65Col.implicitHeight + Style.space(28)
                radius: Style.space(12)
                color: root.bgCard
                border.width: 1
                border.color: root.borderSubtle

                Column {
                  id: nip65Col
                  anchors.fill: parent
                  anchors.margins: Style.space(14)
                  spacing: Style.space(10)

                  Row {
                    width: parent.width
                    spacing: Style.space(8)

                    Column {
                      width: Math.max(Style.space(180), parent.width - Style.space(170))
                      spacing: Style.space(2)
                      PlainText {
                        text: root.nip65TargetLabel
                        color: root.fg
                        font.family: Style.font.family
                        font.pixelSize: Style.font.body
                        font.bold: true
                      }
                      PlainText {
                        text: root.shortNpub(root.nip65TargetNpub)
                        color: root.muted
                        font.family: Style.font.monospace || Style.font.family
                        font.pixelSize: Style.font.caption - 1
                      }
                    }

                    Button {
                      text: "Fetch kind:10002"
                      bordered: true
                      onClicked: root.request("nip65.fetch", { pubkey: root.nip65TargetPubkey })
                    }
                  }

                  PlainText {
                    visible: root.nip65DraftRelays.length === 0
                    text: "No external NIP-65 relays configured for this signer yet."
                    color: root.faint
                    font.family: Style.font.family
                    font.pixelSize: Style.font.caption
                  }

                  Repeater {
                    model: root.nip65DraftRelays

                    delegate: Rectangle {
                      width: parent.width
                      height: Style.space(38)
                      radius: Style.space(8)
                      color: root.bgBase
                      border.width: 1
                      border.color: root.borderSubtle

                      Row {
                        anchors.fill: parent
                        anchors.margins: Style.space(8)
                        spacing: Style.space(8)

                        PlainText {
                          width: Math.max(Style.space(140), parent.width - Style.space(165))
                          text: modelData.url
                          color: root.fg
                          font.family: Style.font.monospace || Style.font.family
                          font.pixelSize: Style.font.caption
                          elide: Text.ElideRight
                          anchors.verticalCenter: parent.verticalCenter
                        }

                        Rectangle {
                          height: Style.space(22)
                          width: Style.space(48)
                          radius: Style.space(6)
                          color: modelData.read ? Commons.Util.alpha(root.emerald, 0.16) : root.bgCard
                          border.width: 1
                          border.color: modelData.read ? root.emerald : root.borderSubtle
                          anchors.verticalCenter: parent.verticalCenter
                          PlainText {
                            anchors.centerIn: parent
                            text: "Read"
                            color: modelData.read ? root.emerald : root.faint
                            font.family: Style.font.family
                            font.pixelSize: Style.font.caption - 2
                          }
                          MouseArea {
                            anchors.fill: parent
                            cursorShape: Qt.PointingHandCursor
                            onClicked: root.toggleNip65Flag(index, "read")
                          }
                        }

                        Rectangle {
                          height: Style.space(22)
                          width: Style.space(50)
                          radius: Style.space(6)
                          color: modelData.write ? Commons.Util.alpha(root.cyan, 0.16) : root.bgCard
                          border.width: 1
                          border.color: modelData.write ? root.cyan : root.borderSubtle
                          anchors.verticalCenter: parent.verticalCenter
                          PlainText {
                            anchors.centerIn: parent
                            text: "Write"
                            color: modelData.write ? root.cyan : root.faint
                            font.family: Style.font.family
                            font.pixelSize: Style.font.caption - 2
                          }
                          MouseArea {
                            anchors.fill: parent
                            cursorShape: Qt.PointingHandCursor
                            onClicked: root.toggleNip65Flag(index, "write")
                          }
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
                            onClicked: root.removeNip65Relay(index)
                          }
                        }
                      }
                    }
                  }

                  Row {
                    width: parent.width
                    spacing: Style.space(8)

                    TextField {
                      width: Math.max(Style.space(180), parent.width - Style.space(220))
                      placeholderText: "wss://relay.damus.io"
                      text: root.nip65UrlDraft
                      onTextChanged: root.nip65UrlDraft = text
                      onAccepted: root.addNip65Relay()
                    }
                    Button {
                      text: root.nip65ReadDraft ? "R: On" : "R: Off"
                      bordered: true
                      onClicked: root.nip65ReadDraft = !root.nip65ReadDraft
                    }
                    Button {
                      text: root.nip65WriteDraft ? "W: On" : "W: Off"
                      bordered: true
                      onClicked: root.nip65WriteDraft = !root.nip65WriteDraft
                    }
                    Button { text: "+ Add"; bordered: true; onClicked: root.addNip65Relay() }
                  }

                  Row {
                    width: parent.width
                    spacing: Style.space(8)

                    Rectangle {
                      width: Style.space(200)
                      height: Style.space(34)
                      radius: Style.space(8)
                      gradient: Gradient {
                        orientation: Gradient.Horizontal
                        GradientStop { position: 0.0; color: root.violet }
                        GradientStop { position: 1.0; color: root.cyan }
                      }
                      PlainText {
                        anchors.centerIn: parent
                        text: "Save & Publish NIP-65"
                        color: "#FFFFFF"
                        font.family: Style.font.family
                        font.pixelSize: Style.font.body
                        font.bold: true
                      }
                      MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.PointingHandCursor
                        onClicked: root.saveNip65()
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
