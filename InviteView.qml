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
