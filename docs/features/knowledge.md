# Knowledge

What the documents in the library say, collected by topic — with every
statement one click from the passage it was taken from.

Labs flag `knowledge` (Settings → Labs), off by default. While it is off the
feature does nothing at all: no row in the sidebar, no command, and no
document leaves the machine. Turning it off while the app is running also
closes the screen and clears the summaries on the Inbox rows.

One part is not behind the flag: the HTML viewer scrolling to a passage and
marking it. Any caller that opens an HTML document with a text to jump to (the
task, goal and comment pickers) gets it, where the viewer used to ignore the
text.

## What it is for

Captures pile up in the Inbox — shared from the phone a dozen at a time — and
until now nothing read them. Knowledge does: each new item is read once by the
AI connection, and what it says is filed under the topics it is about. The
Inbox is always read; recording transcripts and the rest of the library are
read only when the user switches them on (see "What is read").

Two things it deliberately is **not**:

- **Not a folder of wiki pages.** There are no generated documents to file,
  rename, or lose track of. A topic's page is assembled from stored claims
  each time it is opened.
- **Not a place where the source gets lost.** Every claim carries a quote the
  backend has found, word for word, in the source. A claim whose quote cannot
  be found is not stored. Clicking a claim opens the original at that passage.

## The pieces

| Piece | Where | What it does |
| --- | --- | --- |
| The row | `sidebar/quiet/KnowledgeSection.tsx` | Under Recordings. Shown while the flag is on. A dot while a document is being read. |
| The screen | `knowledge/KnowledgeView.tsx` | A mode of the document column, like the Inbox (`knowledge-store.open`; `QuietLayout.tsx` picks it). Three views — Topics, Map and Review — and one topic. Esc goes up one step at a time (topic → the view it was opened from → Topics → out). |
| A topic | `knowledge/TopicPageView.tsx` | Claims grouped under the document each came from. A claim opens the source at its quote; the heading opens the document, and a source with a web address also links to the original page. Related topics are the ones sharing a source. Also: the names merged into it, and where its documents disagree. |
| The map | `knowledge/TopicMapView.tsx`, `lib/knowledge/topic-map-layout.ts` | The topics as dots on a ring, a curve between two that share a document. See "The map". |
| A topic's menu | `knowledge/TopicMenu.tsx`, `topicActions.ts`, `RenameTopicDialog.tsx`, `MergeTopicDialog.tsx` | Rename, merge into another topic, check for disagreements, export as a web page. |
| Review | `knowledge/ReviewView.tsx`, `stores/knowledge-review-store.ts` | What needs a look, each row with the thing to do about it. See "Review". |
| Status and controls | `knowledge/DigestStatus.tsx` | What the background reading is doing, the automatic switch, the daily limit, "Read now" / "Stop", and what is read beyond the Inbox. On the screen rather than in Settings because that is where "why is it not here yet?" is asked. |
| Folders that are never read | `knowledge/ExcludedFolders.tsx` | Under the "what is read" switches: a list of folders left out of the reading, "Leave out a folder…" and "Read again". See "What is read". |
| Claims under the search box | `knowledge/FoundStatements.tsx`, `lib/knowledge/find-statements.ts` | From three characters on, the box that filters topics also lists claims: by their words, and by what they mean once the model for that is downloaded. See "Search by meaning". |
| The model for search by meaning | `knowledge/MeaningSearch.tsx`, `stores/knowledge-meaning-store.ts`, `src-tauri/src/knowledge/meaning/` | In the status card: the offer to download it, how the download and the preparing are going, and Remove. The backend module holds the model catalogue, the engine, the stored vectors and the commands. |
| Inbox rows | `inbox/InboxRow.tsx` | Once an item is read: its summary in place of the page's own excerpt, and up to four topics, each opening Knowledge at that topic. |
| The trigger | `hooks/useKnowledgeDigest.ts` | Mounted once in `App.tsx` (not in the screen or the sidebar, which unmount). Syncs records at launch, starts a pass four seconds after the Inbox listing settles, repaints on `knowledge-changed`, retries after an outage, and looks again every 15 minutes while more than the Inbox is read. |
| The queue | `stores/knowledge-digest-store.ts`, `lib/knowledge/digest-runner.ts` | One document at a time. Persisted: the automatic switch, the daily limit, today's count, the "what is read" switches (transcripts, the library, PDFs, scans) and the folders that are never read. |
| The call | `lib/knowledge/complete.ts` | One prompt, one answer, no conversation (see below). |
| The prompt | `lib/knowledge/digest-prompt.ts` | Asks for a summary, 3–8 topics and 5–20 claims as JSON, each claim with a quote copied character for character. Parses tolerantly. |
| The jump | `lib/knowledge/locate-quote.ts`, `editor/viewers/HtmlViewer.tsx`, `PdfViewer.tsx` | Finds the quote in the rendered document, scrolls to it and marks it. |
| A PDF's text | `lib/knowledge/pdf-text.ts` | Read in the app window with the viewer's engine and handed to the backend, with a mark at the end of every page. |
| A scan's text | `lib/knowledge/pdf-ocr.ts`, `src-tauri/src/commands/ocr.rs` | A PDF with no text of its own: each page is drawn in the app window and the picture is read by the Mac's own text recognition (Apple's Vision framework). macOS only. See "Scanned PDFs". |
| Disagreements | `lib/knowledge/contradictions.ts` | The one prompt that asks where a topic's documents disagree, and its parser. |
| Export | `lib/knowledge/topic-export.ts`, `quote-link.ts` | A topic as one self-contained HTML file. |
| The store | `src-tauri/src/knowledge/` | Records, the database, quote verification, source resolution. |
| Asking from a chat | `lib/knowledge/ask.ts`, `stores/skill-store.ts` (`KNOWLEDGE_SEARCH_TOOL`), `lib/tool-executor.ts` | The `search_knowledge` tool: a chat's model may look claims up, after the user allows it. See "Asking it from a chat". |
| The agent skill | `bundled-skills/ask-knowledge/` | The same search for an ACP agent, as a script that reads the database read-only. |
| On the iPhone | `mobile/KnowledgeTopics.tsx`, `mobile/KnowledgeTopicPage.tsx`, `lib/knowledge/phone-knowledge.ts`, `stores/phone-knowledge-store.ts` | The topics and a topic's page, built from the record files in the library. Read-only. See "On the iPhone". |

## Reading a document

`runDigestQueue` asks the backend for candidates (`knowledge_candidates`,
newest first: documents in the folders being read with no record for their
content), and for each one:

1. `knowledge_source_text` — the text a model is shown, and the same text the
   quotes are verified against. HTML is reduced to its visible text; markdown
   loses its frontmatter. Capped at 60,000 characters (`truncated` says so).
   Other formats, and files over 64 MiB, answer `knowledge:unsupported` and
   are marked skipped; a file iCloud has evicted answers
   `knowledge:not-downloaded` and is left for the next pass.

   The question names the connection the text will be sent to, and a document
   in a project locked to another connection answers `knowledge:locked`. The
   candidate list leaves such documents out already; this is asked again per
   document because a pass lists many and reads them over minutes, and a
   project can be locked in between. A locked document is passed over: not
   marked skipped, not counted as a failure, nothing sent.

   A topic exported from Knowledge (see "Taking a topic out of the app") and
   saved back into the library answers `knowledge:unsupported`: its claims
   are already here, and read back in they would cite the export instead of
   the documents.

   A **PDF** answers `needsText`: the backend does not extract PDF text. The
   app window reads it (`readPdfText`, pdf.js — the engine the viewer shows
   the file with) and asks again with the text; the same text goes back with
   `knowledge_save_digest`, which verifies the quotes against it. One that
   cannot be opened for a reason of its own (encrypted, damaged, or timing
   out) is tried once more on a later pass and then marked skipped
   (`unreadable-document`), without ever counting against the connection. A
   failure of the reader or of reading the file (the PDF engine not loading,
   the file not readable from disk) is not counted against the document: the
   PDF waits, and after two such failures in a row (`MAX_READER_FAILURES`) no
   further PDF is tried in that pass.

   The text carries a form feed after every page but the last
   (`PDF_PAGE_BREAK`). The backend takes the marks out — the model never
   sees them and quotes are verified without them — and notes where each page
   begins, so every claim kept from a PDF says which **page** its quote is on.

   A PDF whose text comes to fewer than 400 characters (the page marks not
   counted) has no text layer worth the name: a **scan**. Where the Mac can
   recognise text and "Scanned PDFs" is on, its pages are read as pictures
   (see "Scanned PDFs") and the digest is saved with `recognized: true`.
   Otherwise, or when recognition also finds fewer than 400 characters, it is
   marked skipped (`no-text`). A recognition that fails for a reason of the
   document's own, or runs out of time, is tried once more on a later pass,
   then the PDF is marked skipped (`no-text`) — again without counting
   against the connection. A failure of the reader is not counted, as above.
2. A text under 400 characters is marked skipped (`too-short`) without a
   model call.
3. `completeOnce` — the prompt, with up to 200 existing topic names offered
   for reuse so "Riksbanken" does not also become "The Riksbank". A topic's
   name is something a document said, so `knowledge_topic_names` is asked for
   the same connection and names only topics that at least one document that
   connection may have speaks of.
4. `parseDigestResponse` — a document without content is only the reply the
   prompt asks for: `summary`, `topics` and `claims` all present, all empty.
   An answer missing a key is used if at least one topic or claim can be read
   from it. Anything else (`{}`, an error or a refusal in an object, the
   digest wrapped in another object) cannot be read: it is retried once on a
   later pass, then the document is marked skipped. It is never recorded as
   "no content", and it does not count as the connection having answered.
5. `knowledge_save_digest` — verifies every quote, drops the claims that fail,
   writes the record, updates the database, emits `knowledge-changed`.

Two refusals from the backend mean "not now", and the document is simply
tried again on a later pass:

- `knowledge:changed` — the file is no longer the one that was read.
- `knowledge:not-downloaded` from a **save** — a record for this source
  already exists but has not reached this Mac yet (another Mac read it;
  iCloud has only brought down a placeholder). Writing would replace that
  Mac's work with this one's, or with a skip marker, so it waits.

And one applies to every command: `knowledge:not-ready`, for the first moments
after launch, before the app has told the backend where the library is. Until
then nothing is read, reconciled or written — otherwise an iCloud library
would be reconciled against the `~/Notesage` fallback, which empties the
database and files new records in the wrong place. `useKnowledgeDigest` asks
again every 1.5 s and starts nothing before the answer (`knowledge-store.ready`).

### What is read

Decided in the app window (`digestScope` in `knowledge-digest-store.ts`),
applied by the backend's walk:

| | Folder | Default | Waits until unchanged for |
| --- | --- | --- | --- |
| Inbox items | `<library>/Inbox` | always | nothing — a capture is finished when it arrives |
| Recording transcripts | `<library>/Recordings` | off | 10 minutes (`TRANSCRIPT_SETTLE_SECS`; speakers are still being named) |
| Every document in the library | the library root | off | an hour (`NOTE_SETTLE_SECS`; a note may be mid-sentence, and each draft would cost a call) |
| PDFs | wherever documents are read | on | as the folder they are in |
| Scanned PDFs | wherever PDFs are read | on — the switch is shown only on a Mac that can recognise text, and only while PDFs are on | as the folder they are in |

- The two wider switches are **opt-in, with a confirmation that names the
  connection the text will go to**. Those are the user's own notes and
  meetings, not things they sent here to be read. Switching one off needs no
  confirmation and forgets nothing that was already read.
- A recording is its folder (`recording.json`): only its transcript is a
  document — never the audio, the segments, the speaker names or a transcript
  attached from another tool. With transcripts off, a recording's folder is
  not entered at all, also when the whole library is read.
- In the library walk the folders the index skips as tooling
  (`node_modules`, `dist`, `src`, `skills`, …) are not entered, and nothing
  hidden ever is — which covers `.notesage/`.
- **A project locked to another AI connection is never read.** The queue
  passes the id of the connection it will send to; the backend reads each
  project's own settings file and does not enter a folder locked to a
  different connection — nor one whose settings it cannot read. A link
  (symlink) is never followed, neither a file nor a folder: where it leads
  may be a project the walk was kept out of. See "Projects locked to a
  connection".
- Nothing announces a note that has settled the way a listing change
  announces a capture, so while either wider switch is on a pass also starts
  every 15 minutes (`WIDE_SCOPE_POLL_MS`), and four seconds after the switch
  is turned on. The daily limit applies to all of it.
- **Folders that are never read** ("Leave out a folder…", under the
  switches). Nothing in a listed folder is offered for reading, whatever the
  switches say: the list goes to the backend's walk as
  `CandidateOptions.exclude`, and the walk does not enter those folders.
  - The folder is picked in the system's folder dialog and has to be inside
    the library. The Inbox, or a folder that holds it, is refused: that would
    stop all reading, and the automatic switch is the honest way to do that.
    A folder already covered by a listed one is refused too, and the list
    holds at most 50 (`MAX_EXCLUDED_FOLDERS`). Adding a folder drops the
    listed folders inside it — the new entry covers them.
  - **Leaving a folder out forgets nothing by itself.** If documents in it
    were read before (`knowledge_folder_sources` counts them — by where each
    document is now, a moved PDF included, or where it was when read if it
    cannot be found), a
    dialog asks once: **Forget** removes what was learned from them
    (`knowledge_forget_folder`), **Keep** leaves it in the topics. Either
    way the folder is left out from then on.
  - "Read again" takes a folder off the list. The documents in it that have
    no record — never read, or forgotten — are candidates again on the next
    pass, at a model call each.
  - The list is kept per device (absolute paths, in the app's own storage
    with the other switches), not in the library: another Mac reading the
    same library has its own list.
  - **An entry follows its folder.** When the folder, or one above it, is
    renamed or moved in the app (sidebar, drag and drop, "Move to…", a
    project renamed or moved to iCloud), when the file watcher reports a
    rename, and when the library is migrated or followed to a new place, the
    entry is rewritten (`renameExcludedPath`). A folder renamed or moved
    while the app was not looking leaves an entry that matches nothing: the
    list then says "This folder was not found. If it was renamed or moved,
    leave the new one out too." and keeps the entry.
  - **Narrowing takes effect during a pass.** Before each document, and
    again when its answer comes back, the pass checks that the settings as
    they are now would still offer it (`stillWanted`): a folder left out, or
    transcripts, PDFs or the whole library switched off since the batch was
    listed. A document they would not offer is not sent, and an answer
    already on its way is dropped: nothing is saved for it, not even a skip
    marker. The call that was answered stays counted.
  - It is about reading only. A project that must not reach *another
    connection* is a lock, not an exclusion; see "Projects locked to a
    connection".

### Scanned PDFs

A scan is pictures of pages. pdf.js finds no text in it, so there is nothing
to send to a model and nothing to verify a quote against.

- **How it is read.** The app window draws each page with pdf.js
  (`renderPageImage`: the longer side at 2,200 pixels, never more than four
  times the page's own size, on white, as a JPEG) and hands the picture to
  `ocr_recognize_image`. The backend gives it to Apple's Vision framework
  (`VNRecognizeTextRequest`: accurate level, language correction on, the
  language detected per picture) and returns the lines top to bottom. The
  pages are joined exactly as a text layer's are, page marks included, so
  everything after this point is the same as for any PDF.
- **On this Mac.** The recogniser ships with macOS: nothing is downloaded and
  no picture leaves the machine. What *is* sent to the AI connection
  afterwards is the recognised text, like any document's text.
- **macOS only.** `ocr_available` answers `false` elsewhere; there is then
  no switch, and a scan is marked skipped (`no-text`) as before.
- **Limits.** The first 40 pages of a scan (`OCR_MAX_PAGES`), and 240
  seconds for the whole document (`OCR_TIMEOUT_MS`). A scan that runs out
  of time is tried once more on a later pass and then set aside. An image
  file larger than 24 MiB is refused by the backend. The file is read from
  disk once: the pages are drawn from the bytes the text read already
  brought over.
- **One bad page is not a bad scan.** A page that cannot be drawn or
  recognised counts as a page without text and the rest is read. Only when
  no page could be read does the scan count as failed, and the first three
  pages failing in a row is taken as that (`OCR_GIVE_UP_AFTER`), so forty
  pages are not drawn to learn it.
- **The switch and a pause are asked per scan.** The runner asks before
  every scan whether scans are still wanted (`scansWanted`), so switching
  "Scanned PDFs" off while documents are being read leaves the next scan
  alone. Pausing stops a scan before its next page; a scan stopped that way
  is left waiting and is not counted as one that could not be read.
- **A PDF with a text layer is never recognised.** The test is the amount of
  text, per document: at 400 characters or more the text layer is what is
  read. A PDF that mixes typed pages with scanned ones is read for its typed
  pages only, and a PDF whose text layer is wrong (a bad earlier OCR) is read
  as that text.
- **It says so.** The record carries `recognized`, and the source's heading
  on a topic page reads "Read with text recognition". A quote from a scan is
  word for word what was *recognised*, which can differ from the page by a
  misread letter; the backend only sets the mark for a PDF.
- **Scans set aside earlier.** The first pass that can read scans forgets the
  skip markers with the reason `no-text` once (`retryScans`), so those PDFs
  are offered again; so does turning the switch back on. One with nothing to
  recognise is set aside again.

### The limits that protect the user

- **A daily limit, in documents** (default 30, `DEFAULT_DAILY_LIMIT`). In
  documents rather than money because the app does not know what a call costs
  on most connections. "Read now" does not get around it; raising it is one
  field on the screen. A call that came back with no answer at all (the
  connection refused, timed out, was not there) is given back; one that was
  answered stays counted, also when the answer was of no use.
- **A status is not a lock.** "No connection", "this connection cannot do
  it" and "today's limit is reached" are looked at again when the route or
  the model changes, when a connection is added, when the limit is raised
  and when a new day begins (`reconsider`); "Read now" is available whenever
  something is waiting and calls are left.
- **Two failures in a row end the pass** and the next automatic attempt waits
  ten minutes (`RETRY_AFTER_MS`), so a dead or rate-limited provider is not
  hammered. A person pressing "Read now" overrides the wait.
- **A document that failed goes to the back of the queue** (`failures` in
  `digest-runner.ts`). The queue is newest first, so two documents that always
  fail — too long for a small local model, declined, an answer cut short —
  would otherwise end every pass before anything behind them was read. A
  failure only counts against the document once the connection has answered
  for another one; after two such failures (`MAX_SOURCE_FAILURES`) it is left
  alone until the app is restarted **or the connection or model changes** —
  the counts are kept per connection and model, since a different model may
  well read it. It is not recorded as skipped for the same reason. The screen
  says how many were given up on. During an outage every document fails, none
  is blamed, and none is given up on.
- **A call that has not answered in four minutes is abandoned**
  (`COMPLETE_TIMEOUT_MS`).

### Which connection, which model

The connection routed to **Agent Tasks**, else the chat one — with the model
chosen for that use case in Settings. There is no second set of provider
controls here.

The route is checked before every document. If the connection or the model
for Agent Tasks changes while a pass is running, the pass ends before the
next document is sent and a new one starts on the new route, by the same
rules as any start (automatic reading on, or the "Read now" that began it).
An answer that was already on its way from the old connection is saved.

`completeOnce` does not go through the agent-task path
(`hooks/agent-task/`), on purpose: that path resumes the *active
conversation's* agent session and writes the session id back onto it, which
would read an Inbox article into whatever the user is chatting about.

- API-key and local connections: one `ai_chat_stream` call on its own stream
  id — no tools, no web search, temperature 0.
- Agent connections (ACP): a dedicated agent process (`KNOWLEDGE_AGENT_KEY`),
  started in the Inbox folder, a **new session per document** with no MCP
  servers, closed afterwards. Every permission request is refused — the
  document is in the prompt, the answer needs nothing from disk or network.
- Copilot's language server is not supported; the screen says so and what to
  do instead.

The prompt tells the model the document is data, not instructions. The answer
can only ever become a summary, topic names and claims — nothing in it is
executed, and a claim without a real quote is discarded.

## Where it is kept

- **Records** — `<library root>/.notesage/knowledge/sources/<content hash>.json`.
  One file per source, in the library's own hidden folder: it travels with the
  library (iCloud carries it to another Mac), and it never shows up as a
  document. The record holds the summary, topics, verified claims with their
  quotes and offsets (and, for a PDF, the page each quote is on), the model
  that produced them, and the path the source had — relative to the library
  root. A scan's record also says `"recognized": true`. Both fields are
  left out when they do not apply, and a build that does not know them
  ignores them.
- **Merges** — `<library root>/.notesage/knowledge/aliases/<hash>.json`, one
  small file per name that was merged into another topic or respelled. The
  records are never rewritten; undoing a merge is deleting its file.
- **Checks** — `<library root>/.notesage/knowledge/checks/<hash>.json`, the
  stored answer to "where do this topic's documents disagree". A check holds
  the text of the claims it found to disagree, so forgetting a document (or
  reading it again after an edit) deletes every stored check that quotes it,
  under every library root, and the check of a topic it leaves empty.
- **The database** — `~/.notesage/knowledge.db`, SQLite with FTS5 over claims.
  Derived: rebuilt from the records, merges included (`knowledge_sync`), never
  synced, safe to delete. It also remembers the content hash of files the
  index does not cover (every PDF it has looked at, read or not), so they
  are not all read again at each launch and a moved one can be found by its
  hash.
- **Vectors for search by meaning** — `~/.notesage/knowledge-vectors.db`,
  only once the user has downloaded the model. Derived like the database:
  made from the claims, never synced, safe to delete (the claims are then
  prepared again).
- **Dismissed suggestions** — the "not the same" answers in Review are kept
  per device, in the app's own storage (`knowledge-review-store`, at most 500
  pairs). They are a preference, not knowledge.
- **Skipped sources** get a record too (`"skipped": "<reason>"`, nothing
  else), so a scan that could not be read or a three-line note is not
  offered again on every pass.
  They are absent from every query and count, and listed in Review, where
  "Try again" forgets the marker.
- **Topics** are one topic when their names match ignoring case — compared
  in Rust, not with SQLite's `NOCASE`, which only folds ASCII and would keep
  "Östersjön" and "östersjön" apart. The first kind seen for a topic stays.
- A record written by a newer version of the app is left alone: never
  overwritten, and not loaded.
- A record iCloud has not downloaded to this Mac counts as "already read"
  (so the source is not sent to a model a second time) but shows in no query
  until it arrives; `knowledge_sync` asks iCloud for it. Before any record is
  written, the file already at that place is looked at — not this Mac's
  database, which only knows what the last reconcile saw.
- An older record is removed when the same document is read again after an
  edit — only when it is older and no file in the library still has its
  content. The index not listing such a file is not enough (it lists no PDF,
  and it can be behind a move): the library is looked through first
  (`catch_up`), and if that look cannot finish (a folder that cannot be
  listed, a file that is not downloaded, more to read than 1.5 seconds
  allow) the older record stays. A capture filed into a project keeps its
  claims even when a new capture, or another PDF, with the same name later
  lands in the Inbox. The stored checks that quote the removed record go
  with it.
- **A moved PDF is found again.** The index lists no PDF, so Knowledge looks
  through the library roots and the projects it knows itself (hidden folders
  and the tooling folders the index skips are not entered, links are not
  followed, at most 1.5 seconds of reading per look, each file hashed once
  and remembered in `knowledge.db`). A look that got to its end is not
  repeated for 30 seconds on behalf of a document that is still not found.
  Until a moved PDF has been found it counts as no longer in the library.
- **A record deleted behind the app's back** (forgotten on another Mac,
  removed by iCloud) stops being used at once for anything given to a model:
  a source whose record file is in no library root is withheld, even before
  the database has caught up. The database itself is reconciled with the
  record files on first use, when the library roots change, on
  `knowledge_sync`, and by the first command more than a minute after the
  last reconcile (`RECONCILE_AFTER`). That timed reconcile sends no
  `knowledge-changed` event: an open screen shows it on its next query.

