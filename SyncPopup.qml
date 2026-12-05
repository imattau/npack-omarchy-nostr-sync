import QtQuick
import Quickshell
import qs.Commons
import qs.Commons as Commons
import qs.Ui

// The card behind the bar icon. It is deliberately a read-out with small,
// explicit actions: no form is open until asked for, and nothing is applied
// to the desktop without a click.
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
  readonly property bool hosting: relay.hosting === true || relay.mode === "host"
  readonly property bool joining: relay.mode === "join"
  readonly property bool autoMode: relay.mode === "auto"
  readonly property bool relayOff: relay.mode === "off"
  readonly property bool discoveryVisible: joining || autoMode

  readonly property color fg: Commons.Color.popups.text
  readonly property color muted: Commons.Util.alpha(fg, 0.62)
  readonly property color faint: Commons.Util.alpha(fg, 0.38)
  readonly property color accent: Commons.Color.accent
  readonly property color urgent: Commons.Color.urgent
  readonly property color surface: Commons.Util.alpha(fg, 0.05)

  property string panelMode: ""
  property string importLabel: ""
  property string importNsec: ""
  property string joinNsec: ""
  property string urlDraft: ""
  property string selectedRelay: ""
  property bool revealSecret: false
  property string copiedKey: ""
  property string localError: ""
  property string confirmDelete: ""

  Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  function close() { root.closed() }

  function request(name, extra) {
    var payload = { cmd: String(name) }
    if (extra) for (var key in extra) payload[key] = extra[key]
    root.send(payload)
  }

  function toggleMode(mode) {
    root.localError = ""
    root.panelMode = root.panelMode === mode ? "" : mode
    if (root.panelMode === "invite" && !root.inviteInfo) root.request("invite")
  }

  function copyValue(label, value) {
    if (!value) return
    root.copy(String(value))
    root.copiedKey = label
    copiedTimer.restart()
  }

  function revealOrMask(value) {
    if (!value) return ""
    if (root.revealSecret) return String(value)
    return String(value).slice(0, 5) + "••••••••••••••••"
  }

  function submitImport() {
    if (!root.importNsec.trim()) {
      root.localError = strings.t("identities.missingKey")
      return
    }
    root.request("identity.import", {
      nsec: root.importNsec.trim(),
      label: root.importLabel.trim(),
      makeDefault: false,
    })
    root.importLabel = ""
    root.importNsec = ""
    root.panelMode = ""
  }

  function submitJoin() {
    if (!root.joinNsec.trim()) return
    var url = root.selectedRelay || root.urlDraft.trim()
    root.request("join", { nsec: root.joinNsec.trim(), url: url })
    root.joinNsec = ""
    root.panelMode = ""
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

  function lastSyncLabel() {
    var value = Number(root.sync && root.sync.lastSyncAt)
    if (!value) return strings.t("sync.never")
    var locale = Qt.locale(Commons.I18n.formatLocale)
    var when = new Date(value).toLocaleTimeString(locale, Locale.ShortFormat)
    return strings.t("sync.last").arg(when)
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
    contentWidth: popup.fittedContentWidth(Style.space(372))
    contentHeight: popup.fittedContentHeight(column.implicitHeight, Style.space(760))

    Flickable {
      id: flick
      width: parent.width
      height: parent.height
      contentWidth: width
      contentHeight: column.implicitHeight
      clip: true
      boundsBehavior: Flickable.StopAtBounds

      Column {
        id: column
        width: flick.width
        spacing: Style.space(10)

        // ---------------------------------------------------------- header
        Item {
          width: parent.width
          height: headerRow.implicitHeight

          Row {
            id: headerRow
            spacing: Style.space(8)
            PlainText {
              text: "󰓦"
              color: root.accent
              font.family: Style.font.family
              font.pixelSize: Style.font.heading
              anchors.verticalCenter: parent.verticalCenter
            }
            Column {
              spacing: Style.space(1)
              PlainText {
                text: strings.t("title")
                color: root.fg
                font.family: Style.font.family
                font.pixelSize: Style.font.subtitle
                font.bold: true
              }
              PlainText {
                text: {
                  var device = root.status && root.status.deviceName ? String(root.status.deviceName) : ""
                  var npub = root.status && root.status.space ? String(root.status.space.npub) : ""
                  return npub ? device + " · " + npub.slice(0, 10) + "…" : device
                }
                color: root.muted
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
              }
            }
          }
        }

        PlainText {
          width: parent.width
          text: !root.status || !root.status.deviceName
            ? strings.t("error.daemon")
            : root.relay.connected && root.sync.synced
              ? strings.t("header.connected")
              : root.relay.connected
                ? strings.t("header.connecting")
                : strings.t("header.offline")
          color: root.relay.connected ? root.muted : root.urgent
          font.family: Style.font.family
          font.pixelSize: Style.font.bodySmall
          wrapMode: Text.WordWrap
        }

        PlainText {
          width: parent.width
          visible: text !== ""
          text: String(root.actionError || root.localError || (root.relay && root.relay.error) || (root.sync && root.sync.lastError) || "")
          color: root.urgent
          font.family: Style.font.family
          font.pixelSize: Style.font.caption
          wrapMode: Text.WordWrap
        }

        // ----------------------------------------------------------- relay
        PlainText {
          text: strings.t("relay.title").toUpperCase()
          color: root.faint
          font.family: Style.font.family
          font.pixelSize: Style.font.caption
          font.letterSpacing: 1
        }

        Row {
          spacing: Style.space(6)
          Button {
            text: strings.t("relay.host")
            selected: root.hosting
            bordered: true
            foreground: root.fg
            fontSize: Style.font.bodySmall
            horizontalPadding: Style.space(10)
            verticalPadding: Style.space(4)
            onClicked: root.request("relay.set", { mode: "host" })
          }
          Button {
            text: strings.t("relay.auto")
            selected: root.autoMode
            bordered: true
            foreground: root.fg
            fontSize: Style.font.bodySmall
            horizontalPadding: Style.space(10)
            verticalPadding: Style.space(4)
            onClicked: root.request("relay.set", { mode: "auto" })
          }
          Button {
            text: strings.t("relay.join")
            selected: root.joining
            bordered: true
            foreground: root.fg
            fontSize: Style.font.bodySmall
            horizontalPadding: Style.space(10)
            verticalPadding: Style.space(4)
            onClicked: root.request("relay.set", { mode: "join" })
          }
          Button {
            text: strings.t("relay.off")
            selected: root.relayOff
            bordered: true
            foreground: root.fg
            fontSize: Style.font.bodySmall
            horizontalPadding: Style.space(10)
            verticalPadding: Style.space(4)
            onClicked: root.request("relay.set", { mode: "off" })
          }
        }

        Item {
          width: parent.width
          height: Math.max(autoConnectButton.implicitHeight, autoConnectText.implicitHeight)
          visible: root.discoveryVisible

          Button {
            id: autoConnectButton
            anchors.left: parent.left
            anchors.verticalCenter: parent.verticalCenter
            text: root.relay.autoConnect ? strings.t("sync.on") : strings.t("sync.off")
            selected: root.relay.autoConnect === true
            foreground: root.fg
            bordered: true
            fontSize: Style.font.caption
            horizontalPadding: Style.space(8)
            verticalPadding: Style.space(3)
            onClicked: root.request("relay.set", { autoConnect: !(root.relay.autoConnect === true) })
          }

          Column {
            id: autoConnectText
            anchors.left: autoConnectButton.right
            anchors.leftMargin: Style.space(7)
            anchors.right: parent.right
            anchors.verticalCenter: parent.verticalCenter
            spacing: 0

            PlainText {
              width: parent.width
              text: strings.t("relay.autoConnect")
              color: root.fg
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
            }
            PlainText {
              width: parent.width
              text: strings.t("relay.autoConnectHint")
              color: root.faint
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              wrapMode: Text.WordWrap
            }
          }
        }

        PlainText {
          width: parent.width
          visible: root.autoMode
          text: root.autoMode
            ? (root.hosting
                ? (root.relay.autoConnect ? strings.t("relay.autoHosting") : strings.t("relay.autoHostingOff"))
                : strings.t("relay.autoJoined"))
            : ""
          color: root.faint
          font.family: Style.font.family
          font.pixelSize: Style.font.caption
          wrapMode: Text.WordWrap
        }

        PlainText {
          width: parent.width
          visible: root.hosting
          text: root.hosting && root.relay.lanUrl ? root.relay.lanUrl : ""
          color: root.muted
          font.family: Style.font.family
          font.pixelSize: Style.font.caption
          elide: Text.ElideMiddle
        }
        PlainText {
          width: parent.width
          visible: root.hosting
          text: strings.t("relay.hosting") + " " + strings.t("relay.share")
          color: root.faint
          font.family: Style.font.family
          font.pixelSize: Style.font.caption
          wrapMode: Text.WordWrap
        }

        Item {
          width: parent.width
          visible: root.discoveryVisible
          height: visible ? relayJoinColumn.implicitHeight : 0
          Column {
            id: relayJoinColumn
            width: parent.width
            spacing: Style.space(6)

            PlainText {
              width: parent.width
              text: root.discovered.length > 0 ? strings.t("relay.found") : strings.t("relay.none")
              color: root.muted
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
            }

            Repeater {
              model: root.discovered.slice(0, 3)
              delegate: Item {
                required property var modelData
                width: relayJoinColumn.width
                height: discoveredRow.implicitHeight + Style.space(4)

                Row {
                  id: discoveredRow
                  width: parent.width
                  spacing: Style.space(6)
                  anchors.verticalCenter: parent.verticalCenter

                  Column {
                    width: Math.max(0, parent.width - joinDiscoveredButton.width - Style.space(6))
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
                    id: joinDiscoveredButton
                    text: strings.t("relay.use")
                    foreground: root.fg
                    bordered: true
                    fontSize: Style.font.caption
                    horizontalPadding: Style.space(8)
                    verticalPadding: Style.space(3)
                    onClicked: root.useDiscovered(modelData)
                  }
                }
              }
            }

            Row {
              width: parent.width
              spacing: Style.space(6)
              TextField {
                id: urlField
                width: Math.max(0, parent.width - useUrlButton.width - Style.space(6))
                text: root.urlDraft
                placeholderText: strings.t("relay.addressPlaceholder")
                foreground: root.fg
                verticalPadding: Style.space(4)
                onTextChanged: root.urlDraft = text
                onAccepted: root.submitUrl()
              }
              Button {
                id: useUrlButton
                text: strings.t("relay.useAddress")
                foreground: root.fg
                bordered: true
                fontSize: Style.font.caption
                horizontalPadding: Style.space(8)
                verticalPadding: Style.space(4)
                onClicked: root.submitUrl()
              }
            }

            Button {
              text: root.panelMode === "join" ? strings.t("identities.cancel") : strings.t("join.title")
              foreground: root.fg
              bordered: true
              fontSize: Style.font.caption
              horizontalPadding: Style.space(8)
              verticalPadding: Style.space(3)
              onClicked: root.toggleMode("join")
            }

            Column {
              width: parent.width
              visible: root.panelMode === "join"
              spacing: Style.space(6)
              PlainText {
                width: parent.width
                text: strings.t("join.hint")
                color: root.faint
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
                wrapMode: Text.WordWrap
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
                  fontSize: Style.font.caption
                  horizontalPadding: Style.space(10)
                  verticalPadding: Style.space(3)
                  onClicked: root.submitJoin()
                }
              }
            }
          }
        }

        // ------------------------------------------------------- identities
        Item {
          width: parent.width
          height: Math.max(identitiesTitle.implicitHeight, identityHeaderButtons.implicitHeight)

          PlainText {
            id: identitiesTitle
            text: strings.t("identities.title").toUpperCase()
            color: root.faint
            font.family: Style.font.family
            font.pixelSize: Style.font.caption
            font.letterSpacing: 1
            anchors.left: parent.left
            anchors.verticalCenter: parent.verticalCenter
          }

          Row {
            id: identityHeaderButtons
            anchors.right: parent.right
            anchors.verticalCenter: parent.verticalCenter
            spacing: Style.space(5)
            Button {
              text: strings.t("identities.new")
              foreground: root.fg
              bordered: true
              fontSize: Style.font.caption
              horizontalPadding: Style.space(7)
              verticalPadding: Style.space(2)
              onClicked: root.request("identity.generate", { label: "" })
            }
            Button {
              text: strings.t("identities.import")
              selected: root.panelMode === "import"
              foreground: root.fg
              bordered: true
              fontSize: Style.font.caption
              horizontalPadding: Style.space(7)
              verticalPadding: Style.space(2)
              onClicked: root.toggleMode("import")
            }
          }
        }

        Column {
          width: parent.width
          spacing: Style.space(2)

          Repeater {
            model: root.identities
            delegate: Rectangle {
              id: identityRow
              required property var modelData
              width: column.width
              height: identityLayout.implicitHeight + Style.space(8)
              color: hover.hovered ? root.surface : "transparent"
              radius: Style.cornerRadius

              HoverHandler { id: hover }

              Item {
                id: identityLayout
                width: parent.width
                height: implicitHeight
                implicitHeight: Math.max(identityText.implicitHeight, identityActions.implicitHeight)
                anchors.verticalCenter: parent.verticalCenter

                Column {
                  id: identityText
                  anchors.left: parent.left
                  anchors.right: identityActions.left
                  anchors.verticalCenter: parent.verticalCenter
                  spacing: 1

                  PlainText {
                    width: parent.width - Style.space(2)
                    text: modelData.label
                    color: modelData.isDefault ? root.accent : root.fg
                    font.family: Style.font.family
                    font.pixelSize: Style.font.bodySmall
                    elide: Text.ElideRight
                  }
                  PlainText {
                    width: parent.width
                    text: (modelData.isDefault ? strings.t("identities.default") + " · " : "")
                      + String(modelData.npub).slice(0, 18) + "…"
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

                  Button {
                    text: modelData.isDefault ? "󰄬" : "󰓎"
                    tooltipText: strings.t("identities.makeDefault")
                    foreground: modelData.isDefault ? root.accent : root.muted
                    fontSize: Style.font.bodySmall
                    horizontalPadding: Style.space(5)
                    verticalPadding: Style.space(3)
                    onClicked: root.request("identity.default", { pubkey: modelData.pubkey })
                  }
                  Button {
                    visible: !modelData.isDefault
                    text: root.confirmDelete === modelData.pubkey ? strings.t("identities.confirm") : "󰆴"
                    tooltipText: strings.t("identities.delete")
                    foreground: root.confirmDelete === modelData.pubkey ? root.urgent : root.muted
                    fontSize: root.confirmDelete === modelData.pubkey ? Style.font.caption : Style.font.bodySmall
                    horizontalPadding: Style.space(5)
                    verticalPadding: Style.space(3)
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

        Column {
          width: parent.width
          visible: root.panelMode === "import"
          spacing: Style.space(6)

          PlainText {
            text: strings.t("identities.importTitle")
            color: root.muted
            font.family: Style.font.family
            font.pixelSize: Style.font.caption
          }
          TextField {
            width: parent.width
            text: root.importLabel
            placeholderText: strings.t("identities.labelPlaceholder")
            foreground: root.fg
            verticalPadding: Style.space(4)
            onTextChanged: root.importLabel = text
          }
          TextField {
            width: parent.width
            text: root.importNsec
            placeholderText: strings.t("identities.nsecPlaceholder")
            password: true
            revealed: root.revealSecret
            foreground: root.fg
            verticalPadding: Style.space(4)
            onTextChanged: root.importNsec = text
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
              text: strings.t("identities.add")
              selected: true
              foreground: root.fg
              fontSize: Style.font.caption
              horizontalPadding: Style.space(10)
              verticalPadding: Style.space(3)
              onClicked: root.submitImport()
            }
            Button {
              text: strings.t("identities.cancel")
              foreground: root.muted
              fontSize: Style.font.caption
              horizontalPadding: Style.space(8)
              verticalPadding: Style.space(3)
              onClicked: root.panelMode = ""
            }
          }
        }

        // ---------------------------------------------------------- invite
        Column {
          width: parent.width
          spacing: Style.space(5)
          Button {
            text: strings.t("invite.title")
            selected: root.panelMode === "invite"
            foreground: root.fg
            bordered: true
            fontSize: Style.font.caption
            horizontalPadding: Style.space(8)
            verticalPadding: Style.space(3)
            onClicked: root.toggleMode("invite")
          }

          Column {
            width: parent.width
            visible: root.panelMode === "invite"
            spacing: Style.space(5)

            PlainText {
              width: parent.width
              text: strings.t("invite.hint")
              color: root.faint
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              wrapMode: Text.WordWrap
            }
            PlainText {
              width: parent.width
              text: strings.t("invite.relay") + ": " + (root.inviteInfo && root.inviteInfo.relayUrl ? root.inviteInfo.relayUrl : (root.relay.lanUrl || "—"))
              color: root.fg
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              elide: Text.ElideMiddle
            }
            Row {
              spacing: Style.space(6)
              Button {
                text: root.copiedKey === "relay" ? strings.t("invite.copied") : strings.t("invite.copy") + " " + strings.t("invite.relay").toLowerCase()
                foreground: root.fg
                bordered: true
                fontSize: Style.font.caption
                horizontalPadding: Style.space(8)
                verticalPadding: Style.space(3)
                onClicked: root.copyValue("relay", root.inviteInfo && root.inviteInfo.relayUrl ? root.inviteInfo.relayUrl : root.relay.lanUrl)
              }
            }
            PlainText {
              width: parent.width
              text: strings.t("invite.key") + ": " + (root.inviteInfo && root.inviteInfo.nsec ? root.revealOrMask(root.inviteInfo.nsec) : "—")
              color: root.fg
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              elide: Text.ElideMiddle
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
                text: root.copiedKey === "key" ? strings.t("invite.copied") : strings.t("invite.copy") + " " + strings.t("invite.key").toLowerCase()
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

        // ------------------------------------------------------------ sync
        PlainText {
          text: strings.t("sync.title").toUpperCase()
          color: root.faint
          font.family: Style.font.family
          font.pixelSize: Style.font.caption
          font.letterSpacing: 1
        }

        Row {
          width: parent.width
          spacing: Style.space(10)

          Column {
            width: Math.floor((parent.width - Style.space(20)) / 3)
            spacing: Style.space(3)
            PlainText {
              width: parent.width
              text: strings.t("sync.look")
              color: root.muted
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              elide: Text.ElideRight
            }
            Button {
              text: root.sync.look ? strings.t("sync.on") : strings.t("sync.off")
              selected: !!root.sync.look
              foreground: root.fg
              bordered: true
              fontSize: Style.font.caption
              horizontalPadding: Style.space(8)
              verticalPadding: Style.space(3)
              onClicked: root.request("sync.set", { key: "look", value: !root.sync.look })
            }
          }
          Column {
            width: Math.floor((parent.width - Style.space(20)) / 3)
            spacing: Style.space(3)
            PlainText {
              width: parent.width
              text: strings.t("sync.agents")
              color: root.muted
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              elide: Text.ElideRight
            }
            Button {
              text: root.sync.agents ? strings.t("sync.on") : strings.t("sync.off")
              selected: !!root.sync.agents
              foreground: root.fg
              bordered: true
              fontSize: Style.font.caption
              horizontalPadding: Style.space(8)
              verticalPadding: Style.space(3)
              onClicked: root.request("sync.set", { key: "agents", value: !root.sync.agents })
            }
          }
          Column {
            width: Math.floor((parent.width - Style.space(20)) / 3)
            spacing: Style.space(3)
            PlainText {
              width: parent.width
              text: strings.t("sync.store")
              color: root.muted
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              elide: Text.ElideRight
            }
            Button {
              text: root.sync.store ? strings.t("sync.on") : strings.t("sync.off")
              selected: !!root.sync.store
              foreground: root.fg
              bordered: true
              fontSize: Style.font.caption
              horizontalPadding: Style.space(8)
              verticalPadding: Style.space(3)
              onClicked: root.request("sync.set", { key: "store", value: !root.sync.store })
            }
          }
        }

        PlainText {
          width: parent.width
          text: strings.t("sync.storeKeys").arg(Commons.I18n.formatNumber(root.sync.storeKeys || 0))
            + " · " + strings.t("sync.storeHint")
          color: root.faint
          font.family: Style.font.family
          font.pixelSize: Style.font.caption
          elide: Text.ElideRight
        }

        Row {
          width: parent.width
          spacing: Style.space(6)

          Button {
            text: strings.t("sync.pushLook")
            foreground: root.fg
            bordered: true
            fontSize: Style.font.caption
            horizontalPadding: Style.space(8)
            verticalPadding: Style.space(3)
            onClicked: root.request("look.push")
          }
          Button {
            text: strings.t("sync.applyLook")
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
          text: strings.t("sync.barLayout")
          foreground: root.fg
          bordered: true
          fontSize: Style.font.caption
          horizontalPadding: Style.space(8)
          verticalPadding: Style.space(3)
          onClicked: root.request("bar.apply")
        }

        Item {
          width: parent.width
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
  }
}
