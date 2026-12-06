import QtQuick
import QtQuick.Controls as Controls
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui

Rectangle {
  property var root: null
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
            width: Math.max(Style.space(180), idRow.width - idActions.width - Style.space(10))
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
            id: idActions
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
                  root.deleteTimer.restart()
                }
              }
            }
          }
        }
      }
    }
  }
}
