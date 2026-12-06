import QtQuick
import qs.Commons
import QtQuick.Controls as Controls
import qs.Ui

// Machine parity (what other desktops have that this one lacks) and config
// conflicts. Instantiated by SyncPopup.qml, which passes itself as `root`.
Rectangle {
  id: tab
  property var root: null
  property bool showAdvanced: false

  readonly property var parity: root && root.status && root.status.parity ? root.status.parity : []
  readonly property var conflicts: root && root.status && root.status.conflicts ? root.status.conflicts : []
  readonly property var storeConflicts: root && root.status && root.status.storeConflicts ? root.status.storeConflicts : []
  readonly property var clip: root && root.status && root.status.clipboard ? root.status.clipboard : ({ send: false, receive: false })
  readonly property var pairing: root && root.status && root.status.pairing ? root.status.pairing : null
  readonly property string conflictAi: root && root.status && root.status.conflictAi ? root.status.conflictAi : "off"

  width: parent ? parent.width : 0
  height: col.implicitHeight + Style.space(28)
  radius: Style.space(12)
  color: root.bgCard
  border.width: 1
  border.color: root.borderSubtle

  function missingText(item) {
    var parts = []
    if (item.packages > 0) parts.push(item.packages + (item.packages === 1 ? " package" : " packages"))
    if (item.webapps > 0) parts.push(item.webapps + (item.webapps === 1 ? " web app" : " web apps"))
    if (item.themes > 0) parts.push(item.themes + (item.themes === 1 ? " theme" : " themes"))
    return parts.length ? "Missing here: " + parts.join(", ") : "Up to date with this desktop"
  }

  Column {
    id: col
    anchors.fill: parent
    anchors.margins: Style.space(14)
    spacing: Style.space(12)

    PlainText {
      text: "Machine parity"
      color: root.fg
      font.family: Style.font.family
      font.pixelSize: Style.font.subtitle
      font.bold: true
    }

    PlainText {
      width: parent.width
      wrapMode: Text.WordWrap
      text: "What other desktops have installed that this one does not. Hardware-specific packages are left out. Nothing installs until you confirm in the terminal."
      color: root.muted
      font.family: Style.font.family
      font.pixelSize: Style.font.caption
    }

    Button {
      text: "Refresh my inventory"
      bordered: true
      foreground: root.cyan
      onClicked: root.request("inventory.push")
    }

    PlainText {
      visible: tab.parity.length === 0
      text: "No other desktop has shared its inventory yet."
      color: root.faint
      font.family: Style.font.family
      font.pixelSize: Style.font.caption
    }

    Repeater {
      model: tab.parity
      delegate: Rectangle {
        width: col.width
        height: Style.space(52)
        radius: Style.space(8)
        color: root.bgBase
        border.width: 1
        border.color: root.borderSubtle

        Row {
          anchors.fill: parent
          anchors.margins: Style.space(8)
          spacing: Style.space(8)
          Column {
            width: parent.width - installButton.width - Style.space(8)
            anchors.verticalCenter: parent.verticalCenter
            spacing: Style.space(2)
            PlainText {
              width: parent.width
              elide: Text.ElideRight
              text: modelData.device
              color: root.fg
              font.family: Style.font.family
              font.pixelSize: Style.font.body
              font.bold: true
            }
            PlainText {
              width: parent.width
              elide: Text.ElideRight
              text: tab.missingText(modelData)
              color: root.muted
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
            }
          }
          Button {
            id: installButton
            visible: modelData.packages + modelData.webapps + modelData.themes > 0
            text: "Review & install"
            bordered: true
            foreground: root.emerald
            anchors.verticalCenter: parent.verticalCenter
            onClicked: root.request("inventory.install", { device: modelData.device, confirm: true })
          }
        }
      }
    }

    PlainText {
      visible: tab.conflicts.length > 0
      text: "Config conflicts"
      color: root.fg
      font.family: Style.font.family
      font.pixelSize: Style.font.subtitle
      font.bold: true
    }

    PlainText {
      visible: tab.conflicts.length > 0
      width: parent.width
      wrapMode: Text.WordWrap
      text: tab.conflictAi === "off"
        ? "Both desktops edited the same lines. Your file is kept until you choose. AI help is off (turn it on with: omarchy-nostr-sync dotfiles ai ask)."
        : "AI help is " + tab.conflictAi + ". It sends the file to your default agent's provider."
      color: root.muted
      font.family: Style.font.family
      font.pixelSize: Style.font.caption
    }

    Repeater {
      model: tab.conflicts
      delegate: Rectangle {
        width: col.width
        height: Style.space(52)
        radius: Style.space(8)
        color: root.bgBase
        border.width: 1
        border.color: root.amber

        Row {
          anchors.fill: parent
          anchors.margins: Style.space(8)
          spacing: Style.space(6)
          PlainText {
            width: parent.width - mineButton.width - theirsButton.width - aiButton.width - Style.space(24)
            anchors.verticalCenter: parent.verticalCenter
            elide: Text.ElideRight
            text: modelData.id + (modelData.from ? " · from " + modelData.from : "")
            color: root.fg
            font.family: Style.font.family
            font.pixelSize: Style.font.body
          }
          Button { id: mineButton; text: "Keep mine"; bordered: true; anchors.verticalCenter: parent.verticalCenter
            onClicked: root.request("dotfiles.resolve", { target: modelData.id, choice: "mine" }) }
          Button { id: theirsButton; text: "Take theirs"; bordered: true; anchors.verticalCenter: parent.verticalCenter
            onClicked: root.request("dotfiles.resolve", { target: modelData.id, choice: "theirs" }) }
          Button { id: aiButton; text: modelData.hasProposal ? "Apply AI merge" : "Ask AI"; bordered: true; foreground: root.violet; anchors.verticalCenter: parent.verticalCenter
            onClicked: root.request(modelData.hasProposal ? "dotfiles.accept" : "dotfiles.resolve", { target: modelData.id, choice: "ai" }) }
        }
      }
    }

    PlainText {
      visible: tab.storeConflicts.length > 0
      text: "Shared store conflicts"
      color: root.fg
      font.family: Style.font.family
      font.pixelSize: Style.font.subtitle
      font.bold: true
    }

    Repeater {
      model: tab.storeConflicts
      delegate: Rectangle {
        width: col.width
        height: Style.space(52)
        radius: Style.space(8)
        color: root.bgBase
        border.width: 1
        border.color: root.amber

        Row {
          anchors.fill: parent
          anchors.margins: Style.space(8)
          spacing: Style.space(6)
          PlainText {
            width: parent.width - keepLocal.width - keepRemote.width - Style.space(18)
            anchors.verticalCenter: parent.verticalCenter
            elide: Text.ElideRight
            text: modelData
            color: root.fg
            font.family: Style.font.family
            font.pixelSize: Style.font.body
          }
          Button { id: keepLocal; text: "Keep mine"; bordered: true; anchors.verticalCenter: parent.verticalCenter
            onClicked: root.request("store.resolve", { target: modelData, choice: "local" }) }
          Button { id: keepRemote; text: "Keep theirs"; bordered: true; anchors.verticalCenter: parent.verticalCenter
            onClicked: root.request("store.resolve", { target: modelData, choice: "remote" }) }
        }
      }
    }

    Button {
      text: tab.showAdvanced ? "Hide advanced" : "Advanced: pairing & access"
      bordered: true
      foreground: root.muted
      onClicked: tab.showAdvanced = !tab.showAdvanced
    }

    Column {
      width: parent.width
      spacing: Style.space(12)
      visible: tab.showAdvanced

      PlainText {
        text: "Pairing"
        color: root.fg
        font.family: Style.font.family
        font.pixelSize: Style.font.subtitle
        font.bold: true
      }

      PlainText {
        width: parent.width
        wrapMode: Text.WordWrap
        text: "Desktops on the same npub pair themselves; nothing to do. Add by npub only to bring in a desktop that does not have the group key yet (run `omarchy-nostr-sync pair` there). This desktop's npub:"
        color: root.muted
        font.family: Style.font.family
        font.pixelSize: Style.font.caption
      }

      PlainText {
        width: parent.width
        wrapMode: Text.WrapAnywhere
        text: tab.pairing ? tab.pairing.npub : ""
        color: root.cyan
        font.family: Style.font.family
        font.pixelSize: Style.font.caption
      }

      TextField {
        id: npubField
        width: parent.width
        placeholderText: "npub of the desktop to add"
      }

      Button {
        text: "Add desktop"
        bordered: true
        foreground: root.emerald
        enabled: npubField.text.indexOf("npub1") === 0
        onClicked: { root.request("pair.add", { npub: npubField.text.trim() }); npubField.text = "" }
      }

      Repeater {
        model: tab.pairing ? tab.pairing.devices : []
        delegate: Rectangle {
          width: col.width
          height: Style.space(48)
          radius: Style.space(8)
          color: root.bgBase
          border.width: 1
          border.color: root.borderSubtle
          Row {
            anchors.fill: parent
            anchors.margins: Style.space(8)
            spacing: Style.space(8)
            PlainText {
              width: parent.width - revokeButton.width - Style.space(8)
              anchors.verticalCenter: parent.verticalCenter
              elide: Text.ElideMiddle
              text: modelData.name + " · " + modelData.npub
              color: root.fg
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
            }
            Button { id: revokeButton; text: "Revoke"; bordered: true; foreground: root.amber; anchors.verticalCenter: parent.verticalCenter
              onClicked: root.request("pair.revoke", { npub: modelData.npub }) }
          }
        }
      }

      PlainText {
        width: parent.width
        wrapMode: Text.WordWrap
        text: "Revoke stops a desktop using the relay, but it keeps the key it already has. After revoking, rotate the key: a new group key goes only to desktops still paired. " + (tab.pairing && tab.pairing.enforce ? "Relay access is restricted to paired desktops." : "Relay access is not yet restricted to paired desktops (rotating turns that on).")
        color: root.muted
        font.family: Style.font.family
        font.pixelSize: Style.font.caption
      }

      Button {
        text: "Rotate group key"
        bordered: true
        foreground: root.violet
        onClicked: root.request("pair.rotate")
      }
    }

    PlainText {
      text: "Clipboard sync"
      color: root.fg
      font.family: Style.font.family
      font.pixelSize: Style.font.subtitle
      font.bold: true
    }

    PlainText {
      width: parent.width
      wrapMode: Text.WordWrap
      text: "Off by default. Sends short plain text only. Anything that looks like a password, token or key, or that a password manager copied, is never sent. Sending and receiving are separate switches."
      color: root.muted
      font.family: Style.font.family
      font.pixelSize: Style.font.caption
    }

    Row {
      spacing: Style.space(8)
      Button {
        text: tab.clip.send ? "Sending: on" : "Sending: off"
        bordered: true
        foreground: tab.clip.send ? root.emerald : root.muted
        onClicked: root.request("clipboard.set", { send: !tab.clip.send })
      }
      Button {
        text: tab.clip.receive ? "Receiving: on" : "Receiving: off"
        bordered: true
        foreground: tab.clip.receive ? root.emerald : root.muted
        onClicked: root.request("clipboard.set", { receive: !tab.clip.receive })
      }
    }
  }
}
