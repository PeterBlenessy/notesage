# Release v0.68.1

**Date:** 2026-12-23
**Previous version:** 0.68.0

Fifteen fixes to Knowledge (Labs), found by reviewing everything that shipped
in v0.68.0, and Word import works again. Most of the Knowledge fixes close
ways in which a document could reach an AI connection you had not chosen for
it, or stay behind after you asked for it to be forgotten.

These fixes have been run through automated tests only, not yet on a Mac with
a real library.

## Changes

### Fixes

- **A PDF you file keeps what was learned from it.** Before, another PDF with
  the same name arriving in the Inbox could erase it, on every device.
- **A lock follows a PDF you move.** A PDF moved into a project that is locked
  to one AI connection is no longer given to chats or to other connections.
- **A lock also holds through a shortcut folder.** A library or Inbox that is
  a link into a locked project is treated as locked.
- **A folder you left out stays left out** when you rename it, move it, or
  move the whole library. If it was renamed while Notesage was closed, the
  list says the folder was not found.
- **Leaving a folder out takes effect at once.** Documents already queued in
  a reading pass are no longer sent or saved after you leave their folder
  out, forget it, or switch off transcripts, PDFs or the whole library.
- **Reading follows a change of AI connection at once.** A reading pass that
  is running stops before its next document and starts again on the
  connection you chose.
- **Forget removes everything.** Forgetting a document also removes the
  stored disagreement checks that quoted it, and what was prepared for search
  by meaning.
- **Forget on one Mac reaches the others.** A document forgotten on one Mac
  is no longer given to a chat on another Mac that was already running.
- **A chat asks before it searches Knowledge, for each AI connection.** There
  was a second way in that asked once for all of them.
- **A chat finds what it may see.** It no longer says "nothing found" when
  the best matches happen to be in a locked project and other documents
  match too.
- **"Read again" asks first** when the document has claims, says what will be
  removed, and then reads at once. It used to remove them without asking,
  and sometimes they never came back.
- **Clicking a claim opens the note at its passage** much more often: also
  when the quote runs across paragraphs, a list or a heading.
- **Documents are no longer set aside by mistake.** An unusable answer from a
  model is no longer recorded as "nothing to keep", and a PDF is not marked
  unreadable because the PDF reader failed to start.
- **Reading starts again once you fix what stopped it.** After you add an AI
  connection or raise the daily limit, and when a new day begins, reading
  picks up by itself, and "Read now" is available. A connection that was not
  answering no longer uses up the day's limit.
- **Word documents can be imported again.** Converting a Word document to
  a note, and importing a Teams transcript saved as a Word file, failed for
  every document.
- Updated parts used for importing Word documents, opening notes and drawing
  diagrams and charts, after security problems were reported in them. No
  action is needed.

## Known limits

- A chat is not given what was read in a document that can no longer be
  found, as long as some project is locked to an AI connection: the document
  may have been moved there. With no locked project it is given as before.
- A left-out folder that is renamed while Notesage is closed is read under
  its new name until you leave the new one out too.
- "Read again" reads everything that is waiting, up to the daily limit, not
  only the one document.
- A plain text file opened from a claim still starts at its beginning.

## Under the hood

- One pull request, #1139. The review was of `v0.67.0...v0.68.0`; its other
  verified findings (about 45, none of them a content leak) are not in this
  release.
- A moved PDF is found again by looking through the library and remembering
  each PDF's content hash in `knowledge.db`; the first look reads every PDF
  once, at most 1.5 seconds per look.
- When a chat search touches a document that cannot be found, the library's
  folders are listed to see whether anything is locked (at most 20,000
  folders). This has not been timed on a large library.
- Dependency audit: `mammoth` 1.12.0 → 1.13.1 and `linkedom` 0.18.12 →
  0.18.15 (which brings `css-select` 7 and `domutils` 4), plus overrides
  for `es-toolkit` (≥ 1.53.1, under `mermaid` and `recharts`) and for
  `domutils` under `htmlparser2` 10. Four high-severity advisories (five
  findings; three of them published the day after v0.68.0) were failing the
  audit step in CI; `pnpm audit --audit-level=high --prod` is clean again.
- Word import had been failing since the `@xmldom/xmldom` override moved to
  the 0.9 line, which `mammoth` does not work with: every conversion was
  rejected with an invalid MIME type error, and no test ran the real
  importer. `mammoth` now gets the maintained 0.8 line (0.8.15) through a
  scoped override, and `import-utils.docx.test.ts` converts a real document.
  Verified in Node and in that test, not in the app.
- The third-party licence list was regenerated in a Linux container, with
  the two Mac-only entries (`fsevents`, the Apple Silicon canvas binary) put
  back by hand. It now matches `Cargo.lock` and the npm tree, which the
  hand-edited list of v0.68.0 did not. Running `pnpm licenses:generate` on
  macOS should change at most the order of the entries; commit what it
  writes.
- The iPhone app is not affected by the Knowledge fixes: it builds Knowledge
  from the record files itself and uses none of that code. Its next build
  will pick up the diagram dependency update and the new licence list. No
  iOS build was made for this release.
- No launch measurement was taken for this release.

## Files Changed

- About 60 files changed in 1 pull request, most of it tests, plus the
  regenerated licence list and lockfile