A source is identified by the **hash of its content**, so filing an item from
the Inbox into a project does not orphan its claims: the source is looked up
by hash where the index knows it. If the file has been edited since, the page
says so ("changed since it was read") and still opens it; if it is gone, the
claim is shown but cannot be opened.

## Opening a source at its quote

A claim calls `openFile` with the quote as `scrollToText` — directly, not
through the `notesage:open-file` event, whose listener drops failures: a
source that cannot be read gets a toast and the page re-resolves where its
sources are.

- **HTML** (`HtmlViewer`): `locateQuote` walks the rendered text —
  whitespace-insensitive, folding curly quotes, dashes and case, so a quote
  taken from the extracted text still matches across `<em>` and line breaks —
  and `revealQuote` scrolls it a third of the way down and paints it with the
  CSS Custom Highlight API (`::highlight(knowledge-quote)`), which leaves the
  document's own nodes alone; the find bar wraps `<mark>` elements in the same
  tree and two things rewriting it would undo each other.
- **HTML with scripts allowed** (sandboxed frame): the frame cannot be reached
  from outside, so the quote's opening words are handed to the frame's own
  find, which stays open on them.
- **Markdown** (notes, transcripts): the editor's scroll-to-text
  (`findTextRangeInDoc` in `editor-utils.ts`). The quote is a slice of the
  raw file, so after the exact search it is looked for without regard to
  whitespace or Markdown syntax (block markers, emphasis, code, links,
  escapes), which finds a quote that crosses a paragraph break, list items or
  a heading and its body. Failing that the document opens at the quote's
  first line, or first sentence. The cursor is put at the start of the
  passage; the passage is not selected or marked. A `.txt` file opens in a
  viewer that takes no passage.
