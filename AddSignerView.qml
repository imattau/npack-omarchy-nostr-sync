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
