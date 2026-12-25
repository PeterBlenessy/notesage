# Release v0.68.2

**Date:** 2026-12-25
**Previous version:** 0.68.1

Fifteen fixes from a review of the whole app. Eight close ways in which text
you had written, a note, or a comment could be lost. Five tighten what an AI
connection, a script or an automation may do without asking you.

These fixes have been run through automated tests only, not yet by hand on a
Mac or an iPhone.

## Changes

### Fixes

- **What you just typed is no longer lost when you leave a note.** Opening
  another document, quitting, restarting for an update, or the app
  refreshing itself after sleep all save the open document first. Before, the
  last second or so of typing could be dropped.
- **A note is no longer shown as saved while it is not.** Pressing Enter
  after a sentence, or typing a character and deleting it, could mark text as
  saved that had never been written to the file.
- **"Move to trash" in the sidebar moves to the Trash.** It used to delete
  files and folders for good, while saying they could be restored.
- **Creating a note with a name that is taken no longer empties the existing
  note.** You are told the name is in use.
- **Callouts keep their formatting.** Bold text, links and lists inside a
  callout used to come back as plain characters when the note was reopened,
  with more stray characters added at each save. Tables inside a callout
  keep their column types.
- **Comments stay.** Comments on text that included bold, a link or code, or
  that ran across paragraphs, could disappear after a restart, and so could
  all comments of a renamed document.
- **Undo in source mode stops at the note as it was opened.** One undo too
  many used to empty the note and save it empty. When viewing code files it
  could write the previous file's text into the one you had open.
- **A script run from a chat works in the project folder only.** It used to
  be able to read and change almost everything in your home folder. If a
  conversation's project is the home folder itself, scripts are not run.
- **"Allow always" applies to the AI connection and project you chose it
  in.** Before, it also allowed the same action in every other project and
  for every other connection. Earlier choices keep working and are listed in
  Settings as broad.
- **The "Enable automations" switch stops all automations.** Those started
  by a saved file or an app event used to run with the switch off. "Run now"
  still works.
- **An automation that comes with a project asks before its AI steps run.**
  It shows "Needs arming" until you have looked at it and armed it once.
- **Pictures from the web in an AI answer load when you click them.** Shown
  automatically, they could be used to send text from your conversation to
  another site.
- **Chats through an Anthropic API key keep working after the assistant
  reads or writes a file.** The message used to end in an error.
- **PDF export works for notes with pictures.** It used to fail for any note
  that contained an ordinary image. A picture that cannot be found, or that
  lies outside the note's folder and project, is replaced by a short text.

### iOS

- **Leaving a note with Back keeps what you wrote.** Tapping the Back button
  or swiping back while editing used to throw the text away, and a new note
  was never created.
- **A recording you paused stays paused.** After a phone call, Siri or an
  alarm it used to start recording again by itself.

## Known limits

- If you quit within about a third of a second of typing, those last
  characters can still be lost, and so can unsaved text when the app
  crashes or is force-quit.
- Ticking off a task in the Actions list reloads the open document and drops
  its unsaved text.
- Turning "Enable automations" off does not stop an automation that is
  already running.
- A picture in a note is exported to PDF only from the note's folder or its
  project. Word, PowerPoint and web-page export are unchanged.
- A callout that contains unfinished HTML shows the tags as text.

## Under the hood

- One pull request, #1140. The review covered every file in the repository
  and verified about 315 findings; these are the 15 most severe. The rest
  are not in this release.
- Unsaved text is now also held by the backend (`stash_unsaved_document`)
  and written at `RunEvent::Exit`, because quitting gives the WebView no turn
  to save. A reloaded WebView recovers it with `recover_unsaved_document`
  before any document is read. `write_file` of the same path drops text held
  from before the write. Design: `docs/features/editor.md` and
  `docs/tauri-commands.md`.
- Every open goes through `openDocument` (`src/lib/open-document.ts`).
- The callout loader parses the body as Markdown and checks that raw HTML in
  it is balanced, escaping it otherwise.
- Skill scripts get the project root as working directory; a working
  directory that is the home folder or an ancestor of it is refused, paths
  with quotes or control characters are refused, and
  `~/.notesage/automations` is closed to sandboxed writes. Python and Ruby
  installations under the home folder were added to the read-only list.
- Tool approvals are keyed on connection id and project root
  (`src/lib/ai/approval-scope.ts`).
- Anthropic requests carry `tool_use` / `tool_result` blocks; the OpenAI
  Responses path sends tools in its own shape. Checked against the API
  references, not against a live API.
- PDF images go through `PdfImageLoader`; a root that is `/` or contains the
  home folder is ignored.
- CI on macOS passed for the merged commit: Rust tests, the real-app
  end-to-end run, and the iOS compile of the recorder change. Nothing was
  run by hand on a Mac or a device: the exit write on ⌘Q, Dock quit and
  logout, the Finder Trash, the sandbox profile, the iPhone draft save and
  the recorder.
- Startup makes one more backend call before documents are restored, and an
  unsaved document is sent to the backend about every 200 ms while typing.
  No launch measurement was taken for this release.
- No dependency changed, so the third-party licence list is unchanged.

## Files Changed

- 109 files changed in 1 pull request (about +9,800 / −650), more than half
  of it tests
