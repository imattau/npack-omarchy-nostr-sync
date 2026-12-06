import QtQuick
import QtQuick.Controls as Controls
import Quickshell
import qs.Commons
import qs.Commons as Commons
import qs.Ui

// The card behind the bar icon.
//
// Main view uses a unified hero header, segmented tab bar (Overview, Sharing,
// Vault), and a sticky sync footer so the card stays compact and scannable.
// Anything that needs typing or key inspection happens in a focused subview
// with a back button.
Item {
  id: root

  property Item anchorItem: null
  property var bar: null
  property var status: ({})
  property bool open: false
  property var actionError: ""
  property var inviteInfo: null

  signal send(var payload)
  signal copy(string text)
  signal closed()

  readonly property var relay: status && status.relay ? status.relay : ({})
  readonly property var sync: status && status.sync ? status.sync : ({})
  readonly property var blossom: status && status.blossom ? status.blossom : ({})
  readonly property var drops: status && status.drops ? status.drops : []
  readonly property var notify: status && status.notify ? status.notify : ({})
  readonly property var identities: status && status.identities ? status.identities : []
  readonly property var discovered: relay && relay.discovered ? relay.discovered : []
  readonly property var peerList: status && status.peers && status.peers.list ? status.peers.list : []
  readonly property int peersOnline: status && status.peers ? Number(status.peers.online) || 0 : 0
  readonly property int relayClients: Number(relay.clients) || 0
  readonly property var space: status && status.space ? status.space : ({})

  readonly property bool autoMode: relay.mode === "auto"
  readonly property bool joining: relay.mode === "join"
  readonly property bool hosting: relay.hosting === true || relay.mode === "host"
  readonly property bool relayOff: relay.mode === "off"
  readonly property bool connected: relay.connected === true
  readonly property bool synced: sync.synced === true
  readonly property bool discoveryVisible: joining || autoMode

  readonly property color fg: Commons.Color.popups.text
  readonly property color muted: Commons.Util.alpha(fg, 0.72)
  readonly property color faint: Commons.Util.alpha(fg, 0.50)
  readonly property color accent: Commons.Color.accent
  readonly property color urgent: Commons.Color.urgent
  readonly property color surface: Commons.Util.alpha(fg, 0.045)
  readonly property color surfaceStrong: Commons.Util.alpha(fg, 0.09)
  readonly property color hairline: Commons.Util.alpha(fg, 0.10)
  readonly property int pad: Style.space(12)
  readonly property int gap: Style.space(10)

  property string view: "main"
  property string activeTab: "overview"
  property string localError: ""
  property string copiedKey: ""
  property string confirmDelete: ""
  property bool revealSecret: false

  property string generateLabel: ""
  property string importLabel: ""
  property string addNsec: ""
  property string joinNsec: ""
  property string urlDraft: ""
  property string selectedRelay: ""
  property string renameTarget: ""
  property string renameLabel: ""
  property string remoteUrlDraft: ""
  property string remoteBlossomDraft: ""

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
      ? root.accent
      : root.connected
        ? root.fg
        : root.muted

  readonly property string statusText: root.relayOff
    ? strings.t("status.paused")
    : root.synced
      ? strings.t("status.synced")
      : root.connected
        ? strings.t("status.connected")
        : root.discoveryVisible
          ? strings.t("status.searching")
          : strings.t("status.offline")

  readonly property string roleDescription: root.relayOff
    ? strings.t("relay.offDescription")
    : root.hosting
      ? (root.autoMode
          ? (root.relay.autoConnect ? strings.t("relay.autoHosting") : strings.t("relay.autoHostingOff"))
          : strings.t("relay.hostDescription"))
      : root.connected
        ? strings.t("relay.joinedDescription")
        : strings.t("relay.searchingDescription")

  readonly property string relayAddress: root.hosting
    ? (root.relay.lanUrl || "")
    : (root.relay.url || "")

  readonly property string viewTitle: root.view === "add"
    ? strings.t("identities.addTitle")
    : root.view === "invite"
      ? strings.t("invite.title")
      : root.view === "join"
        ? strings.t("join.title")
        : root.view === "rename"
          ? strings.t("identities.renameTitle")
          : ""

  Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  function close() { root.closed() }

  function formatBytes(bytes) {
    var n = Number(bytes) || 0
    if (n < 1024) return n + " B"
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB"
    return (n / (1024 * 1024)).toFixed(1) + " MB"
  }

  function request(name, extra) {
    var payload = { cmd: String(name) }
    if (extra) for (var key in extra) payload[key] = extra[key]
    root.send(payload)
  }

  function openView(name) {
    root.localError = ""
    root.revealSecret = false
    root.confirmDelete = ""
    if (name === "add") {
      root.addNsec = ""
      root.generateLabel = ""
      root.importLabel = ""
    }
    if (name === "join") root.joinNsec = ""
    root.view = name
    if (name === "invite") root.request("invite")
    if (name === "join") {
      var current = String(root.relay.url || "")
      if ((root.joining || root.autoMode) && current.indexOf("ws://") === 0
          && current.indexOf("ws://127.0.0.1") !== 0
          && current.indexOf("ws://localhost") !== 0) {
        root.urlDraft = current
      }
      root.request("status")
    }
  }

  function back() {
    root.localError = ""
    root.revealSecret = false
    root.confirmDelete = ""
    root.addNsec = ""
    root.joinNsec = ""
    root.view = "main"
  }

  function copyValue(label, value) {
    if (!value) return
    root.copy(String(value))
    root.copiedKey = label
    copiedTimer.restart()
  }

  function masked(value) {
    if (!value) return "—"
    if (root.revealSecret) return String(value)
    return "nsec1" + "•".repeat(20)
  }

  function relativeTime(timestamp) {
    var seconds = Math.max(0, Math.round((Date.now() - Number(timestamp)) / 1000))
    if (seconds < 90) return strings.t("connections.now")
    var minutes = Math.round(seconds / 60)
    if (minutes < 60) return strings.tn("connections.minutes", minutes).arg(Commons.I18n.formatNumber(minutes))
    var hours = Math.round(minutes / 60)
    return strings.tn("connections.hours", hours).arg(Commons.I18n.formatNumber(hours))
  }

  function lastSyncLabel() {
    var value = Number(root.sync && root.sync.lastSyncAt)
    if (!value) return strings.t("sync.never")
    var locale = Qt.locale(Commons.I18n.formatLocale)
    var when = new Date(value).toLocaleTimeString(locale, Locale.ShortFormat)
    return strings.t("sync.last").arg(when)
  }

  function submitGenerate() {
    root.request("identity.generate", { label: root.generateLabel.trim() })
    root.generateLabel = ""
    root.addNsec = ""
    root.view = "main"
    root.activeTab = "vault"
  }

  function submitImport() {
    if (!root.addNsec.trim()) {
      root.localError = strings.t("identities.missingKey")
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

  function openRename(identity) {
    root.renameTarget = String(identity.pubkey || "")
    root.renameLabel = String(identity.label || "")
    root.openView("rename")
  }

  function submitJoin() {
    if (!root.joinNsec.trim()) {
      root.localError = strings.t("identities.missingKey")
      return
    }
    var url = root.selectedRelay || root.urlDraft.trim()
    root.request("join", { nsec: root.joinNsec.trim(), url: url })
    root.joinNsec = ""
    root.view = "main"
    root.activeTab = "overview"
  }

  function submitUrl() {
    var url = root.urlDraft.trim()
    if (!url) return
    root.request("relay.set", { mode: "join", url: url })
    root.request("sync.now")
  }

  function useDiscovered(entry) {
    var url = "ws://" + entry.address + ":" + entry.port
    root.selectedRelay = url
    root.urlDraft = url
    root.request("relay.set", { mode: "join", url: url })
    root.request("sync.now")
  }

  Component.onCompleted: request("status")

  Timer {
    id: copiedTimer
    interval: 1800
    repeat: false
    onTriggered: root.copiedKey = ""
  }

  Timer {
    id: deleteConfirmTimer
    interval: 3200
    repeat: false
    onTriggered: root.confirmDelete = ""
  }

  onActiveTabChanged: flick.contentY = 0
  onViewChanged: flick.contentY = 0

  PopupCard {
    id: popup
    anchorItem: root.anchorItem
    bar: root.bar
    owner: root
    open: root.open
    contentWidth: popup.fittedContentWidth(Style.space(460))
    contentHeight: popup.fittedContentHeight(
      body.implicitHeight + (root.view === "main" ? footerRow.implicitHeight + root.gap + Style.space(6) : 0),
      Style.space(760))

    Flickable {
      id: flick
      width: parent.width
      height: Math.max(0, parent.height - (root.view === "main" ? footerRow.implicitHeight + root.gap + Style.space(6) : 0))
      contentWidth: width
      contentHeight: body.implicitHeight
      flickableDirection: Flickable.VerticalFlick
      clip: true
      boundsBehavior: Flickable.StopAtBounds
      Controls.ScrollBar.vertical: Controls.ScrollBar { policy: Controls.ScrollBar.AsNeeded }

      WheelHandler {
        acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad
        onWheel: (event) => {
          var maxY = Math.max(0, flick.contentHeight - flick.height)
          if (maxY <= 0) return
          var delta = event.pixelDelta.y !== 0 ? event.pixelDelta.y : (event.angleDelta.y * 0.5)
          flick.contentY = Math.max(0, Math.min(maxY, flick.contentY - delta))
          event.accepted = true
        }
      }

      Column {
        id: body
        width: flick.width
        spacing: root.gap

        // ======================================================== hero header
        Item {
          width: parent.width
          height: root.view === "main" ? heroRow.implicitHeight : subviewHeader.implicitHeight

          // Main hero header
          Row {
            id: heroRow
            visible: root.view === "main"
            width: parent.width
            spacing: Style.space(10)

            Rectangle {
              id: heroBadge
              width: Style.space(38)
              height: width
              radius: Style.cornerRadius
              color: Commons.Util.alpha(root.statusColor, 0.14)
              border.width: 1
              border.color: Commons.Util.alpha(root.statusColor, 0.28)
              anchors.verticalCenter: parent.verticalCenter

              PlainText {
                anchors.centerIn: parent
                text: root.errorText !== "" ? "󰀦" : "󰓦"
                color: root.statusColor
                font.family: Style.font.family
                font.pixelSize: Style.font.heading
              }
            }

            Column {
              width: Math.max(0, parent.width - heroBadge.width - headerSyncBtn.width - Style.space(20))
              spacing: Style.space(2)
              anchors.verticalCenter: parent.verticalCenter

              Row {
                width: parent.width
                spacing: Style.space(8)

                PlainText {
                  text: strings.t("title")
                  color: root.fg
                  font.family: Style.font.family
                  font.pixelSize: Style.font.title
                  font.bold: true
                  anchors.verticalCenter: parent.verticalCenter
                }

                Rectangle {
                  id: statusPill
                  width: statusPillRow.implicitWidth + Style.space(12)
                  height: statusPillRow.implicitHeight + Style.space(4)
                  radius: height / 2
                  color: Commons.Util.alpha(root.statusColor, 0.14)
                  border.width: 1
                  border.color: Commons.Util.alpha(root.statusColor, 0.25)
                  anchors.verticalCenter: parent.verticalCenter

                  Row {
                    id: statusPillRow
                    anchors.centerIn: parent
                    spacing: Style.space(5)

                    Rectangle {
                      width: Style.space(6)
                      height: width
                      radius: width / 2
                      color: root.statusColor
                      anchors.verticalCenter: parent.verticalCenter
                    }

                    PlainText {
                      text: root.statusText
                      color: root.statusColor
                      font.family: Style.font.family
                      font.pixelSize: Style.font.caption
                      font.bold: true
                    }
                  }
                }
              }

              PlainText {
                width: parent.width
                text: {
                  var device = root.status && root.status.deviceName ? String(root.status.deviceName) : ""
                  var npub = root.space && root.space.npub ? String(root.space.npub) : ""
                  return npub ? device + " · " + npub.slice(0, 16) + "…" : device
                }
                color: root.faint
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
                elide: Text.ElideRight
              }
            }

            Button {
              id: headerSyncBtn
              iconText: "󰑓"
              tooltipText: strings.t("sync.now")
              foreground: root.muted
              iconSize: Style.font.icon
              horizontalPadding: Style.space(6)
              verticalPadding: Style.space(6)
              anchors.verticalCenter: parent.verticalCenter
              onClicked: root.request("sync.now")
            }
          }

          // Subview header
          Row {
            id: subviewHeader
            visible: root.view !== "main"
            width: parent.width
            spacing: Style.space(8)

            Button {
              text: Commons.I18n.rightToLeft ? "→" : "←"
              tooltipText: strings.t("back")
              foreground: root.fg
              bordered: true
              fontSize: Style.font.icon
              horizontalPadding: Style.space(7)
              verticalPadding: Style.space(3)
              onClicked: root.back()
            }

            PlainText {
              text: root.viewTitle
              color: root.fg
              font.family: Style.font.family
              font.pixelSize: Style.font.subtitle
              font.bold: true
              anchors.verticalCenter: parent.verticalCenter
            }
          }
        }

        // ---------------------------------------------------------- error box
        Rectangle {
          width: parent.width
          height: errorRow.implicitHeight + root.pad
          visible: root.errorText !== ""
          radius: Style.cornerRadius
          color: Commons.Util.alpha(root.urgent, 0.12)
          border.width: 1
          border.color: Commons.Util.alpha(root.urgent, 0.35)

          Row {
            id: errorRow
            x: root.pad
            y: root.pad / 2
            width: parent.width - root.pad * 2
            spacing: Style.space(6)

            PlainText {
              text: "󰀦"
              color: root.urgent
              font.family: Style.font.family
              font.pixelSize: Style.font.bodySmall
              anchors.top: parent.top
            }

            PlainText {
              width: parent.width - Style.space(20)
              text: root.errorText
              color: root.urgent
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              wrapMode: Text.WordWrap
            }
          }
        }

        // ====================================================== segmented tabs
        Rectangle {
          visible: root.view === "main"
          width: parent.width
          height: tabRow.implicitHeight + Style.space(6)
          radius: Style.cornerRadius
          color: root.surface

          Row {
            id: tabRow
            x: Style.space(3)
            y: Style.space(3)
            width: parent.width - Style.space(6)
            spacing: Style.space(3)

            Repeater {
              model: [
                { id: "overview", label: strings.t("tabs.overview"), badge: root.peersOnline > 0 ? Commons.I18n.formatNumber(root.peersOnline) : "" },
                { id: "sharing", label: strings.t("tabs.sharing"), badge: "" },
                { id: "vault", label: strings.t("tabs.vault"), badge: root.identities.length > 0 ? Commons.I18n.formatNumber(root.identities.length) : "" }
              ]

              delegate: Rectangle {
                required property var modelData
                readonly property bool current: root.activeTab === modelData.id
                width: (tabRow.width - Style.space(6)) / 3
                height: tabInner.implicitHeight + Style.space(8)
                radius: Math.max(0, Style.cornerRadius - Style.space(2))
                color: current
                  ? Commons.Util.alpha(root.accent, 0.16)
                  : tabHover.hovered
                    ? root.surfaceStrong
                    : "transparent"
                border.width: current ? 1 : 0
                border.color: Commons.Util.alpha(root.accent, 0.30)

                Behavior on color {
                  ColorAnimation { duration: Style.duration(140); easing.type: Easing.OutCubic }
                }

                HoverHandler { id: tabHover }
                MouseArea {
                  anchors.fill: parent
                  cursorShape: Qt.PointingHandCursor
                  onClicked: root.activeTab = modelData.id
                }

                Row {
                  id: tabInner
                  anchors.centerIn: parent
                  spacing: Style.space(5)

                  PlainText {
                    text: modelData.label
                    color: current ? root.accent : (tabHover.hovered ? root.fg : root.muted)
                    font.family: Style.font.family
                    font.pixelSize: Style.font.bodySmall
                    font.bold: current
                    anchors.verticalCenter: parent.verticalCenter
                  }

                  Rectangle {
                    visible: modelData.badge !== ""
                    width: badgeText.implicitWidth + Style.space(8)
                    height: badgeText.implicitHeight + Style.space(2)
                    radius: height / 2
                    color: current
                      ? Commons.Util.alpha(root.accent, 0.22)
                      : root.surfaceStrong
                    anchors.verticalCenter: parent.verticalCenter

                    PlainText {
                      id: badgeText
                      anchors.centerIn: parent
                      text: modelData.badge
                      color: current ? root.accent : root.muted
                      font.family: Style.font.family
                      font.pixelSize: Style.font.caption
                      font.bold: current
                    }
                  }
                }
              }
            }
          }
        }

        // ============================================================ main view
        Column {
          width: parent.width
          visible: root.view === "main"
          spacing: root.gap

          // ----------------------------------------------------- tab: overview
          Column {
            width: parent.width
            visible: root.activeTab === "overview"
            spacing: root.gap

            // Relay section
            Column {
              width: parent.width
              spacing: Style.space(8)

              PanelSectionHeader {
                text: strings.t("relay.title")
                foreground: root.fg
                fontSize: Style.font.caption
              }

              ButtonGroup {
                width: parent.width
                focusable: false
                foreground: root.fg
                accent: root.accent
                fontSize: Style.font.bodySmall
                value: root.relay.mode || ""
                options: [
                  { value: "host", label: strings.t("relay.host"), tooltip: strings.t("relay.hostTip") },
                  { value: "auto", label: strings.t("relay.auto"), tooltip: strings.t("relay.autoTip") },
                  { value: "join", label: strings.t("relay.join"), tooltip: strings.t("relay.joinTip") },
                  { value: "off", label: strings.t("relay.off"), tooltip: strings.t("relay.offTip") }
                ]
                onChanged: function(mode) { root.request("relay.set", { mode: mode }) }
              }

              PlainText {
                width: parent.width
                text: root.roleDescription
                color: root.muted
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
                wrapMode: Text.WordWrap
              }

              // Copyable relay address chip
              BorderSurface {
                visible: root.relayAddress !== ""
                width: parent.width
                implicitHeight: addressRow.implicitHeight + Style.space(10)
                radius: Style.cornerRadius
                color: root.surface
                borderSpec: Border.controlSpec("normal", root.fg, root.accent)

                Row {
                  id: addressRow
                  x: Style.space(10)
                  width: parent.width - Style.space(16)
                  anchors.verticalCenter: parent.verticalCenter
                  spacing: Style.space(6)

                  PlainText {
                    text: "󰒍"
                    color: root.faint
                    font.family: Style.font.family
                    font.pixelSize: Style.font.bodySmall
                    anchors.verticalCenter: parent.verticalCenter
                  }

                  PlainText {
                    width: Math.max(0, parent.width - copyAddrBtn.width - Style.space(22))
                    text: root.relayAddress
                    color: root.fg
                    font.family: Style.font.family
                    font.pixelSize: Style.font.caption
                    elide: Text.ElideMiddle
                    anchors.verticalCenter: parent.verticalCenter
                  }

                  Button {
                    id: copyAddrBtn
                    text: root.copiedKey === "addr" ? strings.t("invite.copied") : ""
                    iconText: root.copiedKey === "addr" ? "󰄬" : "󰆏"
                    tooltipText: strings.t("invite.copyRelay")
                    foreground: root.copiedKey === "addr" ? root.accent : root.muted
                    fontSize: Style.font.caption
                    iconSize: Style.font.bodySmall
                    horizontalPadding: Style.space(6)
                    verticalPadding: Style.space(2)
                    onClicked: root.copyValue("addr", root.relayAddress)
                  }
                }
              }

              Toggle {
                width: parent.width
                visible: root.discoveryVisible
                label: strings.t("relay.autoConnect")
                description: strings.t("relay.autoConnectDescription")
                checked: root.relay.autoConnect === true
                foreground: root.fg
                accent: root.accent
                titleSize: Style.font.bodySmall
                descriptionSize: Style.font.caption
                onClicked: root.request("relay.set", { autoConnect: !(root.relay.autoConnect === true) })
              }

              Row {
                width: parent.width
                spacing: Style.space(6)

                Button {
                  visible: !root.hosting && root.connected
                  text: strings.t("relay.change")
                  tooltipText: strings.t("relay.changeTip")
                  foreground: root.fg
                  bordered: true
                  fontSize: Style.font.caption
                  horizontalPadding: Style.space(8)
                  verticalPadding: Style.space(4)
                  onClicked: root.openView("join")
                }

                Item {
                  width: Math.max(0, parent.width - pairingButton.width - ((!root.hosting && root.connected) ? Style.space(6) : 0))
                  height: 1
                }

                Button {
                  id: pairingButton
                  text: root.relayOff
                    ? strings.t("relay.enable")
                    : root.connected
                      ? strings.t("relay.invite")
                      : strings.t("relay.joinGroup")
                  iconText: root.relayOff ? "󰐊" : (root.connected ? "󰐕" : "󰌷")
                  selected: true
                  foreground: root.fg
                  fontSize: Style.font.bodySmall
                  iconSize: Style.font.bodySmall
                  horizontalPadding: Style.space(10)
                  verticalPadding: Style.space(5)
                  onClicked: {
                    if (root.relayOff) root.request("relay.set", { mode: "auto" })
                    else if (root.connected) root.openView("invite")
                    else root.openView("join")
                  }
                }
              }
            }

            PanelSeparator { foreground: root.fg }

            // Connections section
            Column {
              width: parent.width
              spacing: Style.space(6)

              Item {
                width: parent.width
                height: Math.max(connectionsTitle.implicitHeight, connMetaText.implicitHeight)

                PanelSectionHeader {
                  id: connectionsTitle
                  text: strings.t("connections.title")
                  foreground: root.fg
                  fontSize: Style.font.caption
                  anchors.left: parent.left
                  anchors.verticalCenter: parent.verticalCenter
                }

                PlainText {
                  id: connMetaText
                  text: root.hosting
                    ? strings.tn("connections.relayClients", root.relayClients).arg(Commons.I18n.formatNumber(root.relayClients))
                    : (root.peersOnline > 0
                        ? strings.tn("connections.online", root.peersOnline).arg(Commons.I18n.formatNumber(root.peersOnline))
                        : "")
                  color: root.faint
                  font.family: Style.font.family
                  font.pixelSize: Style.font.caption
                  anchors.right: parent.right
                  anchors.verticalCenter: parent.verticalCenter
                }
              }

              Repeater {
                model: root.peerList.slice(0, 4)
                delegate: Rectangle {
                  required property var modelData
                  width: parent.width
                  height: peerRow.implicitHeight + Style.space(12)
                  radius: Style.cornerRadius
                  color: root.surface

                  Row {
                    id: peerRow
                    x: Style.space(10)
                    width: parent.width - Style.space(20)
                    spacing: Style.space(8)
                    anchors.verticalCenter: parent.verticalCenter

                    Rectangle {
                      width: Style.space(7)
                      height: width
                      radius: width / 2
                      color: modelData.online ? root.accent : root.faint
                      anchors.verticalCenter: parent.verticalCenter
                    }

                    Column {
                      width: Math.max(0, parent.width - seenPill.width - Style.space(22))
                      spacing: 0

                      PlainText {
                        width: parent.width
                        text: modelData.device || strings.t("connections.desktop")
                        color: root.fg
                        font.family: Style.font.family
                        font.pixelSize: Style.font.bodySmall
                        font.bold: modelData.online === true
                        elide: Text.ElideRight
                      }
                      PlainText {
                        width: parent.width
                        text: String(modelData.npub).slice(0, 20) + "…"
                        color: root.faint
                        font.family: Style.font.family
                        font.pixelSize: Style.font.caption
                        elide: Text.ElideRight
                      }
                    }

                    Rectangle {
                      id: seenPill
                      width: seenText.implicitWidth + Style.space(10)
                      height: seenText.implicitHeight + Style.space(4)
                      radius: height / 2
                      color: modelData.online ? Commons.Util.alpha(root.accent, 0.14) : root.surfaceStrong
                      anchors.verticalCenter: parent.verticalCenter

                      PlainText {
                        id: seenText
                        anchors.centerIn: parent
                        text: modelData.online ? strings.t("connections.now") : root.relativeTime(modelData.lastSeen)
                        color: modelData.online ? root.accent : root.faint
                        font.family: Style.font.family
                        font.pixelSize: Style.font.caption
                      }
                    }
                  }
                }
              }

              // Empty state for peers
              Rectangle {
                visible: root.peerList.length === 0
                width: parent.width
                height: emptyPeersRow.implicitHeight + Style.space(14)
                radius: Style.cornerRadius
                color: root.surface

                Row {
                  id: emptyPeersRow
                  x: Style.space(10)
                  width: parent.width - Style.space(20)
                  spacing: Style.space(10)
                  anchors.verticalCenter: parent.verticalCenter

                  PlainText {
                    text: "󰍹"
                    color: root.faint
                    font.family: Style.font.family
                    font.pixelSize: Style.font.heading
                    anchors.verticalCenter: parent.verticalCenter
                  }

                  Column {
                    width: parent.width - Style.space(32)
                    spacing: Style.space(2)

                    PlainText {
                      width: parent.width
                      text: strings.t("connections.none")
                      color: root.muted
                      font.family: Style.font.family
                      font.pixelSize: Style.font.bodySmall
                    }
                    PlainText {
                      width: parent.width
                      text: strings.t("connections.hint")
                      color: root.faint
                      font.family: Style.font.family
                      font.pixelSize: Style.font.caption
                      wrapMode: Text.WordWrap
                    }
                  }
                }
              }
            }
            // Card: LAN Drop
            Column {
              width: parent.width
              spacing: Style.space(6)
              visible: root.sync.drop === true

              Item {
                width: parent.width
                height: Math.max(dropHeader.implicitHeight, dropActionsRow.implicitHeight)

                PanelSectionHeader {
                  id: dropHeader
                  text: strings.t("drop.title")
                  foreground: root.fg
                  anchors.verticalCenter: parent.verticalCenter
                }

                Row {
                  id: dropActionsRow
                  anchors.right: parent.right
                  anchors.verticalCenter: parent.verticalCenter
                  spacing: Style.space(4)

                  Button {
                    text: strings.t("drop.sendClip")
                    foreground: root.fg
                    bordered: true
                    fontSize: Style.font.caption
                    horizontalPadding: Style.space(7)
                    verticalPadding: Style.space(2)
                    onClicked: root.request("drop.clip")
                  }

                  Button {
                    text: strings.t("drop.sendShot")
                    foreground: root.fg
                    bordered: true
                    fontSize: Style.font.caption
                    horizontalPadding: Style.space(7)
                    verticalPadding: Style.space(2)
                    onClicked: root.request("drop.screenshot")
                  }

                  Button {
                    visible: root.drops.length > 0
                    text: strings.t("drop.clear")
                    foreground: root.muted
                    fontSize: Style.font.caption
                    horizontalPadding: Style.space(6)
                    verticalPadding: Style.space(2)
                    onClicked: root.request("drop.clear")
                  }
                }
              }

              Repeater {
                model: root.drops.slice(0, 3)
                delegate: Rectangle {
                  required property var modelData
                  width: parent.width
                  height: dropItemRow.implicitHeight + Style.space(10)
                  radius: Style.cornerRadius
                  color: root.surface

                  Row {
                    id: dropItemRow
                    x: Style.space(10)
                    width: parent.width - Style.space(20)
                    spacing: Style.space(6)
                    anchors.verticalCenter: parent.verticalCenter

                    Column {
                      width: Math.max(0, parent.width - dropBtns.width - Style.space(8))
                      spacing: 0

                      PlainText {
                        width: parent.width
                        text: modelData.kind === "text" && modelData.preview ? modelData.preview : (modelData.name || "drop")
                        color: root.fg
                        font.family: Style.font.family
                        font.pixelSize: Style.font.bodySmall
                        elide: Text.ElideRight
                      }

                      PlainText {
                        width: parent.width
                        text: (modelData.sender || strings.t("connections.desktop")) + " · " + root.formatBytes(modelData.size || 0)
                        color: root.faint
                        font.family: Style.font.family
                        font.pixelSize: Style.font.caption
                        elide: Text.ElideRight
                      }
                    }

                    Row {
                      id: dropBtns
                      spacing: Style.space(4)
                      anchors.verticalCenter: parent.verticalCenter

                      Button {
                        text: strings.t("drop.copy")
                        foreground: root.accent
                        bordered: true
                        fontSize: Style.font.caption
                        horizontalPadding: Style.space(6)
                        verticalPadding: Style.space(2)
                        onClicked: root.request("drop.pull", { dropId: modelData.id, copy: true })
                      }

                      Button {
                        text: strings.t("drop.save")
                        foreground: root.fg
                        bordered: true
                        fontSize: Style.font.caption
                        horizontalPadding: Style.space(6)
                        verticalPadding: Style.space(2)
                        onClicked: root.request("drop.pull", { dropId: modelData.id, copy: false })
                      }
                    }
                  }
                }
              }

              PlainText {
                visible: root.drops.length === 0
                width: parent.width
                text: strings.t("drop.empty")
                color: root.faint
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
                wrapMode: Text.WordWrap
              }
            }
          }

          // ------------------------------------------------------ tab: sharing
          Column {
            width: parent.width
            visible: root.activeTab === "sharing"
            spacing: root.gap

            Toggle {
              width: parent.width
              label: strings.t("sharing.look")
              description: strings.t("sharing.lookDescription")
              checked: root.sync.look === true
              foreground: root.fg
              accent: root.accent
              titleSize: Style.font.bodySmall
              descriptionSize: Style.font.caption
              onClicked: root.request("sync.set", { key: "look", value: !(root.sync.look === true) })
            }

            Row {
              width: parent.width
              visible: root.sync.look === true
              spacing: Style.space(6)

              Button {
                text: strings.t("sharing.shareLook")
                iconText: "󰕒"
                tooltipText: strings.t("sharing.shareLookTip")
                foreground: root.fg
                bordered: true
                fontSize: Style.font.caption
                iconSize: Style.font.bodySmall
                horizontalPadding: Style.space(8)
                verticalPadding: Style.space(4)
                onClicked: root.request("look.push")
              }
              Button {
                text: strings.t("sharing.applyLook")
                iconText: "󰸉"
                tooltipText: strings.t("sharing.applyLookTip")
                foreground: root.fg
                bordered: true
                fontSize: Style.font.caption
                iconSize: Style.font.bodySmall
                horizontalPadding: Style.space(8)
                verticalPadding: Style.space(4)
                onClicked: root.request("look.apply")
              }
            }

            Button {
              width: parent.width
              visible: root.sync.hasPendingBarLayout === true
              text: strings.t("sharing.applyBarLayout")
              selected: true
              foreground: root.fg
              fontSize: Style.font.caption
              horizontalPadding: Style.space(8)
              verticalPadding: Style.space(4)
              onClicked: root.request("bar.apply")
            }

            PanelSeparator { foreground: root.fg }

            Toggle {
              width: parent.width
              label: strings.t("sharing.agents")
              description: strings.t("sharing.agentsDescription")
              checked: root.sync.agents === true
              foreground: root.fg
              accent: root.accent
              titleSize: Style.font.bodySmall
              descriptionSize: Style.font.caption
              onClicked: root.request("sync.set", { key: "agents", value: !(root.sync.agents === true) })
            }

            PanelSeparator { foreground: root.fg }

            Column {
              width: parent.width
              spacing: Style.space(4)

              Toggle {
                width: parent.width
                label: strings.t("sharing.aiConfigs")
                description: strings.t("sharing.aiConfigsDescription")
                checked: root.sync.aiConfigs === true
                foreground: root.fg
                accent: root.accent
                titleSize: Style.font.bodySmall
                descriptionSize: Style.font.caption
                onClicked: root.request("sync.set", { key: "aiConfigs", value: !(root.sync.aiConfigs === true) })
              }

              Row {
                width: parent.width
                spacing: Style.space(8)
                visible: root.sync.aiConfigs === true

                Rectangle {
                  width: aiCountsLabel.implicitWidth + Style.space(12)
                  height: aiCountsLabel.implicitHeight + Style.space(4)
                  radius: Style.cornerRadius
                  color: root.surface
                  anchors.verticalCenter: parent.verticalCenter

                  PlainText {
                    id: aiCountsLabel
                    anchors.centerIn: parent
                    text: strings.t("sharing.aiConfigsCounts")
                      .arg(Commons.I18n.formatNumber(root.sync.aiConfigCount || 0))
                      .arg(Commons.I18n.formatNumber(root.sync.aiSkillCount || 0))
                    color: root.faint
                    font.family: Style.font.family
                    font.pixelSize: Style.font.caption
                  }
                }

                Button {
                  text: strings.t("sharing.applyAiConfigs")
                  iconText: root.sync.applyAiConfigs === true ? "󰄬" : "󰄱"
                  foreground: root.sync.applyAiConfigs === true ? root.accent : root.fg
                  bordered: true
                  fontSize: Style.font.caption
                  iconSize: Style.font.bodySmall
                  horizontalPadding: Style.space(8)
                  verticalPadding: Style.space(3)
                  onClicked: root.request("sync.set", { key: "applyAiConfigs", value: !(root.sync.applyAiConfigs === true) })
                }
              }
            }

            PanelSeparator { foreground: root.fg }

            Column {
              width: parent.width
              spacing: Style.space(4)

              Toggle {
                width: parent.width
                label: strings.t("sharing.store")
                description: strings.t("sharing.storeDescription")
                checked: root.sync.store === true
                foreground: root.fg
                accent: root.accent
                titleSize: Style.font.bodySmall
                descriptionSize: Style.font.caption
                onClicked: root.request("sync.set", { key: "store", value: !(root.sync.store === true) })
              }

              Rectangle {
                width: storeKeysLabel.implicitWidth + Style.space(12)
                height: storeKeysLabel.implicitHeight + Style.space(4)
                radius: Style.cornerRadius
                color: root.surface

                PlainText {
                  id: storeKeysLabel
                  anchors.centerIn: parent
                  text: strings.t("sharing.storeKeys").arg(Commons.I18n.formatNumber(root.sync.storeKeys || 0))
                  color: root.faint
                  font.family: Style.font.family
                  font.pixelSize: Style.font.caption
                }
              }
            }

            PanelSeparator { foreground: root.fg }

            Column {
              width: parent.width
              spacing: Style.space(4)

              Toggle {
                width: parent.width
                label: strings.t("sharing.blossom")
                description: strings.t("sharing.blossomDescription")
                checked: root.sync.blossom === true
                foreground: root.fg
                accent: root.accent
                titleSize: Style.font.bodySmall
                descriptionSize: Style.font.caption
                onClicked: root.request("sync.set", { key: "blossom", value: !(root.sync.blossom === true) })
              }

              Row {
                width: parent.width
                spacing: Style.space(6)
                visible: root.sync.blossom === true

                Rectangle {
                  width: blossomStatsLabel.implicitWidth + Style.space(12)
                  height: blossomStatsLabel.implicitHeight + Style.space(4)
                  radius: Style.cornerRadius
                  color: root.surface

                  PlainText {
                    id: blossomStatsLabel
                    anchors.centerIn: parent
                    text: strings.t("sharing.blossomStats")
                      .arg(Commons.I18n.formatNumber(root.blossom.count || 0))
                      .arg(root.formatBytes(root.blossom.bytes || 0))
                    color: root.faint
                    font.family: Style.font.family
                    font.pixelSize: Style.font.caption
                  }
                }

                Button {
                  visible: (root.blossom.count || 0) > 0
                  text: strings.t("sharing.blossomClear")
                  fontSize: Style.font.caption
                  horizontalPadding: Style.space(8)
                  verticalPadding: Style.space(3)
                  onClicked: root.request("blossom.clear")
                }
              }
            }

            PanelSeparator { foreground: root.fg }

            Toggle {
              width: parent.width
              label: strings.t("sharing.customThemes")
              description: strings.t("sharing.customThemesDescription")
              checked: root.sync.customThemes === true
              foreground: root.fg
              accent: root.accent
              titleSize: Style.font.bodySmall
              descriptionSize: Style.font.caption
              onClicked: root.request("sync.set", { key: "customThemes", value: !(root.sync.customThemes === true) })
            }

            Toggle {
              width: parent.width
              label: strings.t("sharing.customPlugins")
              description: strings.t("sharing.customPluginsDescription")
              checked: root.sync.customPlugins === true
              foreground: root.fg
              accent: root.accent
              titleSize: Style.font.bodySmall
              descriptionSize: Style.font.caption
              onClicked: root.request("sync.set", { key: "customPlugins", value: !(root.sync.customPlugins === true) })
            }

            Toggle {
              width: parent.width
              label: strings.t("sharing.mcpConfigs")
              description: strings.t("sharing.mcpConfigsDescription")
              checked: root.sync.mcpConfigs === true
              foreground: root.fg
              accent: root.accent
              titleSize: Style.font.bodySmall
              descriptionSize: Style.font.caption
              onClicked: root.request("sync.set", { key: "mcpConfigs", value: !(root.sync.mcpConfigs === true) })
            }

            Column {
              width: parent.width
              spacing: Style.space(4)

              Toggle {
                width: parent.width
                label: strings.t("sharing.dotfiles")
                description: strings.t("sharing.dotfilesDescription")
                checked: root.sync.dotfiles === true
                foreground: root.fg
                accent: root.accent
                titleSize: Style.font.bodySmall
                descriptionSize: Style.font.caption
                onClicked: root.request("sync.set", { key: "dotfiles", value: !(root.sync.dotfiles === true) })
              }

              Button {
                visible: root.sync.dotfiles === true
                text: strings.t("sharing.applyDotfiles")
                iconText: root.sync.applyDotfiles === true ? "󰄬" : "󰄱"
                foreground: root.sync.applyDotfiles === true ? root.accent : root.fg
                bordered: true
                fontSize: Style.font.caption
                iconSize: Style.font.bodySmall
                horizontalPadding: Style.space(8)
                verticalPadding: Style.space(3)
                onClicked: root.request("sync.set", { key: "applyDotfiles", value: !(root.sync.applyDotfiles === true) })
              }
            }

            PanelSeparator { foreground: root.fg }

            Toggle {
              width: parent.width
              label: strings.t("sharing.notifyDrops")
              checked: root.notify.drops === true
              foreground: root.fg
              accent: root.accent
              titleSize: Style.font.bodySmall
              onClicked: root.request("notify.set", { key: "drops", value: !(root.notify.drops === true) })
            }

            Toggle {
              width: parent.width
              label: strings.t("sharing.notifyPeers")
              checked: root.notify.peers === true
              foreground: root.fg
              accent: root.accent
              titleSize: Style.font.bodySmall
              onClicked: root.request("notify.set", { key: "peers", value: !(root.notify.peers === true) })
            }

            PanelSeparator { foreground: root.fg }

            Column {
              width: parent.width
              spacing: Style.space(6)

              Toggle {
                width: parent.width
                label: strings.t("sharing.offLan")
                description: strings.t("sharing.offLanDescription")
                checked: root.relay.offLanFallback === true
                foreground: root.fg
                accent: root.accent
                titleSize: Style.font.bodySmall
                descriptionSize: Style.font.caption
                onClicked: root.request("relay.set", { offLanFallback: !(root.relay.offLanFallback === true) })
              }

              Column {
                width: parent.width
                spacing: Style.space(4)
                visible: root.relay.offLanFallback === true

                TextField {
                  width: parent.width
                  text: root.remoteUrlDraft || (root.relay.remoteUrl || "")
                  placeholderText: strings.t("sharing.remoteRelayPlaceholder")
                  foreground: root.fg
                  verticalPadding: Style.space(4)
                  onTextChanged: root.remoteUrlDraft = text
                }

                TextField {
                  width: parent.width
                  text: root.remoteBlossomDraft || (root.relay.remoteBlossomUrl || "")
                  placeholderText: strings.t("sharing.remoteBlossomPlaceholder")
                  foreground: root.fg
                  verticalPadding: Style.space(4)
                  onTextChanged: root.remoteBlossomDraft = text
                }

                Button {
                  text: strings.t("sharing.saveRemote")
                  foreground: root.fg
                  bordered: true
                  fontSize: Style.font.caption
                  horizontalPadding: Style.space(8)
                  verticalPadding: Style.space(3)
                  onClicked: root.request("relay.set", {
                    remoteUrl: root.remoteUrlDraft || (root.relay.remoteUrl || ""),
                    remoteBlossomUrl: root.remoteBlossomDraft || (root.relay.remoteBlossomUrl || ""),
                  })
                }
              }
            }
          }

          // -------------------------------------------------------- tab: vault
          Column {
            width: parent.width
            visible: root.activeTab === "vault"
            spacing: Style.space(8)

            Item {
              width: parent.width
              height: Math.max(identitiesTitle.implicitHeight, addIdentityButton.implicitHeight)

              PanelSectionHeader {
                id: identitiesTitle
                text: strings.t("identities.title")
                foreground: root.fg
                fontSize: Style.font.caption
                anchors.left: parent.left
                anchors.verticalCenter: parent.verticalCenter
              }

              Button {
                id: addIdentityButton
                text: strings.t("identities.add")
                iconText: "󰐕"
                selected: true
                foreground: root.fg
                fontSize: Style.font.caption
                iconSize: Style.font.bodySmall
                horizontalPadding: Style.space(8)
                verticalPadding: Style.space(3)
                anchors.right: parent.right
                anchors.verticalCenter: parent.verticalCenter
                onClicked: root.openView("add")
              }
            }

            Repeater {
              model: root.identities
              delegate: BorderSurface {
                required property var modelData
                readonly property bool isSync: modelData.isDefault === true
                width: parent.width
                implicitHeight: identityRow.implicitHeight + Style.space(12)
                radius: Style.cornerRadius
                color: isSync
                  ? Commons.Util.alpha(root.accent, 0.08)
                  : (identityHover.hovered ? root.surfaceStrong : root.surface)
                borderSpec: isSync
                  ? Border.controlSpec("selected", root.fg, root.accent)
                  : Border.controlSpec("normal", root.fg, root.accent)

                HoverHandler { id: identityHover }

                Item {
                  id: identityRow
                  x: Style.space(10)
                  width: parent.width - Style.space(16)
                  height: implicitHeight
                  implicitHeight: Math.max(identityText.implicitHeight, identityActions.implicitHeight)
                  anchors.verticalCenter: parent.verticalCenter

                  Column {
                    id: identityText
                    anchors.left: parent.left
                    anchors.right: identityActions.left
                    anchors.rightMargin: Style.space(6)
                    anchors.verticalCenter: parent.verticalCenter
                    spacing: 0

                    PlainText {
                      width: parent.width
                      text: modelData.label
                      color: isSync ? root.accent : root.fg
                      font.family: Style.font.family
                      font.pixelSize: Style.font.bodySmall
                      font.bold: isSync
                      elide: Text.ElideRight
                    }
                    PlainText {
                      width: parent.width
                      text: String(modelData.npub).slice(0, 22) + "…"
                      color: root.faint
                      font.family: Style.font.family
                      font.pixelSize: Style.font.caption
                      elide: Text.ElideRight
                    }
                  }

                  Row {
                    id: identityActions
                    anchors.right: parent.right
                    anchors.verticalCenter: parent.verticalCenter
                    spacing: Style.space(4)

                    Rectangle {
                      visible: isSync
                      width: syncBadgeText.implicitWidth + Style.space(10)
                      height: syncBadgeText.implicitHeight + Style.space(4)
                      radius: height / 2
                      color: Commons.Util.alpha(root.accent, 0.18)
                      anchors.verticalCenter: parent.verticalCenter

                      PlainText {
                        id: syncBadgeText
                        anchors.centerIn: parent
                        text: strings.t("identities.syncBadge")
                        color: root.accent
                        font.family: Style.font.family
                        font.pixelSize: Style.font.caption
                        font.bold: true
                      }
                    }

                    Button {
                      visible: !isSync
                      text: strings.t("identities.use")
                      tooltipText: strings.t("identities.useTip")
                      foreground: root.fg
                      bordered: true
                      fontSize: Style.font.caption
                      horizontalPadding: Style.space(7)
                      verticalPadding: Style.space(2)
                      onClicked: root.request("identity.default", { pubkey: modelData.pubkey })
                    }

                    Button {
                      text: "󰏫"
                      tooltipText: strings.t("identities.rename")
                      foreground: root.muted
                      fontSize: Style.font.bodySmall
                      horizontalPadding: Style.space(5)
                      verticalPadding: Style.space(2)
                      onClicked: root.openRename(modelData)
                    }

                    Button {
                      visible: !isSync
                      text: root.confirmDelete === modelData.pubkey
                        ? strings.t("identities.confirm")
                        : "󰆴"
                      tooltipText: strings.t("identities.delete")
                      foreground: root.confirmDelete === modelData.pubkey ? root.urgent : root.muted
                      bordered: root.confirmDelete === modelData.pubkey
                      fontSize: root.confirmDelete === modelData.pubkey ? Style.font.caption : Style.font.bodySmall
                      horizontalPadding: Style.space(5)
                      verticalPadding: Style.space(2)
                      onClicked: {
                        if (root.confirmDelete === modelData.pubkey) {
                          root.confirmDelete = ""
                          root.request("identity.delete", { pubkey: modelData.pubkey })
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

            PlainText {
              width: parent.width
              visible: root.identities.length === 1
              text: strings.t("identities.onlyOneHint")
              color: root.faint
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              wrapMode: Text.WordWrap
            }

            PlainText {
              width: parent.width
              visible: root.identities.length > 1
              text: strings.t("identities.switchWarning")
              color: root.faint
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              wrapMode: Text.WordWrap
            }
          }
        }

        // ================================================================ add
        Column {
          width: parent.width
          visible: root.view === "add"
          spacing: root.gap

          PlainText {
            width: parent.width
            text: strings.t("identities.addIntro")
            color: root.muted
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
            wrapMode: Text.WordWrap
          }

          Rectangle {
            width: parent.width
            height: generateInner.implicitHeight + root.pad * 2
            radius: Style.cornerRadius
            color: root.surface

            Column {
              id: generateInner
              x: root.pad
              y: root.pad
              width: parent.width - root.pad * 2
              spacing: Style.space(6)

              PlainText {
                width: parent.width
                text: strings.t("identities.generateTitle")
                color: root.fg
                font.family: Style.font.family
                font.pixelSize: Style.font.bodySmall
                font.bold: true
              }
              PlainText {
                width: parent.width
                text: strings.t("identities.generateDescription")
                color: root.faint
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
                wrapMode: Text.WordWrap
              }
              TextField {
                width: parent.width
                text: root.generateLabel
                placeholderText: strings.t("identities.labelOptional")
                foreground: root.fg
                verticalPadding: Style.space(4)
                onTextChanged: root.generateLabel = text
              }
              Button {
                text: strings.t("identities.generate")
                selected: true
                foreground: root.fg
                fontSize: Style.font.bodySmall
                horizontalPadding: Style.space(10)
                verticalPadding: Style.space(4)
                onClicked: root.submitGenerate()
              }
            }
          }

          PlainText {
            width: parent.width
            text: strings.t("identities.or")
            color: root.faint
            font.family: Style.font.family
            font.pixelSize: Style.font.caption
            horizontalAlignment: Text.AlignHCenter
          }

          Rectangle {
            width: parent.width
            height: importInner.implicitHeight + root.pad * 2
            radius: Style.cornerRadius
            color: root.surface

            Column {
              id: importInner
              x: root.pad
              y: root.pad
              width: parent.width - root.pad * 2
              spacing: Style.space(6)

              PlainText {
                width: parent.width
                text: strings.t("identities.importTitle")
                color: root.fg
                font.family: Style.font.family
                font.pixelSize: Style.font.bodySmall
                font.bold: true
              }
              PlainText {
                width: parent.width
                text: strings.t("identities.importDescription")
                color: root.faint
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
                wrapMode: Text.WordWrap
              }
              TextField {
                width: parent.width
                text: root.importLabel
                placeholderText: strings.t("identities.labelOptional")
                foreground: root.fg
                verticalPadding: Style.space(4)
                onTextChanged: root.importLabel = text
              }
              TextField {
                width: parent.width
                text: root.addNsec
                placeholderText: strings.t("identities.nsecPlaceholder")
                password: true
                revealed: root.revealSecret
                foreground: root.fg
                verticalPadding: Style.space(4)
                onTextChanged: root.addNsec = text
                onAccepted: root.submitImport()
              }
              Row {
                spacing: Style.space(6)
                Button {
                  text: root.revealSecret ? strings.t("identities.hide") : strings.t("identities.reveal")
                  foreground: root.fg
                  bordered: true
                  fontSize: Style.font.caption
                  horizontalPadding: Style.space(8)
                  verticalPadding: Style.space(3)
                  onClicked: root.revealSecret = !root.revealSecret
                }
                Button {
                  text: strings.t("identities.import")
                  selected: true
                  foreground: root.fg
                  fontSize: Style.font.bodySmall
                  horizontalPadding: Style.space(10)
                  verticalPadding: Style.space(3)
                  onClicked: root.submitImport()
                }
              }
            }
          }

          PlainText {
            width: parent.width
            text: strings.t("identities.notDefaultNote")
            color: root.faint
            font.family: Style.font.family
            font.pixelSize: Style.font.caption
            wrapMode: Text.WordWrap
          }
        }

        // ============================================================ invite
        Column {
          width: parent.width
          visible: root.view === "invite"
          spacing: root.gap

          PlainText {
            width: parent.width
            text: strings.t("invite.intro")
            color: root.muted
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
            wrapMode: Text.WordWrap
          }

          // Relay address copy field
          Column {
            width: parent.width
            spacing: Style.space(4)

            PanelSectionHeader {
              text: strings.t("invite.relay")
              foreground: root.fg
              fontSize: Style.font.caption
            }

            BorderSurface {
              width: parent.width
              implicitHeight: inviteRelayRow.implicitHeight + Style.space(12)
              radius: Style.cornerRadius
              color: root.surface
              borderSpec: Border.controlSpec("normal", root.fg, root.accent)

              Row {
                id: inviteRelayRow
                x: Style.space(10)
                width: parent.width - Style.space(16)
                anchors.verticalCenter: parent.verticalCenter
                spacing: Style.space(6)

                PlainText {
                  width: Math.max(0, parent.width - inviteCopyRelayBtn.width - Style.space(6))
                  text: root.inviteInfo && root.inviteInfo.relayUrl ? root.inviteInfo.relayUrl : (root.relay.lanUrl || "—")
                  color: root.fg
                  font.family: Style.font.family
                  font.pixelSize: Style.font.bodySmall
                  elide: Text.ElideMiddle
                  anchors.verticalCenter: parent.verticalCenter
                }

                Button {
                  id: inviteCopyRelayBtn
                  text: root.copiedKey === "relay" ? strings.t("invite.copied") : ""
                  iconText: root.copiedKey === "relay" ? "󰄬" : "󰆏"
                  tooltipText: strings.t("invite.copyRelay")
                  foreground: root.copiedKey === "relay" ? root.accent : root.muted
                  fontSize: Style.font.caption
                  iconSize: Style.font.bodySmall
                  horizontalPadding: Style.space(6)
                  verticalPadding: Style.space(3)
                  onClicked: root.copyValue("relay", root.inviteInfo && root.inviteInfo.relayUrl ? root.inviteInfo.relayUrl : root.relay.lanUrl)
                }
              }
            }
          }

          // Sync key copy field
          Column {
            width: parent.width
            spacing: Style.space(4)

            PanelSectionHeader {
              text: strings.t("invite.key")
              foreground: root.fg
              fontSize: Style.font.caption
            }

            BorderSurface {
              width: parent.width
              implicitHeight: inviteKeyRow.implicitHeight + Style.space(12)
              radius: Style.cornerRadius
              color: root.surface
              borderSpec: Border.controlSpec("normal", root.fg, root.accent)

              Row {
                id: inviteKeyRow
                x: Style.space(10)
                width: parent.width - Style.space(16)
                anchors.verticalCenter: parent.verticalCenter
                spacing: Style.space(4)

                PlainText {
                  width: Math.max(0, parent.width - inviteRevealBtn.width - inviteCopyKeyBtn.width - Style.space(8))
                  text: root.masked(root.inviteInfo && root.inviteInfo.nsec ? root.inviteInfo.nsec : "")
                  color: root.fg
                  font.family: Style.font.family
                  font.pixelSize: Style.font.caption
                  wrapMode: Text.WrapAnywhere
                  anchors.verticalCenter: parent.verticalCenter
                }

                Button {
                  id: inviteRevealBtn
                  iconText: root.revealSecret ? "󰈉" : "󰈈"
                  tooltipText: root.revealSecret ? strings.t("identities.hide") : strings.t("identities.reveal")
                  foreground: root.muted
                  iconSize: Style.font.bodySmall
                  horizontalPadding: Style.space(6)
                  verticalPadding: Style.space(3)
                  onClicked: root.revealSecret = !root.revealSecret
                }

                Button {
                  id: inviteCopyKeyBtn
                  text: root.copiedKey === "key" ? strings.t("invite.copied") : ""
                  iconText: root.copiedKey === "key" ? "󰄬" : "󰆏"
                  tooltipText: strings.t("invite.copyKey")
                  foreground: root.copiedKey === "key" ? root.accent : root.muted
                  fontSize: Style.font.caption
                  iconSize: Style.font.bodySmall
                  horizontalPadding: Style.space(6)
                  verticalPadding: Style.space(3)
                  onClicked: root.copyValue("key", root.inviteInfo && root.inviteInfo.nsec ? root.inviteInfo.nsec : "")
                }
              }
            }
          }

          PlainText {
            width: parent.width
            text: strings.t("invite.note")
            color: root.faint
            font.family: Style.font.family
            font.pixelSize: Style.font.caption
            wrapMode: Text.WordWrap
          }
        }

        // ============================================================== join
        Column {
          width: parent.width
          visible: root.view === "join"
          spacing: root.gap

          PlainText {
            width: parent.width
            text: strings.t("join.intro")
            color: root.muted
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
            wrapMode: Text.WordWrap
          }

          Rectangle {
            width: parent.width
            height: joinRelayInner.implicitHeight + root.pad * 2
            radius: Style.cornerRadius
            color: root.surface

            Column {
              id: joinRelayInner
              x: root.pad
              y: root.pad
              width: parent.width - root.pad * 2
              spacing: Style.space(6)

              Item {
                width: parent.width
                height: Math.max(joinRelayTitle.implicitHeight, searchRelayBtn.implicitHeight)

                PanelSectionHeader {
                  id: joinRelayTitle
                  text: strings.t("join.relayTitle")
                  foreground: root.fg
                  fontSize: Style.font.caption
                  anchors.left: parent.left
                  anchors.verticalCenter: parent.verticalCenter
                }
                Button {
                  id: searchRelayBtn
                  text: strings.t("join.search")
                  foreground: root.fg
                  bordered: true
                  fontSize: Style.font.caption
                  horizontalPadding: Style.space(7)
                  verticalPadding: Style.space(2)
                  anchors.right: parent.right
                  anchors.verticalCenter: parent.verticalCenter
                  onClicked: root.request("relay.discover")
                }
              }

              PlainText {
                width: parent.width
                visible: root.discovered.length === 0
                text: strings.t("join.none")
                color: root.faint
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
              }
              PlainText {
                width: parent.width
                visible: root.relay.discoveryError !== undefined && root.relay.discoveryError !== ""
                text: strings.t("join.discoveryError")
                color: root.urgent
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
                wrapMode: Text.WordWrap
              }

              Repeater {
                model: root.discovered.slice(0, 3)
                delegate: Item {
                  required property var modelData
                  width: joinRelayInner.width
                  height: discoveredRow.implicitHeight + Style.space(4)

                  Row {
                    id: discoveredRow
                    width: parent.width
                    spacing: Style.space(6)
                    anchors.verticalCenter: parent.verticalCenter

                    Rectangle {
                      width: Style.space(6)
                      height: width
                      radius: width / 2
                      color: modelData.matches ? root.accent : root.faint
                      anchors.verticalCenter: parent.verticalCenter
                    }

                    Column {
                      width: Math.max(0, parent.width - useRelayButton.width - Style.space(18))
                      spacing: 0
                      PlainText {
                        width: parent.width
                        text: modelData.device || modelData.name
                        color: modelData.matches ? root.accent : root.fg
                        font.family: Style.font.family
                        font.pixelSize: Style.font.bodySmall
                        elide: Text.ElideRight
                      }
                      PlainText {
                        width: parent.width
                        text: modelData.address + ":" + modelData.port
                        color: root.faint
                        font.family: Style.font.family
                        font.pixelSize: Style.font.caption
                        elide: Text.ElideRight
                      }
                    }

                    Button {
                      id: useRelayButton
                      text: root.selectedRelay === ("ws://" + modelData.address + ":" + modelData.port)
                        ? strings.t("join.selected")
                        : strings.t("join.use")
                      selected: root.selectedRelay === ("ws://" + modelData.address + ":" + modelData.port)
                      foreground: root.fg
                      bordered: true
                      fontSize: Style.font.caption
                      horizontalPadding: Style.space(7)
                      verticalPadding: Style.space(2)
                      onClicked: root.useDiscovered(modelData)
                    }
                  }
                }
              }

              TextField {
                width: parent.width
                text: root.urlDraft
                placeholderText: strings.t("relay.addressPlaceholder")
                foreground: root.fg
                verticalPadding: Style.space(4)
                onTextChanged: root.urlDraft = text
                onAccepted: root.submitUrl()
              }

              Button {
                text: strings.t("relay.useAddress")
                foreground: root.fg
                bordered: true
                fontSize: Style.font.caption
                horizontalPadding: Style.space(8)
                verticalPadding: Style.space(3)
                onClicked: root.submitUrl()
              }
            }
          }

          Rectangle {
            width: parent.width
            height: joinKeyInner.implicitHeight + root.pad * 2
            radius: Style.cornerRadius
            color: root.surface

            Column {
              id: joinKeyInner
              x: root.pad
              y: root.pad
              width: parent.width - root.pad * 2
              spacing: Style.space(6)

              PanelSectionHeader {
                text: strings.t("join.keyTitle")
                foreground: root.fg
                fontSize: Style.font.caption
              }
              TextField {
                width: parent.width
                text: root.joinNsec
                placeholderText: strings.t("identities.nsecPlaceholder")
                password: true
                revealed: root.revealSecret
                foreground: root.fg
                verticalPadding: Style.space(4)
                onTextChanged: root.joinNsec = text
                onAccepted: root.submitJoin()
              }
              Row {
                spacing: Style.space(6)
                Button {
                  text: root.revealSecret ? strings.t("identities.hide") : strings.t("identities.reveal")
                  foreground: root.fg
                  bordered: true
                  fontSize: Style.font.caption
                  horizontalPadding: Style.space(8)
                  verticalPadding: Style.space(3)
                  onClicked: root.revealSecret = !root.revealSecret
                }
                Button {
                  text: strings.t("join.button")
                  selected: true
                  foreground: root.fg
                  fontSize: Style.font.bodySmall
                  horizontalPadding: Style.space(10)
                  verticalPadding: Style.space(3)
                  onClicked: root.submitJoin()
                }
              }
            }
          }

          PlainText {
            width: parent.width
            text: strings.t("join.note")
            color: root.faint
            font.family: Style.font.family
            font.pixelSize: Style.font.caption
            wrapMode: Text.WordWrap
          }
        }

        // ============================================================ rename
        Column {
          width: parent.width
          visible: root.view === "rename"
          spacing: root.gap

          PlainText {
            width: parent.width
            text: strings.t("identities.renameIntro")
            color: root.muted
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
            wrapMode: Text.WordWrap
          }

          TextField {
            width: parent.width
            text: root.renameLabel
            placeholderText: strings.t("identities.labelPlaceholder")
            foreground: root.fg
            verticalPadding: Style.space(4)
            onTextChanged: root.renameLabel = text
            onAccepted: root.submitRename()
          }

          Row {
            spacing: Style.space(6)
            Button {
              text: strings.t("identities.save")
              selected: true
              foreground: root.fg
              fontSize: Style.font.bodySmall
              horizontalPadding: Style.space(10)
              verticalPadding: Style.space(3)
              onClicked: root.submitRename()
            }
            Button {
              text: strings.t("identities.cancel")
              foreground: root.muted
              bordered: true
              fontSize: Style.font.caption
              horizontalPadding: Style.space(8)
              verticalPadding: Style.space(3)
              onClicked: root.back()
            }
          }
        }
      }
    }

    // Thin scroll indicator when content overflows
    Rectangle {
      x: flick.width - width
      y: (flick.height - height) * Math.max(0, Math.min(1,
        flick.contentY / Math.max(1, flick.contentHeight - flick.height)))
      width: Style.space(3)
      height: Math.max(Style.space(16), flick.height * flick.height / Math.max(1, flick.contentHeight))
      radius: width / 2
      color: root.faint
      visible: flick.contentHeight > flick.height + 1
    }

    // Sticky footer
    PanelSeparator {
      visible: root.view === "main"
      anchors.left: parent.left
      anchors.right: parent.right
      anchors.bottom: footerItem.top
      anchors.bottomMargin: Style.space(6)
      foreground: root.fg
    }

    Item {
      id: footerItem
      visible: root.view === "main"
      anchors.left: parent.left
      anchors.right: parent.right
      anchors.bottom: parent.bottom
      height: footerRow.implicitHeight

      Row {
        id: footerRow
        width: parent.width
        spacing: Style.space(6)

        PlainText {
          width: Math.max(0, parent.width - syncNowButton.width - Style.space(6))
          text: root.lastSyncLabel()
          color: root.faint
          font.family: Style.font.family
          font.pixelSize: Style.font.caption
          elide: Text.ElideRight
          anchors.verticalCenter: parent.verticalCenter
        }

        Button {
          id: syncNowButton
          text: strings.t("sync.now")
          iconText: "󰑓"
          foreground: root.fg
          bordered: true
          fontSize: Style.font.caption
          iconSize: Style.font.caption
          horizontalPadding: Style.space(8)
          verticalPadding: Style.space(3)
          onClicked: root.request("sync.now")
        }
      }
    }
  }
}
