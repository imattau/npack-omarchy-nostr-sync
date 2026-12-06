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
