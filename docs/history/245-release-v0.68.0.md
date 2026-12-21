# Release v0.68.0

**Date:** 2026-12-21
**Previous version:** 0.67.0

Knowledge arrives as a Labs feature: Notesage reads what lands in your Inbox
and collects what it says by topic, with every statement one click from the
passage it was taken from. It is off until you turn it on, and nothing is read
or sent anywhere while it is off.

Knowledge has been run through automated tests only, not yet on a Mac with a
real library. Search by meaning has never been timed on a Mac, and the iPhone
screens have not been seen on a device with real records. If something
misbehaves, your documents are not affected: Knowledge only reads them.

## Changes

### Features

- **Knowledge (Labs).** Turn it on under Settings → Labs, then open Knowledge
  in the sidebar. New items in the Inbox are read by the AI connection you use
  for Agent Tasks and kept as topics and claims. The text of each document
  that is read goes to that connection, up to a daily limit of 30 documents
  that you can change. With a local connection it stays on your Mac.
- **Every claim leads back to its source.** A claim is kept only with a quote
  found word for word in the document. Clicking a claim opens the document at
  that passage, and a saved web page also links to the original page.
- **Read more than the Inbox.** Recording transcripts and the rest of your
  library can each be switched on, after a confirmation that names the
  connection the text will go to. PDFs are read too.
- **Scanned PDFs.** Pages that are pictures are turned into text on your Mac,
  up to 40 pages of each, and then read like any other PDF. No picture of a
  page is sent anywhere.
- **Leave folders out.** "Leave out a folder…" keeps a folder from being read,
  with the choice to forget what was already learned from it.
- **One thing under two names.** Merge two topics, rename a topic, or take a
  suggestion when two names look like the same thing. A merge can be undone
  with "Separate".
- **Where your documents disagree.** "Check for disagreements" on a topic asks
  the AI connection to point out claims that contradict each other. It runs
  only when you ask.
- **Review.** One list of what needs a look: possible duplicate topics,
  documents that changed or disappeared since they were read, and documents
  that were set aside, each with the thing to do about it.
- **A map of your topics.** Topics as dots on a ring, joined when they were
  found in the same document. Works with the keyboard, and says what it
  leaves out.
- **Search the claims.** The search box lists claims that contain your words.
  With an optional download (about 480 MB, run on your Mac) it also finds
  claims that say the same thing in other words or in another language.
- **Take a topic with you.** "Export as a web page…" writes a topic as one
  file that opens in any browser, with every quote and source.
- **Ask it from a chat.** A chat can look claims up in Knowledge, one search
  at a time, and only after you allow it.
- Once an Inbox item has been read, its row shows a summary and its topics.

### Improvements

- **Links inside a saved web page work.** They used to do nothing. A web link
  opens in your browser, a link within the page scrolls to its place, and a
  link to another file in the same folder opens that file.
- Opening a saved web page from a task, goal or comment now scrolls to the
  passage and marks it.
- Locking a project to an AI connection is saved at once. If a project's
  settings cannot be saved, the app says so and offers to try again.
- When a model download is refused or held back by the site it comes from,
  the message says why.
- Model downloads that were cut off and cannot be continued are cleared away
  at launch.

### iOS

- **Read Knowledge on the phone.** Once a Mac has read documents into
  Knowledge, Home's … menu gets a Knowledge row: the topics, and for each
  topic its claims with their quotes and documents. Search topics by name and
  go from a topic to related ones. The phone only reads; it sends nothing to
  an AI connection.

## Known limits

- Knowledge reads notes, saved web pages, recording transcripts and PDFs.
  Word documents, EPUBs and photos of pages are not read.
- A scan is read for its first 40 pages. A PDF that mixes typed and scanned
  pages is read for its typed pages only.
- A document that was edited after it was read is not read again by itself.
  Review lists it, and "Read again" there does it.
- Search by meaning compares claims, not whole documents, and often misses a
  single word or a term of art. Its speed and memory use have not been
  measured on a Mac.
- A chat is never given what was read in a project locked to an AI
  connection.
- The list of folders that are left out is kept per Mac and does not travel
  with the library.
- On iPhone a document opened from a topic starts at its beginning, not at
  the passage, and there is no Review, map, merging or claim search.

## Under the hood

- Knowledge landed in three pull requests: #1134 (Inbox reading, topics and
  claims), #1135 (merge, Review, disagreements, export, more sources, asking
  from a chat) and #1136 (map, search by meaning, scanned PDFs, excluded
  folders, iPhone). Design and limits: `docs/features/knowledge.md`.
- Hugging Face sign-in (OAuth with PKCE, token in the Keychain) is in the
  code but not usable in this build: it needs the client ID of a Notesage
  application registered at Hugging Face. Until one is set the account card
  is not shown.
- The iOS Share Extension integration script is now Node, not Python.
- CI has macOS 15 backup runners for the macOS jobs, started when a job is
  cancelled or abandoned.
- The third-party licence list had the 29 new Rust crates added by hand in
  a Linux container. It should be regenerated on macOS with
  `pnpm licenses:generate`.
- No launch measurement was taken for this release.

## Files Changed

- 244 files changed across 4 merged pull requests (+49,547 / −1,118)
