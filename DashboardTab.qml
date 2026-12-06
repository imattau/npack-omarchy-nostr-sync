import QtQuick
import QtQuick.Controls as Controls
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui

Row {
  property var root: null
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
                    if (!root.filePickerItem.running) root.filePickerItem.running = true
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
            id: peerRow
            width: parent.width
            spacing: Style.space(8)

            PlainText {
              id: peerIcon
              text: "󰌢"
              color: modelData.online ? root.cyan : root.faint
              font.family: Style.font.family
              font.pixelSize: Style.font.body
              anchors.verticalCenter: parent.verticalCenter
            }

            PlainText {
              width: Math.max(0, peerRow.width - peerIcon.width - peerState.width - Style.space(24))
              text: String(modelData.deviceName || modelData.name || "Desktop")
              color: root.fg
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              elide: Text.ElideRight
              anchors.verticalCenter: parent.verticalCenter
            }

            Row {
              id: peerState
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
            { key: "folders", icon: "󰉋", label: "Synced Folders",    enabled: root.sync.folders === true },
            { key: "agents",  icon: "󰚩", label: "Agent Identities",  enabled: root.sync.agents === true },
            { key: "blossom", icon: "󰆼", label: "Blossom Media",     enabled: root.sync.blossom === true }
          ]

          delegate: Row {
            id: syncRow
            width: parent.width
            spacing: Style.space(8)

            PlainText {
              id: syncIcon
              text: modelData.icon
              color: modelData.enabled ? root.cyan : root.muted
              font.family: Style.font.family
              font.pixelSize: Style.font.body
              anchors.verticalCenter: parent.verticalCenter
            }

            PlainText {
              width: Math.max(0, syncRow.width - syncIcon.width - syncState.width - syncToggle.width - Style.space(24))
              text: modelData.label
              color: root.fg
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              elide: Text.ElideRight
              anchors.verticalCenter: parent.verticalCenter
            }

            PlainText {
              id: syncState
              text: modelData.enabled ? "On" : "Off"
              color: modelData.enabled ? root.emerald : root.faint
              font.family: Style.font.family
              font.pixelSize: Style.font.caption - 1
              anchors.verticalCenter: parent.verticalCenter
            }

            // Toggle pill
            Rectangle {
              id: syncToggle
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