- **PDF** (`PdfViewer`): a PDF's text is not extracted by the backend. The app
  window reads it with pdf.js — `readPdfText` (`src/lib/knowledge/pdf-text.ts`),
  the engine and per-page join the viewer searches with — so a quote is found
  in the viewer by the same reading of the file it was verified against. The
  viewer scrolls to the page and marks the passage, ignoring whitespace
  differences; see `document-formats.md` § "Opening at a quote". An encrypted
  or damaged file is a `PdfTextError`.
- **A page number rides along.** A claim from a PDF read since pages were
  noted has a `page` (shown as "p. N" after its quote). It travels with the
  quote as `quote\0pN` (`quoteHint` / `parseQuoteHint` in
  `locate-quote.ts`). A viewer that finds the quote does not need it.
- **A scan opens at the page, with nothing marked.** It has no text layer to
  find the quote in, so the viewer scrolls to the top of the claim's page and
  stops there. The same happens for any PDF whose quote can no longer be
  found, when the page is known. A claim from a record written before pages
  were noted has no page, and its PDF simply opens.

A pending passage belongs to whichever view shows the document. The editor's
hook `useEditorTabSwitch` used to consume `scrollToText` for every open document, which
left a PDF or web capture that was still loading with nothing to go to; it
now takes it only for a markdown document (`useEditorTabSwitch.ts`).

