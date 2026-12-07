import QtQuick
import QtQuick.Controls as Controls
import QtQuick.Dialogs as Dialogs
import qs.Commons
import qs.Commons as Commons
import qs.Ui

// Choose folders that travel between desktops as git snapshots. The daemon
// owns the git work; this tab only edits the folder list and shows status.
Rectangle {
  id: tab
  property var root: null

  readonly property var folders: root && root.status && root.status.folders ? root.status.folders : []
  readonly property var knownDevices: root && root.status && root.status.knownDevices ? root.status.knownDevices : []
  readonly property var grasp: root && root.status && root.status.foldersGrasp ? root.status.foldersGrasp : ({})
  readonly property color amberSoft: Commons.Util.alpha(root.amber, 0.14)

  property string pathDraft: ""
  property string nameDraft: ""
  property string localError: ""

  width: parent ? parent.width : 0
  height: col.implicitHeight + Style.space(28)
  radius: Style.space(12)
  color: root.bgCard
  border.width: 1
  border.color: root.borderSubtle

  function ago(ms) {
    var t = Number(ms) || 0
    if (!t) return "not synced yet"
    var minutes = Math.max(0, Math.round((Date.now() - t) / 60000))
    if (minutes < 1) return "just now"
    if (minutes < 60) return minutes + " min ago"
    var hours = Math.round(minutes / 60)
    if (hours < 48) return hours + " h ago"
    return Math.round(hours / 24) + " d ago"
  }

  function modeLabel(mode) {
    return mode === "push" ? "Push only" : mode === "pull" ? "Pull only" : "Two-way"
  }

  function deviceOn(folder, id) {
    var list = folder.devices || []
    return list.length === 0 || list.indexOf(id) >= 0
  }

  function toggleDevice(folder, id) {
    var all = tab.knownDevices.map(function(d) { return d.id })
    var next = (folder.devices || []).slice()
    if (next.length === 0) {
      // Empty means "every desktop". Deselecting one turns that into an
      // explicit allowlist of the other known desktops.
      next = all.filter(function(key) { return key !== id })
    } else if (next.indexOf(id) >= 0) {
      next = next.filter(function(key) { return key !== id })
    } else {
      next = next.concat([id])
    }
    if (next.length === 0) {
      tab.localError = "A folder must be enabled on at least one desktop."
      return
    }
    root.request("folder.update", { folderId: folder.id, devices: next })
  }

  function saveExcludes(folder, text) {
    var list = String(text || "").split(/[\n,]+/).map(function(s) { return s.trim() }).filter(function(s) { return s.length > 0 })
    root.request("folder.update", { folderId: folder.id, excludes: list })
  }

  function addFolder() {
    tab.localError = ""
    var path = tab.pathDraft.trim()
    if (!path) {
      tab.localError = "Choose a folder first."
      return
    }
    if (path.indexOf("~/") !== 0 && path.charAt(0) !== "/") {
      tab.localError = "Use a home-relative path (~/...) or an absolute path under your home."
      return
    }
    root.request("folder.add", { path: path, name: tab.nameDraft.trim() })
    tab.pathDraft = ""
    tab.nameDraft = ""
  }

  function urlToPath(url) {
    var value = String(url || "")
    if (value.indexOf("file://") === 0) value = value.slice(7)
    try { value = decodeURIComponent(value) } catch (error) { /* keep raw */ }
    return value
  }

  Dialogs.FolderDialog {
    id: picker
    title: "Select a folder to sync"
    onAccepted: {
      tab.pathDraft = tab.urlToPath(selectedFolder)
      root.reopen()
    }
    onRejected: root.reopen()
  }

  Column {
    id: col
    anchors.fill: parent
    anchors.margins: Style.space(14)
    spacing: Style.space(12)

    Row {
      width: parent.width
      spacing: Style.space(8)

      PlainText {
        text: "Synced Folders"
        color: root.fg
        font.family: Style.font.family
        font.pixelSize: Style.font.subtitle
        font.bold: true
        anchors.verticalCenter: parent.verticalCenter
      }

      Item { width: Math.max(0, parent.width - Style.space(520)); height: 1 }

      Button {
        text: "AI Commits: " + (root.status && root.status.conflictAiCommits ? "ON" : "OFF")
        bordered: true
        foreground: root.status && root.status.conflictAiCommits ? root.emerald : root.muted
        onClicked: root.request("dotfiles.ai", { aiCommits: !(root.status && root.status.conflictAiCommits) })
      }

      Button {
        readonly property string aiMode: (root.status && root.status.conflictAi) || "off"
        text: "AI Conflicts: " + (aiMode === "auto" ? "Auto" : aiMode === "ask" ? "Ask" : "Off")
        bordered: true
        foreground: aiMode === "auto" ? root.violet : aiMode === "ask" ? root.cyan : root.muted
        onClicked: {
          var next = aiMode === "off" ? "ask" : aiMode === "ask" ? "auto" : "off"
          root.request("dotfiles.ai", { mode: next })
        }
      }

      Button {
        text: "Sync all"
        bordered: true
        foreground: root.cyan
        enabled: tab.folders.length > 0
        onClicked: root.request("folder.sync", {})
      }
    }

    PlainText {
      width: parent.width
      wrapMode: Text.WordWrap
      text: "Pick folders to carry between desktops. Each one becomes a git repository on this group's private git server, with per-desktop snapshots that are merged when this desktop is clean."
      color: root.muted
      font.family: Style.font.family
      font.pixelSize: Style.font.caption
    }

    Rectangle {
      width: parent.width
      height: offRow.implicitHeight + Style.space(16)
      radius: Style.space(8)
      color: tab.amberSoft
      border.width: 1
      border.color: root.amber
      visible: root.sync.folders !== true

      Row {
        id: offRow
        width: parent.width - Style.space(20)
        anchors.centerIn: parent
        spacing: Style.space(10)

        PlainText {
          width: parent.width - Style.space(110)
          wrapMode: Text.WordWrap
          text: "Folder sync is turned off on this desktop. Turn it on to add folders here."
          color: root.fg
          font.family: Style.font.family
          font.pixelSize: Style.font.caption
          anchors.verticalCenter: parent.verticalCenter
        }

        Button {
          text: "Turn on"
          bordered: true
          foreground: root.cyan
          anchors.verticalCenter: parent.verticalCenter
          onClicked: root.request("sync.set", { key: "folders", value: true })
        }
      }
    }

    Rectangle {
      width: parent.width
      height: addCol.implicitHeight + Style.space(20)
      radius: Style.space(8)
      color: root.bgBase
      border.width: 1
      border.color: root.borderSubtle

      Column {
        id: addCol
        anchors.fill: parent
        anchors.margins: Style.space(10)
        spacing: Style.space(8)

        Row {
          id: addRow
          width: parent.width
          spacing: Style.space(8)

          Controls.TextField {
            width: Math.max(Style.space(160), addRow.width - browseButton.width - nameField.width - addButton.width - Style.space(24))
            placeholderText: "~/Work/project"
            text: tab.pathDraft
            onTextChanged: tab.pathDraft = text
            onAccepted: tab.addFolder()
          }

          Button {
            id: browseButton
            text: "Browse…"
            bordered: true
            onClicked: {
              root.close()
              Qt.callLater(function() { picker.open() })
            }
          }

          Controls.TextField {
            id: nameField
            width: Style.space(130)
            placeholderText: "Name (optional)"
            text: tab.nameDraft
            onTextChanged: tab.nameDraft = text
            onAccepted: tab.addFolder()
          }

          Button {
            id: addButton
            text: "Add folder"
            bordered: true
            foreground: root.cyan
            onClicked: tab.addFolder()
          }
        }

        PlainText {
          width: parent.width
          wrapMode: Text.WordWrap
          text: tab.localError !== ""
            ? tab.localError
            : "Home-relative paths only. Keys, .ssh, the vault and .config are refused. Large build output is best excluded."
          color: tab.localError !== "" ? root.urgent : root.faint
          font.family: Style.font.family
          font.pixelSize: Style.font.caption
        }
      }
    }

    Row {
      width: parent.width
      spacing: Style.space(8)

      Rectangle {
        width: Style.space(8)
        height: Style.space(8)
        radius: Style.space(4)
        color: tab.grasp.url ? root.emerald : root.amber
        anchors.verticalCenter: parent.verticalCenter
      }

      PlainText {
        width: parent.width - Style.space(180)
        elide: Text.ElideRight
        text: tab.grasp.url
          ? "Git server: " + tab.grasp.url + (tab.grasp.hosting ? " (this desktop)" : " (via the relay host)")
          : "Git server: waiting for the relay"
        color: root.muted
        font.family: Style.font.family
        font.pixelSize: Style.font.caption
      }

      PlainText {
        text: tab.folders.length + (tab.folders.length === 1 ? " folder" : " folders")
        color: root.faint
        font.family: Style.font.family
        font.pixelSize: Style.font.caption
      }
    }

    PlainText {
      visible: tab.folders.length === 0
      text: "No folders yet. Add one above; it will appear on the other desktops that are enabled for it."
      color: root.faint
      font.family: Style.font.family
      font.pixelSize: Style.font.caption
    }

    Repeater {
      model: tab.folders

      delegate: Rectangle {
        id: card
        width: col.width
        height: cardCol.implicitHeight + Style.space(20)
        radius: Style.space(8)
        color: root.bgBase
        border.width: 1
        border.color: card.hasConflict ? root.amber : root.borderSubtle

        property var status: modelData.status || ({})
        property var folderData: modelData
        property bool hasConflict: status.conflicts && status.conflicts.length > 0
        property bool editingExcludes: false
        property string excludesDraft: ""
        property bool confirmRemove: false

        Column {
          id: cardCol
          anchors.fill: parent
          anchors.margins: Style.space(10)
          spacing: Style.space(7)

          Row {
            width: parent.width
            spacing: Style.space(6)

            Column {
              width: Math.max(Style.space(150), parent.width - Style.space(390))
              spacing: Style.space(2)

              PlainText {
                width: parent.width
                elide: Text.ElideRight
                text: modelData.name + (modelData.eligible ? "" : "  · off on this desktop")
                color: modelData.eligible ? root.fg : root.faint
                font.family: Style.font.family
                font.pixelSize: Style.font.body
                font.bold: true
              }

              PlainText {
                width: parent.width
                elide: Text.ElideMiddle
                text: modelData.path + "  ·  " + (modelData.repo ? modelData.repo.identifier : "")
                color: root.muted
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
              }
            }

            Button {
              text: tab.modeLabel(modelData.mode)
              bordered: true
              foreground: modelData.mode === "two-way" ? root.cyan : root.muted
              onClicked: {
                var next = modelData.mode === "two-way" ? "push" : modelData.mode === "push" ? "pull" : "two-way"
                root.request("folder.update", { folderId: modelData.id, mode: next })
              }
            }

            Button {
              text: modelData.auto === false ? "Auto: OFF" : "Auto: ON"
              bordered: true
              foreground: modelData.auto === false ? root.muted : root.emerald
              onClicked: root.request("folder.update", { folderId: modelData.id, auto: modelData.auto === false })
            }

            Button {
              text: "Sync"
              bordered: true
              foreground: root.cyan
              enabled: modelData.eligible
              onClicked: root.request("folder.sync", { folderId: modelData.id })
            }
          }

          PlainText {
            width: parent.width
            wrapMode: Text.WordWrap
            text: {
              if (card.status.lastError) return card.status.lastError
              var bits = []
              bits.push(card.status.exists === false ? "not on this desktop yet" : "synced " + tab.ago(card.status.lastSyncAt))
              if (card.status.exists && card.status.isRepo === false) bits.push("not a git repository")
              if (card.status.dirty) bits.push(card.status.dirty + " uncommitted")
              if (card.status.untracked) bits.push(card.status.untracked + " untracked")
              if (card.status.commits) bits.push(card.status.commits + " commits")
              if (card.status.merged) bits.push(card.status.merged + " merged")
              return bits.join(" · ")
            }
            color: card.status.lastError ? root.urgent : root.muted
            font.family: Style.font.family
            font.pixelSize: Style.font.caption
          }

          Rectangle {
            visible: !!card.status.pending
            width: parent.width
            height: pendingText.implicitHeight + Style.space(10)
            radius: Style.space(6)
            color: tab.amberSoft
            PlainText {
              id: pendingText
              anchors.fill: parent
              anchors.margins: Style.space(5)
              wrapMode: Text.WordWrap
              text: card.status.pending || ""
              color: root.amber
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
            }
          }

          // Conflicts: the merge was aborted, so the working tree is untouched.
          Repeater {
            model: card.status.conflicts || []

            delegate: Rectangle {
              width: cardCol.width
              height: conflictCol.implicitHeight + Style.space(10)
              radius: Style.space(6)
              color: tab.amberSoft

              Column {
                id: conflictCol
                anchors.fill: parent
                anchors.margins: Style.space(6)
                spacing: Style.space(4)

                PlainText {
                  width: parent.width
                  wrapMode: Text.WordWrap
                  text: "Conflict with " + modelData.from + ": " + (modelData.files || []).slice(0, 6).join(", ")
                    + ((modelData.files || []).length > 6 ? " +" + ((modelData.files || []).length - 6) + " more" : "")
                  color: root.amber
                  font.family: Style.font.family
                  font.pixelSize: Style.font.caption
                }

                Row {
                  spacing: Style.space(6)
                  Button {
                    text: "Keep mine"
                    bordered: true
                    onClicked: root.request("folder.resolve", { folderId: card.folderId, action: "local", ref: modelData.ref })
                  }
                  Button {
                    text: "Use theirs"
                    bordered: true
                    onClicked: root.request("folder.resolve", { folderId: card.folderId, action: "theirs", ref: modelData.ref })
                  }
                  Button {
                    text: "Resolve with AI"
                    bordered: true
                    onClicked: root.request("folder.resolve", { folderId: card.folderId, action: "ai", ref: modelData.ref })
                  }
                  Button {
                    text: "Try again"
                    bordered: true
                    onClicked: root.request("folder.resolve", { folderId: card.folderId, action: "retry" })
                  }
                }
              }
            }
          }

          // Per-desktop opt-in.
          Flow {
            width: parent.width
            spacing: Style.space(5)

            PlainText {
              text: "On:"
              color: root.faint
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              height: Style.space(24)
              verticalAlignment: Text.AlignVCenter
            }

            Rectangle {
              height: Style.space(24)
              width: allChip.implicitWidth + Style.space(16)
              radius: Style.space(12)
              color: (modelData.devices || []).length === 0 ? Commons.Util.alpha(root.cyan, 0.16) : root.bgCard
              border.width: 1
              border.color: (modelData.devices || []).length === 0 ? root.cyan : root.borderSubtle
              PlainText {
                id: allChip
                anchors.centerIn: parent
                text: "All desktops"
                color: (modelData.devices || []).length === 0 ? root.cyan : root.muted
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
              }
              MouseArea {
                anchors.fill: parent
                cursorShape: Qt.PointingHandCursor
                onClicked: root.request("folder.update", { folderId: modelData.id, devices: [] })
              }
            }

            Repeater {
              model: tab.knownDevices

              delegate: Rectangle {
                readonly property bool on: tab.deviceOn(card.folderData, modelData.id)
                height: Style.space(24)
                width: deviceChip.implicitWidth + Style.space(16)
                radius: Style.space(12)
                color: on ? Commons.Util.alpha(root.emerald, 0.14) : root.bgCard
                border.width: 1
                border.color: on ? root.emerald : root.borderSubtle
                PlainText {
                  id: deviceChip
                  anchors.centerIn: parent
                  text: modelData.label + (modelData.local ? " (this)" : "")
                  color: on ? root.emerald : root.faint
                  font.family: Style.font.family
                  font.pixelSize: Style.font.caption
                }
                MouseArea {
                  anchors.fill: parent
                  cursorShape: Qt.PointingHandCursor
                  onClicked: tab.toggleDevice(card.folderData, modelData.id)
                }
              }
            }
          }

          Row {
            width: parent.width
            spacing: Style.space(6)

            Row {
              id: folderActions
              spacing: Style.space(6)

              Button {
                text: "Excludes (" + ((modelData.excludes || []).length) + ")"
                bordered: true
                onClicked: {
                  card.excludesDraft = (modelData.excludes || []).join(", ")
                  card.editingExcludes = !card.editingExcludes
                }
              }

              Button {
                text: "Open"
                bordered: true
                onClicked: root.request("folder.open", { folderId: modelData.id })
              }

              Button {
                visible: card.status.exists === false && modelData.mode !== "push"
                text: "Create & pull"
                bordered: true
                foreground: root.cyan
                onClicked: root.request("folder.create", { folderId: modelData.id })
              }
            }

            Item {
              width: Math.max(0, parent.width - folderActions.width - removeFolderButton.width - Style.space(12))
              height: 1
            }

            Button {
              id: removeFolderButton
              text: card.confirmRemove ? "Confirm remove" : "Remove"
              bordered: true
              foreground: card.confirmRemove ? root.urgent : root.muted
              onClicked: {
                if (card.confirmRemove) {
                  root.request("folder.remove", { folderId: modelData.id })
                } else {
                  card.confirmRemove = true
                  cardRemoveTimer.restart()
                }
              }

              Timer {
                id: cardRemoveTimer
                interval: 4000
                onTriggered: card.confirmRemove = false
              }
            }
          }

          Row {
            visible: card.editingExcludes
            width: parent.width
            spacing: Style.space(6)

            Controls.TextField {
              width: parent.width - Style.space(130)
              placeholderText: "node_modules/, .venv/, *.log"
              text: card.excludesDraft
              onTextChanged: card.excludesDraft = text
              onAccepted: { tab.saveExcludes(modelData, card.excludesDraft); card.editingExcludes = false }
            }

            Button {
              text: "Save excludes"
              bordered: true
              onClicked: { tab.saveExcludes(modelData, card.excludesDraft); card.editingExcludes = false }
            }
          }
        }

        // The reference from the conflict banner back to the folder card.
        readonly property string folderId: modelData.id
      }
    }
  }
}
