import QtQuick
import Quickshell
import qs.Commons
import qs.Commons as Commons
import qs.Ui

// The card behind the bar icon.
//
// Each job gets its own view — status/relay, sharing, identities, add an
// identity, invite, join, rename — so controls that look alike do not end up
// meaning different things in one long scroll. The main view is a read-out
// with primary actions; anything that needs typing happens in a subview with
// a back button.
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
  readonly property color faint: Commons.Util.alpha(fg, 0.52)
  readonly property color accent: Commons.Color.accent
  readonly property color urgent: Commons.Color.urgent
  readonly property color surface: Commons.Util.alpha(fg, 0.045)
  readonly property color surfaceStrong: Commons.Util.alpha(fg, 0.08)
  readonly property int pad: Style.space(12)
  readonly property int gap: Style.space(10)

  property string view: "main"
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
  }

  function submitRename() {
    if (!root.renameTarget) return
    root.request("identity.rename", { pubkey: root.renameTarget, label: root.renameLabel.trim() })
    root.renameTarget = ""
    root.renameLabel = ""
    root.view = "main"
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

  PopupCard {
    id: popup
    anchorItem: root.anchorItem
    bar: root.bar
    owner: root
    open: root.open
    contentWidth: popup.fittedContentWidth(Style.space(420))
    contentHeight: popup.fittedContentHeight(
      body.implicitHeight + (root.view === "main" ? footerRow.implicitHeight + root.gap : 0),
      Style.space(760))

    Flickable {
      id: flick
      width: parent.width
      height: Math.max(0, parent.height - (root.view === "main" ? footerRow.implicitHeight + root.gap : 0))
      contentWidth: width
      contentHeight: body.implicitHeight
      clip: true
      boundsBehavior: Flickable.StopAtBounds

      Column {
        id: body
        width: flick.width
        spacing: root.gap

        // ------------------------------------------------------------ header
        Item {
          width: parent.width
          height: headerRow.implicitHeight

          Row {
            id: headerRow
            visible: root.view === "main"
            width: parent.width
            spacing: Style.space(8)

            PlainText {
              text: "󰓦"
              color: root.accent
              font.family: Style.font.family
              font.pixelSize: Style.font.heading
              anchors.verticalCenter: parent.verticalCenter
            }

            Column {
              width: parent.width - Style.space(30)
              spacing: Style.space(1)

              PlainText {
                text: strings.t("title")
                color: root.fg
                font.family: Style.font.family
                font.pixelSize: Style.font.title
                font.bold: true
              }
              PlainText {
                width: parent.width
                text: {
                  var device = root.status && root.status.deviceName ? String(root.status.deviceName) : ""
                  var npub = root.space && root.space.npub ? String(root.space.npub) : ""
                  return npub ? device + " · " + npub.slice(0, 14) + "…" : device
                }
                color: root.faint
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
                elide: Text.ElideRight
              }
            }
          }

          Row {
            visible: root.view !== "main"
            width: parent.width
            spacing: Style.space(6)

            Button {
              text: Commons.I18n.rightToLeft ? "→" : "←"
              tooltipText: strings.t("back")
              foreground: root.fg
              fontSize: Style.font.icon
              horizontalPadding: Style.space(6)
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

        // ------------------------------------------------------------- status
        Item {
          width: parent.width
          height: statusRow.implicitHeight
          visible: root.view === "main"

          Row {
            id: statusRow
            spacing: Style.space(6)
            anchors.left: parent.left
            anchors.verticalCenter: parent.verticalCenter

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
              font.pixelSize: Style.font.bodySmall
              font.bold: true
            }
            PlainText {
              visible: root.identities.length > 0
              text: strings.tn("status.identityCount", root.identities.length)
                .arg(Commons.I18n.formatNumber(root.identities.length))
              color: root.faint
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              anchors.verticalCenter: parent.verticalCenter
            }
          }
        }

        // ---------------------------------------------------------- error box
        Rectangle {
          width: parent.width
          height: errorText.implicitHeight + root.pad
          visible: root.errorText !== ""
          radius: Style.cornerRadius
          color: Commons.Util.alpha(root.urgent, 0.12)
          border.width: 1
          border.color: Commons.Util.alpha(root.urgent, 0.35)

          PlainText {
            id: errorText
            x: root.pad
            y: root.pad / 2
            width: parent.width - root.pad * 2
            text: root.errorText
            color: root.urgent
            font.family: Style.font.family
            font.pixelSize: Style.font.caption
            wrapMode: Text.WordWrap
          }
        }

        // ================================================================ main
        Column {
          width: parent.width
          visible: root.view === "main"
          spacing: root.gap

          // --------------------------------------------------------- relay
          Rectangle {
            width: parent.width
            height: relayInner.implicitHeight + root.pad * 2
            radius: Style.cornerRadius
            color: root.surface

            Column {
              id: relayInner
              x: root.pad
              y: root.pad
              width: parent.width - root.pad * 2
              spacing: Style.space(8)

              PanelSectionHeader {
                text: strings.t("relay.title")
                foreground: root.fg
                fontSize: Style.font.caption
              }

              Row {
                spacing: Style.space(4)

                Repeater {
                  model: [
                    { label: strings.t("relay.host"), mode: "host", tip: strings.t("relay.hostTip") },
                    { label: strings.t("relay.auto"), mode: "auto", tip: strings.t("relay.autoTip") },
                    { label: strings.t("relay.join"), mode: "join", tip: strings.t("relay.joinTip") },
                    { label: strings.t("relay.off"), mode: "off", tip: strings.t("relay.offTip") }
                  ]
                  delegate: Button {
                    required property var modelData
                    text: modelData.label
                    tooltipText: modelData.tip
                    selected: root.relay.mode === modelData.mode
                    foreground: root.fg
                    fontSize: Style.font.bodySmall
                    horizontalPadding: Style.space(9)
                    verticalPadding: Style.space(4)
                    onClicked: root.request("relay.set", { mode: modelData.mode })
                  }
                }
              }

              PlainText {
                width: parent.width
                text: root.roleDescription
                color: root.muted
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
                wrapMode: Text.WordWrap
              }

              PlainText {
                width: parent.width
                visible: text !== ""
                text: root.relayAddress
                color: root.faint
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
                elide: Text.ElideMiddle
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
                  verticalPadding: Style.space(3)
                  onClicked: root.openView("join")
                }

                Item { width: Math.max(0, parent.width - pairingButton.width - Style.space(6)); height: 1 }

                Button {
                  id: pairingButton
                  text: root.relayOff
                    ? strings.t("relay.enable")
                    : root.connected
                      ? strings.t("relay.invite")
                      : strings.t("relay.joinGroup")
                  selected: true
                  foreground: root.fg
                  fontSize: Style.font.bodySmall
                  horizontalPadding: Style.space(10)
                  verticalPadding: Style.space(4)
                  onClicked: {
                    if (root.relayOff) root.request("relay.set", { mode: "auto" })
                    else if (root.connected) root.openView("invite")
                    else root.openView("join")
                  }
                }
              }
            }
          }

          // ---------------------------------------------------- connections
          Rectangle {
            width: parent.width
            height: connectionsInner.implicitHeight + root.pad * 2
            radius: Style.cornerRadius
            color: root.surface

            Column {
              id: connectionsInner
              x: root.pad
              y: root.pad
              width: parent.width - root.pad * 2
              spacing: Style.space(6)

              Item {
                width: parent.width
                height: Math.max(connectionsTitle.implicitHeight, relayClientsText.implicitHeight)

                PanelSectionHeader {
                  id: connectionsTitle
                  text: strings.t("connections.title")
                  foreground: root.fg
                  fontSize: Style.font.caption
                  anchors.left: parent.left
                  anchors.verticalCenter: parent.verticalCenter
                }

                PlainText {
                  id: relayClientsText
                  visible: root.hosting
                  text: strings.tn("connections.relayClients", root.relayClients)
                    .arg(Commons.I18n.formatNumber(root.relayClients))
                  color: root.faint
                  font.family: Style.font.family
                  font.pixelSize: Style.font.caption
                  anchors.right: parent.right
                  anchors.verticalCenter: parent.verticalCenter
                }
              }

              Row {
                spacing: Style.space(6)

                Rectangle {
                  width: Style.space(6)
                  height: width
                  radius: width / 2
                  color: root.peersOnline > 0 ? root.accent : root.faint
                  anchors.verticalCenter: parent.verticalCenter
                }
                PlainText {
                  text: root.peersOnline > 0
                    ? strings.tn("connections.online", root.peersOnline)
                        .arg(Commons.I18n.formatNumber(root.peersOnline))
                    : strings.t("connections.none")
                  color: root.peersOnline > 0 ? root.fg : root.muted
                  font.family: Style.font.family
                  font.pixelSize: Style.font.bodySmall
                  anchors.verticalCenter: parent.verticalCenter
                }
              }

              Repeater {
                model: root.peerList.slice(0, 4)
                delegate: Item {
                  required property var modelData
                  width: connectionsInner.width
                  height: peerRow.implicitHeight + Style.space(4)

                  Row {
                    id: peerRow
                    width: parent.width
                    spacing: Style.space(6)
                    anchors.verticalCenter: parent.verticalCenter

                    Rectangle {
                      width: Style.space(6)
                      height: width
                      radius: width / 2
                      color: modelData.online ? root.accent : root.faint
                      anchors.verticalCenter: parent.verticalCenter
                    }

                    Column {
                      width: Math.max(0, parent.width - seenText.width - Style.space(18))
                      spacing: 0

                      PlainText {
                        width: parent.width
                        text: modelData.device || strings.t("connections.desktop")
                        color: root.fg
                        font.family: Style.font.family
                        font.pixelSize: Style.font.bodySmall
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

                    PlainText {
                      id: seenText
                      text: modelData.online ? strings.t("connections.now") : root.relativeTime(modelData.lastSeen)
                      color: root.faint
                      font.family: Style.font.family
                      font.pixelSize: Style.font.caption
                      anchors.verticalCenter: parent.verticalCenter
                    }
                  }
                }
              }

              PlainText {
                width: parent.width
                visible: root.peerList.length === 0
                text: strings.t("connections.hint")
                color: root.faint
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
                wrapMode: Text.WordWrap
              }
            }
          }

          // -------------------------------------------------------- sharing
          Rectangle {
            width: parent.width
            height: sharingInner.implicitHeight + root.pad * 2
            radius: Style.cornerRadius
            color: root.surface

            Column {
              id: sharingInner
              x: root.pad
              y: root.pad
              width: parent.width - root.pad * 2
              spacing: Style.space(6)

              PanelSectionHeader {
                text: strings.t("sharing.title")
                foreground: root.fg
                fontSize: Style.font.caption
              }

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
                  tooltipText: strings.t("sharing.shareLookTip")
                  foreground: root.fg
                  bordered: true
                  fontSize: Style.font.caption
                  horizontalPadding: Style.space(8)
                  verticalPadding: Style.space(3)
                  onClicked: root.request("look.push")
                }
                Button {
                  text: strings.t("sharing.applyLook")
                  tooltipText: strings.t("sharing.applyLookTip")
                  foreground: root.fg
                  bordered: true
                  fontSize: Style.font.caption
                  horizontalPadding: Style.space(8)
                  verticalPadding: Style.space(3)
                  onClicked: root.request("look.apply")
                }
              }

              Button {
                width: parent.width
                visible: root.sync.hasPendingBarLayout === true
                text: strings.t("sharing.applyBarLayout")
                foreground: root.fg
                bordered: true
                fontSize: Style.font.caption
                horizontalPadding: Style.space(8)
                verticalPadding: Style.space(3)
                onClicked: root.request("bar.apply")
              }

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

              PlainText {
                width: parent.width
                text: strings.t("sharing.storeKeys").arg(Commons.I18n.formatNumber(root.sync.storeKeys || 0))
                color: root.faint
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
              }
            }
          }

          // ----------------------------------------------------- identities
          Rectangle {
            width: parent.width
            height: identitiesInner.implicitHeight + root.pad * 2
            radius: Style.cornerRadius
            color: root.surface

            Column {
              id: identitiesInner
              x: root.pad
              y: root.pad
              width: parent.width - root.pad * 2
              spacing: Style.space(4)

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
                  foreground: root.fg
                  bordered: true
                  fontSize: Style.font.caption
                  horizontalPadding: Style.space(7)
                  verticalPadding: Style.space(2)
                  anchors.right: parent.right
                  anchors.verticalCenter: parent.verticalCenter
                  onClicked: root.openView("add")
                }
              }

              Repeater {
                model: root.identities
                delegate: Rectangle {
                  required property var modelData
                  width: identitiesInner.width
                  height: identityRow.implicitHeight + Style.space(6)
                  radius: Style.cornerRadius
                  color: identityHover.hovered ? root.surfaceStrong : "transparent"

                  HoverHandler { id: identityHover }

                  Item {
                    id: identityRow
                    width: parent.width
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
                        color: modelData.isDefault ? root.accent : root.fg
                        font.family: Style.font.family
                        font.pixelSize: Style.font.bodySmall
                        font.bold: modelData.isDefault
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
                      spacing: Style.space(3)

                      PlainText {
                        visible: modelData.isDefault === true
                        text: strings.t("identities.syncBadge")
                        color: root.accent
                        font.family: Style.font.family
                        font.pixelSize: Style.font.caption
                        font.bold: true
                        anchors.verticalCenter: parent.verticalCenter
                      }

                      Button {
                        visible: modelData.isDefault !== true
                        text: strings.t("identities.use")
                        tooltipText: strings.t("identities.useTip")
                        foreground: root.fg
                        bordered: true
                        fontSize: Style.font.caption
                        horizontalPadding: Style.space(6)
                        verticalPadding: Style.space(2)
                        onClicked: root.request("identity.default", { pubkey: modelData.pubkey })
                      }

                      Button {
                        text: "󰏫"
                        tooltipText: strings.t("identities.rename")
                        foreground: root.muted
                        fontSize: Style.font.bodySmall
                        horizontalPadding: Style.space(4)
                        verticalPadding: Style.space(2)
                        onClicked: root.openRename(modelData)
                      }

                      Button {
                        visible: modelData.isDefault !== true
                        text: root.confirmDelete === modelData.pubkey
                          ? strings.t("identities.confirm")
                          : strings.t("identities.remove")
                        tooltipText: strings.t("identities.delete")
                        foreground: root.confirmDelete === modelData.pubkey ? root.urgent : root.muted
                        bordered: true
                        fontSize: Style.font.caption
                        horizontalPadding: Style.space(6)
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

        }

        // ============================================================== add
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

          Rectangle {
            width: parent.width
            height: inviteInner.implicitHeight + root.pad * 2
            radius: Style.cornerRadius
            color: root.surface

            Column {
              id: inviteInner
              x: root.pad
              y: root.pad
              width: parent.width - root.pad * 2
              spacing: Style.space(8)

              PlainText {
                width: parent.width
                text: strings.t("invite.relay")
                color: root.faint
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
              }
              PlainText {
                width: parent.width
                text: root.inviteInfo && root.inviteInfo.relayUrl ? root.inviteInfo.relayUrl : (root.relay.lanUrl || "—")
                color: root.fg
                font.family: Style.font.family
                font.pixelSize: Style.font.bodySmall
                elide: Text.ElideMiddle
              }
              Button {
                text: root.copiedKey === "relay" ? strings.t("invite.copied") : strings.t("invite.copyRelay")
                foreground: root.fg
                bordered: true
                fontSize: Style.font.caption
                horizontalPadding: Style.space(8)
                verticalPadding: Style.space(3)
                onClicked: root.copyValue("relay", root.inviteInfo && root.inviteInfo.relayUrl ? root.inviteInfo.relayUrl : root.relay.lanUrl)
              }

              Rectangle {
                width: parent.width
                height: 1
                color: Commons.Util.alpha(root.fg, 0.08)
              }

              PlainText {
                width: parent.width
                text: strings.t("invite.key")
                color: root.faint
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
              }
              PlainText {
                width: parent.width
                text: root.masked(root.inviteInfo && root.inviteInfo.nsec ? root.inviteInfo.nsec : "")
                color: root.fg
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
                wrapMode: Text.WrapAnywhere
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
                  text: root.copiedKey === "key" ? strings.t("invite.copied") : strings.t("invite.copyKey")
                  foreground: root.fg
                  bordered: true
                  fontSize: Style.font.caption
                  horizontalPadding: Style.space(8)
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
                height: joinRelayTitle.implicitHeight

                PanelSectionHeader {
                  id: joinRelayTitle
                  text: strings.t("join.relayTitle")
                  foreground: root.fg
                  fontSize: Style.font.caption
                }
                Button {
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

    // A thin scroll read-out: the card is capped in height, and the main view
    // can grow with the identity list.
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

    // The footer stays put while the body scrolls, so "Sync now" is always
    // reachable even with a long identity list.
    Rectangle {
      visible: root.view === "main"
      anchors.left: parent.left
      anchors.right: parent.right
      anchors.bottom: footerItem.top
      anchors.bottomMargin: Style.space(6)
      height: 1
      color: Commons.Util.alpha(root.fg, 0.08)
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
          foreground: root.fg
          bordered: true
          fontSize: Style.font.caption
          horizontalPadding: Style.space(8)
          verticalPadding: Style.space(3)
          onClicked: root.request("sync.now")
        }
      }
    }
  }
}