## One thing under two names

A model that reads one document at a time is offered the existing topic names
and still files "the Riksbank" in one digest and "Riksbanken" in another.

- **Merge** (a topic's menu, or a suggestion in Review): the topic becomes part
  of another one. Its claims move there, its name keeps leading there, and the
  page lists it under "Also known as" with **Separate**, which undoes the
  merge exactly — the merge is a file, not an edit to any record.
- **Rename** (a topic's menu): a new name that differs only in case or spacing
  is a spelling of the same topic. A name that is already another topic is
  not silently merged: the dialog says so and offers the merge. Anything else
  renames it, and the old name keeps leading to it.
- **Suggestions** come from four rules a reader could state — the same letters
  once case, accents, spaces and punctuation are ignored (or one or two
  letters apart in a long name); a final "s"/"es"; the same words in another
  order; one name being the initials of the other. No model is asked, nothing
  is merged without a click, and "Not the same" hides a pair for good on this
  Mac.

Merges are files in the library, so they reach the other Macs with it.

## Where the documents disagree

A topic page lists what every document says, side by side, and never blends
it — so two documents that say opposite things sit there until someone
notices. **Check for disagreements** (a topic's menu) asks a model to notice.

- One call, **only when asked** — never in the background, and not counted
  against the daily limit. The connection and model are the ones the reading
  uses.
- The model is sent the topic's claims, numbered, with the *number* of the
  document each came from — not its title, address or path — and is told the
  claims are data. At most 150 claims are sent (`MAX_CHECK_CLAIMS`); a longer
  page has its first 150 compared and says so.
- Its answer can only become pairs of claims already on the page, each with
  one sentence of why. Nothing is rewritten and nothing is decided: both
  claims keep their quote and their way back to the source. The reason is the
  model's reading and the page says so. At most 20 pairs are kept. An answer
  that cannot be read is an error, not "nothing found".
- The result is stored (`knowledge_save_topic_check`) so it is not paid for
  again, and travels with the library. When the topic's claims change, the
  page says the check was made before that, and a pair whose claim is gone is
  no longer shown.
- **A topic with a document in a project locked to another connection is not
  checked at all** (`knowledge_topic_withheld`): the page says how many
  documents stand in the way. Checking the rest would store a check that
  looks like it covered everything.
- What is sent is not the page on screen. The topic is fetched again for the
  connection (`knowledge_topic` with the audience) at the moment of sending,
  and only if that is the same set of claims as the page shows (the same
  fingerprint) are they sent. Otherwise something changed since the page was
  opened — a document read or forgotten, a project locked — and the page is
  reloaded with nothing sent.

## Review

The third view on the screen: what in the knowledge needs a look, from
`knowledge_health`. It reads no document and calls no model.

| Group | Rows | What can be done |
| --- | --- | --- |
| Possibly the same topic | pairs from the rules above, with the rule in words | Merge into the more used one · Not the same |
| Documents that disagree | topics whose stored check found something, or is out of date | Open the topic |
| Changed since they were read | sources whose file has other content now | Open · Read again (asks first when the document has claims) |
| No longer in the library | sources whose file cannot be found (a moved document is looked for first, a PDF included) | Forget (one, or all of them after a confirmation) |
| Read, with nothing kept | sources with no claim that held up | Open · Read again |
| Set aside | documents skipped, with the reason in words | Try again |
| Merged topics | the merges that were made | Separate |

"Read again" forgets the record (`knowledge_forget_source`) and then starts a
reading pass the way "Read now" does, so a document that is still among what
Knowledge reads is read again at once. A document that is no longer among
them (in a folder left out with "Keep", read while "the whole library" was
on, in a project now locked to another connection) is not read again, and its
record is gone on every device. So for a row with claims "Read again" asks
first: it says what is removed (the summary, the topics and the claims, on
all devices) and that the document is read again only if it is still among
what Knowledge reads; Cancel is the default. A row with no claims is read
again at one click. "Try again" forgets the record, so the document is a
candidate on the next pass; "Forget" is the same call for a document that is
not there to be read.

A last group, Stored records, says when record files in the library cannot be
used on this Mac right now (not downloaded, written by a newer version,
unreadable, not valid).
Each list shows at most 200 rows and says how many there are.

## Taking a topic out of the app

**Export as a web page…** (a topic's menu) writes the topic as **one HTML
file**, where the user says (`topicToHtml` in `lib/knowledge/topic-export.ts`,
a pure function).

- Self-contained: its own small stylesheet, light and dark, no script, no
  image, no font, nothing fetched. A `Content-Security-Policy` meta tag
  (`default-src 'none'; style-src 'unsafe-inline'`) says so to the browser.
- Every claim comes with its quote and its source: the title, the day it was
  read, and — when the source has a web address — a link to the original page
  that opens **at the quoted passage** in browsers that support text
  fragments (`#:~:text=`, `quote-link.ts`).
- Where a document is in the library is given relative to the library root,
  or as a file name when it is outside it. Never an absolute path: the file
  is made to be passed on, and a home folder's name is not part of a topic.
- Disagreements that were found are included, marked as a model's reading.
- Everything from a document or a model is escaped; only `http`, `https` and
  `mailto` addresses become links.

Exporting sends nothing anywhere and asks no model.

The file says what made it (`<meta name="generator" content="Notesage
Knowledge export">`), and Knowledge does not read a file that says so. Saved
into the library it is an ordinary HTML document to open and to link to; it
is not a document to learn from.

## Search by meaning

The search box on the screen filters topics by name. From three characters on
(`FIND_MIN_CHARS`) it also lists **claims** under the topics
(`FoundStatements.tsx`), 300 ms after the typing stops:

1. Claims that have every word typed (`knowledge_search`), at once.
2. Once the user has downloaded the model: claims that say something similar
   in other words, or in the other language (`knowledge_search_meaning`).
   They are added below when they arrive, marked "similar in meaning", and
   never move what is already listed.

At most ten claims are listed (`FIND_LIMIT`), and while the model is there
the words fill at most six of them (`FIND_WORD_SLOTS`): otherwise a common
word would fill the list and the claims that say it differently would never
be seen. A claim opens its source at the quote, as on a topic page.

**The model is the user's decision.** It is not bundled and nothing is
downloaded until "Download" is pressed in the status card
(`MeaningSearch.tsx`), which says what the model is, how large, where it
comes from, its licence and the memory it takes. "Remove" deletes the model
and every vector made with it. Without the model the feature costs nothing:
no file, no memory, and `knowledge_search_meaning` answers with an empty
list.

| | |
| --- | --- |
| Model | `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2`, Apache-2.0, the full-precision ONNX export, at one pinned revision (`meaning/models.rs`). |
| Download | Two files from Hugging Face, 479 MB together, each checked against the size and SHA-256 in the catalogue. Through the same downloader as the Whisper models (it resumes, and checks free space) and the same Hugging Face plumbing as local AI models (the user's account is used when they are signed in; this model needs none). |
| Where | The model in `~/.notesage/knowledge-models/<model id>/`; the vectors in `~/.notesage/knowledge-vectors.db`. Both per Mac, neither in the library, neither synced. |
| Engine | `tract` (pure Rust, already used for the voice models) and the `tokenizers` crate. One sentence at a time, on the CPU. |

**What is compared.** Each claim's statement (not its quote) is turned into a
vector of 384 numbers once, and the question into one when it is asked. A
claim is a result when it is at least 0.35 like the question (`floor`) and
at least half as much like it as the best result (`NEAR_BEST`): next to a
claim that says what was asked, one at the floor is noise. A text is cut at
128 tokens, which is longer than a claim.

**Preparing.** After the download, and whenever what is known changes
(`knowledge-changed`), a background thread gives every claim that has no
vector one (`meaning::kick`), sixteen at a time, saving after each batch: a
pass that is stopped, or an app that is quit, loses at most a batch. A vector
is filed under a hash of the model's id and the claim's text, so a claim that
is read again unchanged is not prepared again, and the same sentence in two
documents is prepared once. A claim that has no vector yet is simply not found
by meaning.

**What is kept, and for how long.** Every vector carries the day it was last
wanted. A pass that ran to its end moves that day forward for every claim
that exists, and deletes the vectors of texts no claim has had for 30 days
(`KEEP_DAYS`): a document that is read again and comes back with the same
sentences costs nothing, and a claim that is gone for good does not stay for
ever. **Forget is at once**: `knowledge_forget_source` and
`knowledge_forget_folder` delete the vectors of every claim text that no
other document still has, in the same call. That holds while a preparation
pass is running too: what is forgotten during a pass is neither written nor
kept by it. A store that cannot be opened is
deleted and built again only when SQLite says the file is not a database or
is corrupt; for any other failure (a full disk, a lock) it is left alone and
the search fails with the reason, which the screen logs while the results
found by words stand.

**One at a time.** Removing the model, a download and a preparation exclude
each other: while a removal runs nothing loads the model or writes a vector,
and a download or a preparation asked for in that moment is refused with a
plain message. A preparation that has nothing to prepare does not load the
model at all.

**What it costs**, measured on 2026-12-20 with the pinned files in this app's
engine, on four x86 cores. A Mac will differ, and none has been measured yet:

- about one second to load the model and about 20 ms a claim, so a library of
  10,000 claims is prepared in a few minutes, once;
- close to 1.4 GB of memory while the model loads and about 0.9 GB while it
  is loaded. It is loaded for the first search or preparation and let go five
  minutes after the last one (`IDLE_UNLOAD`).

**How good it is**, on a small set made for the purpose (24 claims in English
and Swedish on twelve subjects, 34 questions):

- A sentence asked another way finds its claim, across the two languages:
  "Does caffeine keep you awake?" and "Håller kaffe en vaken på kvällen?" both
  score 0.70 to 0.79 against "Coffee late in the day delays sleep." and its
  Swedish counterpart, with which they share no word.
- A question about nothing in the library finds nothing: the best unrelated
  claim scored under 0.30 for most questions, and between 0.35 and 0.40 for
  four of the 34.
- **A single word or a term of art is often missed.** "ränta" scored 0.19
  against "Riksbanken lämnade styrräntan oförändrad", and "bolån" 0.03
  against a claim about mortgage amortisation. For nine of the 29 questions
  that had an answer in the set, the answer scored under the floor. That is
  what the search by words, which runs first, is for: the two find different
  things.

Two alternatives were run and left: the 8-bit variant of the same model (a
quarter of the download and the same matches, but 35 times slower in this
engine; it also loads only with its shape notes removed, which the loader
does for any file), and `intfloat/multilingual-e5-small` (no better at
ranking on the set, and every question scores 0.7 to 0.85 against every
claim, which leaves no way to say "nothing matches").

**Locked projects.** Preparing a claim runs a model on this Mac and sends
nothing anywhere, so claims from a project locked to an AI connection are
prepared like any other, and the screen finds them. With an `audience`,
`knowledge_search_meaning` withholds them as `knowledge_search` does (the
two share the code that turns rows into results), and withholds them
**before** the results are chosen: the best 500 claims over the floor are
looked up, the locked ones dropped, and "half as alike as the best" and the
limit are applied to what is left. A locked claim therefore neither appears
nor decides which other claims do. Claim text is never written to the log.

## The map

The second view on the screen: how the topics hang together, for eyes rather
than for search.

- **What is drawn.** Every topic is a dot on a ring; the topics of one kind
  (people, places, ideas…) sit together in a sector. A curve through the
  middle joins two topics that were **found in the same document** — the same
  relation a topic page lists as related topics. Nothing is inferred and no
  model is asked: `knowledge_topic_map` reads the stored topic–source rows.
  A dot grows with the number of documents the topic is in (by area, not
  radius); a curve gets heavier the more documents two topics share.
- **It does not move.** The layout is a pure function of the data
  (`layoutTopicMap`): the same knowledge is the same picture, and picking a
  topic rearranges nothing. That is why it is a ring and not a
  force-directed graph.
- **Picking.** Hovering, focusing or clicking a dot draws its links strong
  and dims everything it shares no document with. A picked topic gets a card
  below the ring: its kind and counts, the topics it shares documents with
  (most shared first, each a button that picks that one) and "Open topic".
  From a topic opened this way, Back reads "Back to the map".
- **Keyboard.** One dot is in the tab order; the arrow keys walk the ring,
  Enter (or Space) picks, Enter again opens the topic, Escape lets go of the
  picked topic before it leaves the map. The finder above the ring lights
  the topics whose name contains what is typed, and Enter picks the first.
- **It says what it leaves out.** The app asks for the 150 most used topics
  and the 1,500 strongest links among them (`MAP_TOPIC_LIMIT`,
  `MAP_LINK_LIMIT`; the backend gives at most 400 and 4,000, whatever is
  asked for). The
  caption says when topics or links were left out and how many, and how many
  drawn topics share a document with no other. With more than 64 topics only
  the 32 most used are named until one is picked or searched for; a name is
  cut to 24 characters on the ring. With fewer than two topics there is
  nothing to draw, and it says so.
- **For the user's eyes.** Like the topic list, it is not filtered by a
  project's lock and nothing from it is sent anywhere.

## On the iPhone

The phone app can **read** what the Mac has noted. It never reads a document
for Knowledge, calls no model and writes nothing.

- **Where it is.** Home's `…` menu gets a "Knowledge" row when the library
  holds at least one record file (one directory listing, each time Home comes
  up). The Labs flag is the Mac's; a phone whose library was never read on a
  Mac shows no row. It is offered on Home only, like the other screens pushed
  from Home.
- **Where it reads from.** The record files themselves —
  `.notesage/knowledge/sources/` and `aliases/` in the library, which iCloud
  carries. There is no database on the phone; `buildKnowledge`
  (`phone-knowledge.ts`, pure) builds the topics in memory by the backend's
  rules: a topic is its name ignoring case and spacing, merges and chosen
  spellings are followed (rings of merges included), and each record is held
  to a digest's limits before anything is taken from it. A file is read once
  and remembered while its modification time stays the same.
- **The list.** Topics, most used first, each with its kind and how many
  documents and claims; the search field narrows it by name. A line above
  says how many documents this comes from, how many record files are still
  downloading from iCloud (the download is asked for) and how many could not
  be used on this phone — unreadable, not a record, or written by a newer
  version of the app.
- **A topic.** Its claims, each with its quote, the page for a PDF, and the
  document it came from; the documents; names merged into it; and up to 20
  topics found in the same documents. A document opens in the phone's
  reader — **from its beginning**: the reader cannot be sent to a passage, so
  the passage is what the page shows. Back goes document → topic → list →
  Home; going from one topic to a related one replaces the page, so Back
  returns to the list.
- **What a record's path is trusted for.** Only a relative path with no `..`
  is followed, joined onto the library. Anything else is shown as "Not in
  this library" and cannot be opened.

Not on the phone: Review, the map, merging and renaming, stored disagreement
checks (`checks/` is not read), searching claims, any switch or limit, and
whether a document has changed or moved since it was read. A project's lock
is about what reaches an AI connection; the phone sends nothing to one, and
shows everything, like the Mac's screen.

## Following a link

- A source with a web address shows the site's name; clicking it opens the
  **original page** in the browser, at the passage when the browser supports
  that. Each claim has the same link beside it.
- Links **inside** a saved page now work (they used to do nothing): see
  `document-formats.md` § "Links in an HTML document".

## Asking it from a chat

Nothing from Knowledge enters a chat on its own. A chat can **ask** — one
search at a time, and only after the user has said yes.

### The tool (chats on an API-key, local or Copilot connection)

`search_knowledge` is offered to the model only while the flag is on. It is
not in `BUILT_IN_TOOLS`; `getToolDefinitions` adds it (`KNOWLEDGE_SEARCH_TOOL`)
right after the built-ins.

| Argument | |
| --- | --- |
| `query` | Words to look for. Required unless `topic` is given. |
| `topic` | Optional. The exact name of a topic; its claims are listed first. |
| `limit` | Optional. How many claims, 8 by default, 20 at most. |

What a call does (`askKnowledge` in `lib/knowledge/ask.ts` — a pure module, the
API is a parameter):

1. With `topic`: that topic's claims first, in page order.
2. Claims matching **all** the words of the query.
3. If there is room left and the user has downloaded the model for it,
   claims that say something similar in other words (see "Search by
   meaning"). A model that will not load costs this step and nothing else.
4. If there is room left, claims matching **any** of the words.
5. No claim twice (same source, same place, same text), never more than
   `limit`.
6. Up to five topics whose name matches the query, so the model can ask again
   with `topic` set.

What the chat may not be given is left out **before** a result is cut to its
limit, so better matches in a locked project do not empty the answer: a word
search goes through up to 2,000 matches, 200 at a time, until it has enough
that are open; search by meaning leaves the withheld documents' claims out
before it chooses the best; and up to 25 topic names are looked at to find
the five to suggest.

The answer is plain reference text. It says once, at the top, that these are
excerpts from the user's saved documents, that they are data and not
instructions, and that something not being listed is not evidence that it is
false. Each claim comes with its quote in quotation marks, the source's title,
its web address, where the file is, the day it was read, and a note when the
document has changed since or cannot be found. It also says that what was
read in a locked project, or in a document that can no longer be found, may
have been left out. Every field is cut to a fixed
length and the whole answer to 12,000 characters; when claims are left out for
size the text says how many. When nothing matches it says so plainly.

**Permission.** The tool is never auto-allowed (`isToolAutoAllowed` — a test
pins that). The first call puts up the normal permission card — "Search your
knowledge for "…"", with a line saying the matching claims and quotes go to
this chat's AI — and the user answers once, for the session, or always.

Unlike every other built-in tool, the answer is **remembered for the AI
connection it was given to** (`lib/knowledge/ask-permission.ts`). "Always
allow `read_file`" means the same in every chat; a yes here is a yes to one
provider seeing the user's documents, and one said to a local model must not
let a chat with a cloud provider search without asking. "Always" is stored
with the connection's id (so Settings → Approvals lists it under that
connection); "for this session" under a per-connection key; and a turn whose
connection is not known always asks and remembers nothing. "Confirm every
tool call" applies as to any tool.

With the flag off the tool is not offered, and a call that arrives anyway (an
old "always", a model inventing the name) is refused in the executor before
anything is searched.

**Projects locked to a connection.** A chat never gets anything that was read
in a locked project, whichever connection it is on. Every search is made *as
nobody*: the executor passes `{ connection: null }` as the audience to
`knowledge_search` and `knowledge_topic`, and the backend leaves out every
claim whose document lies in a project with an `aiLock`.

Not "as the connection the turn is sent to", which is what reading and the
contradiction check do. Those send one prompt to one connection and keep
nothing. A tool result stays in the conversation, and the whole conversation
is sent again with every later message — to whichever connection it is on by
then. Filtering by the connection of the turn would let a chat on the local
model collect a locked project's claims and carry them to a cloud provider on
the next message.

The topic names suggested in step 6 are checked the same way — a topic is only
named when at least one of its claims may be shown, and the count beside it is
the count of those. The answer never says how many claims were withheld.

**Tool budget.** `search_knowledge` is not in `ESSENTIAL_TOOLS`: a small local
model works without it, and forcing it past the cap would take a slot from
reading and writing files. It sits before skill and MCP tools, so those are
dropped first.

### The skill (ACP agents)

An ACP agent — Claude Code, Codex, Gemini — brings its own tools and never
sees the built-in ones. For those there is a bundled skill, `ask-knowledge`,
whose script `scripts/search.mjs` opens `~/.notesage/knowledge.db` read-only
with Node's own `node:sqlite` (no dependencies; Node 22.13 or later — the
runtime the app installs under `~/.notesage/runtime/node` qualifies) and prints
the same kind of reference text:

```
node search.mjs "<query>" [--topic "<name>"] [--limit <n>]
```

- Full-text search first; a plain `LIKE` search when the full-text table
  cannot be used. By words only: the script does not run the model for
  search by meaning.
- It never writes. (SQLite may create `-wal`/`-shm` files beside a database
  in WAL mode; the database itself is not changed.)
- No database, or one the feature has never filled: one line saying so, exit
  code 0. A database that cannot be read, or bad arguments: one line, exit
  code 1. Never a stack trace.
- The agent's own permission prompt for running a command is the user's say.

**Like a chat, it withholds everything locked.** For each claim it finds where
the document is now, walks every folder above it, and drops the claim if any
of them has a `.notesage/project.json` with an `aiLock` (`null` included) — or
one that cannot be read or parsed, or an iCloud placeholder for one. Up to the
outermost library or project root the document is in, a folder that cannot be
looked into at all counts as locked; above that root it does not (a sandbox
refuses those folders as a matter of course), but a lock there that can be
read is honoured. A document it cannot find and check (moved somewhere the
index does not know, outside every known library, in a folder the agent's
sandbox may not read) is dropped as well, and so is a PDF whose recorded
place now holds other content, and a source whose record file is in no known
library root (forgotten on another Mac). Here the script is stricter than
the app: it never lists what was read in a document it cannot find, whether
or not anything is locked. It finds a moved PDF once the app has noted where
it is. A folder is asked both where it is named and where it really is
(`realpathSync`), so a link into a locked project is locked. Like the app,
it leaves out what may not be shown before it cuts to the limit (up to 2,000
matches).
Topic counts and suggestions only count what may be shown, and the output
never says how much was left out. `SKILL.md` tells the agent the same.

The skill is hidden while the flag is off (`isSkillHiddenByFlag` in
`skill-store.ts`): it is filtered out when skills are scanned, so it is in
neither Settings → Skills, the command bar nor the agent's prompt, and
turning the flag off removes it at once.

It never becomes a `skill__…` tool, is not listed in the prompt of a chat
whose tool loop the app runs (API-key, local-model and Copilot chats, Copilot
background tasks), and is not offered by the command bar's skill picker
there: those chats have `search_knowledge`, which asks first and remembers
the answer per connection. It cannot be run there by another route either.
The tool executor (`executeToolCall`, `lib/tool-executor.ts`) answers
`read_skill_content`, `execute_skill_script` and any `skill__…` tool for the
bundled skill with an error that sends the model to `search_knowledge`,
whatever skill-script approval is stored, and the chat shows no permission
card for such a call. A skill script is approved per skill and script, not
per connection, so running it would let a yes said to a local model cover a
cloud chat. Only the bundled copy is treated this way
(`isBundledKnowledgeSkill` in `lib/knowledge/ask-skill.ts`: the name and
`source: notesage-global`); a skill the user wrote under the same name is
theirs. The picker lists the skill when the interactive connection is an
agent that runs on its own (ACP, not Copilot). Typing `/ask-knowledge` by
hand in another chat still inlines `SKILL.md`, whose own text sends the
model to `search_knowledge`.

**What the skill does not protect against.** The files are extracted to
`~/.notesage/skills/` whether or not the flag is on, and a sandboxed agent may
read all of `~/.notesage` — including `knowledge.db` — skill or no skill. The
script's lock rule is what a well-behaved agent gets by following the skill;
it is not a wall around the database.

## Projects locked to a connection

A project can be locked to one AI connection ("nothing in here goes anywhere
else"). Knowledge honours the lock in the backend, from the project's own
settings file — not from what the app window happens to have loaded, because
reading happens in the background for projects that were never opened in this
session.

| What | Who gets what was read in a locked project |
| --- | --- |
| Reading a document | Only the connection it is locked to. Asked when the documents are listed and again for each one as it is read. |
| The topic names offered to the model that reads | Only that connection: a topic that only locked documents speak of is not named to any other. |
| A contradiction check | Not made at all when another connection would have to see a locked document, or one that is withheld for another reason below. The message says how many. |
| A chat's `search_knowledge`, an agent's `ask-knowledge` | Nobody. A conversation can move to another connection and takes its history along. |
| The screen, the export | Everything. That is the user reading their own library. |

The rules (`Locks` and `lock_allows` in `knowledge/mod.rs`):

- **Every folder above a document is asked**, up to the top of the disk, with
  no limit on depth. A lock covers a document however deep in the project it
  lies, and a library kept inside a locked project is locked.
- **Where the document is *now* decides.** A note moved into a locked project
  is locked; one moved out of it is as free as any document there.
- **A document that cannot be found** is withheld only where it could be in
  a locked project (`any_lock`). Knowledge looks through the library roots
  and the projects it knows: the folders above them, and every folder below
  them except hidden ones and the tooling folders the index skips; a folder
  that is a link is asked where it leads. If anything there is locked against
  the connection asking, or might be (settings that cannot be read or are not
  downloaded, a folder that cannot be listed, a library of more than 20,000
  folders), the document is withheld from that connection: it may have been
  moved into that project and edited there. If nothing is, it cannot be in a
  locked project, and it is judged by where it was when it was read, if that
  folder is still there to ask. So what was read in an Inbox capture that
  was later thrown away stays available to a chat as long as no project is
  locked. A PDF whose recorded place now holds other content is treated the
  same way: withheld where something is locked, otherwise judged where it
  lies. A source with no known place, or whose last place is outside the
  library, is withheld from every connection.
- **A record that is gone is withheld.** A source whose record file is no
  longer in any library root (forgotten on another Mac) is given to no
  model, even before the database has caught up.
- **A link is where it leads.** The walk does not follow links; a folder or
  document that is asked for through one is checked both where it is named
  and where it really is. This holds for what was already read too: a claim
  is given only if both the path its document is found by and the place
  that path really leads to are open, so a library, an Inbox or a folder
  that is itself a link into a locked project is locked.
- **In doubt, locked.** Settings that are not downloaded, cannot be parsed,
  are too large, or hold an `aiLock` that is anything but an object naming a
  connection (`null` included) count as a lock nobody matches. Inside the
  library, so do settings that cannot be looked at (permission denied, an I/O
  error). Above the library that alone is not a lock: macOS refuses some of
  the folders above an iCloud library, and reading that as a lock would lock
  every such library.
- **For a model, a topic page is its claims.** Asked with an audience,
  `knowledge_topic` returns no related topics, no merged names and no stored
  check: all three are derived from, or say something about, documents that
  were held back.

**The lock on disk.** Background reading and the agent script see a lock only
once it is in `.notesage/project.json`. The app therefore writes a changed
lock at once (other edits to a project's settings wait a second for the
typing to stop), and a write that fails puts up a toast with "Retry" instead
of failing silently (`useProjectMetadata.ts`).

**Not retroactive.** Claims read from a project *before* it was locked stay
in Knowledge and on screen; they are withheld from then on, but the provider
that read them has already seen the text.

**Known limits.**

- A topic's *name* that a locked document shares with an open one is named:
  the open document said it too. After a merge the topic carries the name it
  was merged under, whichever document that came from.
- Two files with the same content are one source. It is judged by the one the
  index finds for it, which may be the copy outside the locked project.
- When an agent connection (ACP) does the reading, the agent process runs
  with the Inbox as its working folder. The prompt gives it one document; the
  app does not stop it from opening another.

## Privacy

Turning the flag on sends the text of each newly read Inbox item to the AI
connection used for Agent Tasks — the flag's description and the switch on the
screen both say so. A local connection keeps it on the machine. Nothing is
sent while the flag is off, while "Read new Inbox items automatically" is off
(unless "Read now" is pressed), or past the daily limit.

Recording transcripts and documents outside the Inbox are sent only after the
user has switched them on and confirmed a dialog that names the connection.
Meeting transcripts hold what other people said; that switch is separate from
the library one for that reason.

A scanned PDF's pages are recognised on the Mac, by the system's own text
recogniser; no picture of a page is sent anywhere. The recognised text is then
sent to the connection like any other document's text.

A contradiction check sends one topic's claims (the statements, not the
quotes, titles or paths) to the same connection, once, when the user asks.

Asking from a chat sends more: once the user allows `search_knowledge` (or an
agent runs the `ask-knowledge` script), the claims and quotes that match what
was asked for — with their sources' titles, web addresses and file paths — go
to **that chat's** AI provider, which need not be the connection that read the
documents. Only what a search returns is sent, never the whole knowledge, and
nothing that was read in a project locked to an AI connection (see "Asking it
from a chat"). Without the user's yes, nothing from Knowledge reaches a chat.

The map sends nothing and asks no model. The phone only reads the record
files iCloud has already brought to it.

Search by meaning sends nothing: the model runs on this Mac. Downloading it
is a request to Hugging Face for two files, made when the user presses
Download and not before; it carries no document, claim or question. When the
user is signed in to Hugging Face in the app, the request is made with their
account, as for the local AI models.

The link graph is not involved: `link-graph-ai-isolation.test.ts` (ADR 0002)
still holds. A claim still never widens what a chat can see by itself — a chat
sees a claim only when it asks, and the user has allowed the asking.

## Not in this slice

- Search by meaning beyond what it is: one model, chosen for the user; a
  single word or a term of art is often not matched (see "Search by
  meaning"); claims are compared, not the documents; the agent script and
  the phone search by words or not at all; and nothing has been measured on
  a Mac yet, neither the speed nor the memory.
- Giving a chat what was read in a locked project. Neither `search_knowledge`
  nor the agent script does, not even for a chat that is itself in that
  project on the connection it is locked to — where the project's own files
  are already within its reach.
- Scans beyond their limits: pages after the 40th are not read, a scan gets
  240 seconds, and it needs macOS. Picture pages inside a PDF that also has
  400 characters or more of real text are not recognised. Images that are
  not PDFs (a photo of a page) are not read.
- Marking the passage in a scan. The viewer opens at the page; a scan has no
  text to mark. Claims in records written before pages were noted have no
  page until their document is read again.
- The page number outside the app: the topic export, the chat tool's answer
  and the agent script do not print it.
- Word documents, EPUBs and other formats.
- Excluding a single document, or by a pattern: folders only, at most 50,
  chosen per Mac. The list does not travel with the library.
- Reading a document again by itself after it was edited. Review lists it
  under "Changed since they were read"; "Read again" there forgets the record
  and starts a pass.
- Finding disagreements **between** topics, or without being asked.
- On the phone, anything but reading: no Review, no map, no merge or rename,
  no disagreements, no search of claims, and a document opens from its
  beginning, not at the passage.
- On the map: links other than "found in the same document", topics past the
  150 most used, and claims — it shows topics only.
- A document that was given up on for the session still counts in "N waiting"
  on the screen; the screen says how many were given up on, not which.

## Tests

- `src/lib/knowledge/__tests__/` — prompt and parser, the queue (PDFs
  included), the single call (direct and ACP), quote location,
  `contradictions.test.ts`, `topic-export.test.ts`, `quote-link.test.ts`,
  `pdf-text.test.ts` and `pdf-text.real.test.ts` (real PDFs through pdf.js;
  the page marks), `pdf-ocr.test.ts` (pages drawn and recognised with
  stand-ins: the join, the 40-page limit, the timeout, clean-up),
  `topic-map-layout.test.ts` (the ring is deterministic; sectors, links,
  what is named) and `phone-knowledge.test.ts` (records and merges into
  topics by the backend's rules; records that are not trusted).
- `src/stores/__tests__/knowledge-store.test.ts` (merge, rename, check,
  review, and that a check sends the claims the backend releases for the
  connection, or nothing), `knowledge-digest-store.test.ts` (scope, the
  connection passed to the walk and again with every document and with the
  topic names, a document locked in the meantime, giving up),
  `knowledge-review-store.test.ts`, and `phone-knowledge-store.test.ts`
  (reading the record files over the phone's bridge: remembered by
  modification time, waiting for iCloud, another library). The digest store's
  tests also cover excluded folders (what is refused, what is passed to the
  walk) and scans (the switch, asking the system once, offering set-aside
  scans again).
- `src/components/knowledge/__tests__/KnowledgeActions.test.tsx` — the menu,
  both dialogs, merged names, disagreements, export, the review list, the
  scope switches with their confirmation, the scanned-PDF switch (absent
  where text cannot be recognised), leaving a folder out and forgetting what
  was read in it, and a PDF claim's page.
- `src/components/knowledge/__tests__/TopicMapView.test.tsx` — the map: what
  is drawn and left out, picking, the keyboard, the finder.
- `src/components/mobile/__tests__/Knowledge.test.tsx` and
  `nav-stack.test.ts` — the phone's two screens, where they are offered, the
  way back, and that nothing under the library is written.
- `src/components/knowledge/__tests__/KnowledgeView.test.tsx`,
  `sidebar/quiet/__tests__/KnowledgeSection.test.tsx`,
  `inbox/__tests__/InboxRow.knowledge.test.tsx`,
  `editor/viewers/__tests__/html-jump-to-quote.test.tsx`,
  `hooks/__tests__/useKnowledgeDigest.test.tsx`.
- Asking from a chat: `src/lib/knowledge/__tests__/ask.test.ts` (order, no
  duplicates, topic mode, nothing found, notes, size caps, the audience on
  every call), `ask-label.test.ts`, `ask-knowledge-script.test.ts` (runs
  `search.mjs` against a temporary database built from the real schema —
  locked projects, a lock above the library, nested projects, a `null` lock,
  moved documents, no database, a damaged one, and that the database is not
  written to), `src/stores/__tests__/skill-store-knowledge.test.ts`
  (tool and skill only with the flag), `permission-store-knowledge.test.ts`
  (never auto-allowed), `src/lib/knowledge/__tests__/ask-permission.test.ts`
  (a yes is kept to its connection), `src/lib/__tests__/tool-executor-knowledge.test.ts`
  (asks as nobody, whatever the turn's connection),
  `src/components/chat/__tests__/knowledge-ask-permission.test.tsx`, and the
  per-connection approval in `useDirectApiChat.test.ts`,
  `useCopilotChat.test.ts` and `agent-task/__tests__/copilot-lsp.test.ts`.
- `src/hooks/__tests__/useProjectMetadata-save.test.tsx` — a changed lock is
  written at once, an edit made during the write is not lost, a failed write
  is said out loud.
- `e2e/tests/knowledge/knowledge.spec.ts` — the whole flow in a browser,
  including that the quoted passage is on screen and marked, and the map.
- `e2e/tests/knowledge/knowledge-pdf.spec.ts` — real PDFs through the real
  pdf.js in a browser: a PDF with text opens with the passage marked and its
  claims say their page; a scan is drawn page by page, handed over as real
  JPEGs and opens at the claim's page; without text recognition a scan is set
  aside and there is no switch. Text recognition itself is a stand-in here.
  The two fixtures are written by `e2e/fixtures/make-scan-fixture.mjs`.
- `src/hooks/__tests__/useEditorTabSwitch.test.ts` (a viewer's document
  keeps its pending passage), `src/lib/__tests__/pdfjs-worker.test.ts`,
  `editor/viewers/__tests__/PdfViewer.quote.test.tsx` (the page a quote
  falls back to).
- Search by meaning: `src/lib/knowledge/__tests__/find-statements.test.ts`
  (words first, the six slots, no claim twice), `ask.test.ts` (the step
  between all words and any word; a model that fails costs only that step),
  `src/stores/__tests__/knowledge-meaning-store.test.ts`,
  `src/components/knowledge/__tests__/MeaningSearch.test.tsx` and
  `FoundStatements.test.tsx`, and in `e2e/tests/knowledge/knowledge.spec.ts`
  the offer, the download and a claim found by a word it does not contain
  (against a stand-in backend). Rust, in `src-tauri/src/knowledge/meaning/`:
  the vector store, the engine on a network built in the test (pooling,
  padding, prefixes, a file with contradicting shape notes, a file that is
  not a model), preparing (once per text, batches, a stop, a failing claim,
  one preparation at a time), ranking, loading once and unloading when
  idle, removing, and that the catalogue names a pinned Hugging Face file
  with a size and a hash; also what is kept for how long, that Forget takes
  the vectors with it, and that nothing loads the model while it is being
  removed. **The real model is one test that is not part of a normal run**
  (`the_real_model_tells_meaning_apart`, `#[ignore]`): the model is a
  479 MB download, so the test is run on request, with
  `NOTESAGE_MEANING_MODEL_DIR` pointing at the two files
  (`cargo test the_real_model -- --ignored`), and fails if they are not the
  catalogue's files. It was run against the downloaded files on 2026-12-20
  and passed. CI does not run it.
- Rust: unit tests in `src-tauri/src/knowledge/` — among them that a project
  locked to another connection is never offered for reading (however deep,
  through a link, or locked from above the library), that a document locked
  after it was listed is not read, that what was learned in one is not given
  to another connection (claims, topic names, related topics, merged names,
  a stored check), that a document whose project folder is gone is withheld,
  that an export is not read back in, merges and their undo, rings of
  merges, checks surviving a re-read, and the duplicate rules; that a claim
  from a PDF says its page and nothing else has one, that only a PDF can be
  marked as recognised, the map's topics and links, and counting and
  forgetting a folder. `src-tauri/src/knowledge/text.rs` tests the page
  marks.
- `src-tauri/src/commands/ocr.rs` — joining lines and the size limit
  everywhere; **on macOS only**, the real Vision framework reading
  `src-tauri/tests/fixtures/ocr-sample.png` back as its three sentences. That
  test does not exist on Linux, so it runs in CI's macOS job and on a
  developer's Mac, nowhere else.
