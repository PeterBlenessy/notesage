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
AI connection, and what it says is filed under the topics it is about.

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
| The screen | `knowledge/KnowledgeView.tsx` | A mode of the document column, like the Inbox (`knowledge-store.open`; `QuietLayout.tsx` picks it). Two levels: topics, one topic. Esc goes up, then out. |
| A topic | `knowledge/TopicPageView.tsx` | Claims grouped under the document each came from. A claim opens the source at its quote; the heading opens the document. Related topics are the ones sharing a source. |
| Status and controls | `knowledge/DigestStatus.tsx` | What the background reading is doing, the automatic switch, the daily limit, "Read now" / "Stop". On the screen rather than in Settings because that is where "why is it not here yet?" is asked. |
| Inbox rows | `inbox/InboxRow.tsx` | Once an item is read: its summary in place of the page's own excerpt, and up to four topics, each opening Knowledge at that topic. |
| The trigger | `hooks/useKnowledgeDigest.ts` | Mounted once in `App.tsx` (not in the screen or the sidebar, which unmount). Syncs records at launch, starts a pass four seconds after the Inbox listing settles, repaints on `knowledge-changed`, retries after an outage. |
| The queue | `stores/knowledge-digest-store.ts`, `lib/knowledge/digest-runner.ts` | One document at a time. Persisted: the automatic switch, the daily limit, today's count. |
| The call | `lib/knowledge/complete.ts` | One prompt, one answer, no conversation (see below). |
| The prompt | `lib/knowledge/digest-prompt.ts` | Asks for a summary, 3–8 topics and 5–20 claims as JSON, each claim with a quote copied character for character. Parses tolerantly. |
| The jump | `lib/knowledge/locate-quote.ts`, `editor/viewers/HtmlViewer.tsx` | Finds the quote in the rendered document, scrolls to it and marks it. |
| The store | `src-tauri/src/knowledge/` | Records, the database, quote verification, source resolution. |

## Reading a document

`runDigestQueue` asks the backend for candidates (`knowledge_candidates`,
newest first: files in the Inbox with no record for their content), and for
each one:

1. `knowledge_source_text` — the text a model is shown, and the same text the
   quotes are verified against. HTML is reduced to its visible text; markdown
   loses its frontmatter. Capped at 60,000 characters (`truncated` says so).
   Other formats, and files over 64 MiB, answer `knowledge:unsupported` and
   are marked skipped; a file iCloud has evicted answers
   `knowledge:not-downloaded` and is left for the next pass.
2. A text under 400 characters is marked skipped (`too-short`) without a
   model call.
3. `completeOnce` — the prompt, with up to 200 existing topic names offered
   for reuse so "Riksbanken" does not also become "The Riksbank".
4. `parseDigestResponse` — an answer that cannot be read is retried once on a
   later pass, then the document is marked skipped.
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

### The limits that protect the user

- **A daily limit, in documents** (default 30, `DEFAULT_DAILY_LIMIT`). In
  documents rather than money because the app does not know what a call costs
  on most connections. "Read now" does not get around it; raising it is one
  field on the screen.
- **Two failures in a row end the pass** and the next automatic attempt waits
  ten minutes (`RETRY_AFTER_MS`), so a dead or rate-limited provider is not
  hammered. A person pressing "Read now" overrides the wait.
- **A document that failed goes to the back of the queue** (`failures` in
  `digest-runner.ts`). The queue is newest first, so two documents that always
  fail — too long for a small local model, declined, an answer cut short —
  would otherwise end every pass before anything behind them was read. A
  failure only counts against the document once the connection has answered
  for another one; after two such failures (`MAX_SOURCE_FAILURES`) it is left
  alone until the app is restarted. It is not recorded as skipped, because a
  different model may read it. During an outage every document fails, none is
  blamed, and none is given up on.
- **A call that has not answered in four minutes is abandoned**
  (`COMPLETE_TIMEOUT_MS`).

### Which connection, which model

The connection routed to **Agent Tasks**, else the chat one — with the model
chosen for that use case in Settings. There is no second set of provider
controls here.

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
  quotes and offsets, the model that produced them, and the path the source
  had — relative to the library root.
- **The database** — `~/.notesage/knowledge.db`, SQLite with FTS5 over claims.
  Derived: rebuilt from the records (`knowledge_sync`), never synced, safe to
  delete.
- **Skipped sources** get a record too (`"skipped": "<reason>"`, nothing
  else), so a PDF or a three-line note is not offered again on every pass.
  They are absent from every query and count.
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
  content. A capture filed into a project keeps its claims even when a new
  capture with the same name later lands in the Inbox.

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
- **Markdown**: the editor's existing scroll-to-text.

## Privacy

Turning the flag on sends the text of each newly read Inbox item to the AI
connection used for Agent Tasks — the flag's description and the switch on the
screen both say so. A local connection keeps it on the machine. Nothing is
sent while the flag is off, while "Read new Inbox items automatically" is off
(unless "Read now" is pressed), or past the daily limit.

The link graph is not involved: `link-graph-ai-isolation.test.ts` (ADR 0002)
still holds, and nothing here widens what a chat can see.

## Not in this slice

- Asking the knowledge from chat (a search tool for the agent).
- Sources other than HTML, markdown and plain text — PDFs and recording
  transcripts.
- Notes outside the Inbox as sources.
- Merging topics that are the same thing under two names, and contradictions
  between sources.
- Exporting a topic as a standalone HTML file.
- Reading on the phone.
- A document that was given up on for the session still counts in "N waiting"
  on the screen, and nothing there says which one it is — only the log does.

## Tests

- `src/lib/knowledge/__tests__/` — prompt and parser, the queue, the single
  call (direct and ACP), quote location.
- `src/stores/__tests__/knowledge-store.test.ts`,
  `knowledge-digest-store.test.ts`.
- `src/components/knowledge/__tests__/KnowledgeView.test.tsx`,
  `sidebar/quiet/__tests__/KnowledgeSection.test.tsx`,
  `inbox/__tests__/InboxRow.knowledge.test.tsx`,
  `editor/viewers/__tests__/html-jump-to-quote.test.tsx`,
  `hooks/__tests__/useKnowledgeDigest.test.tsx`.
- `e2e/tests/knowledge/knowledge.spec.ts` — the whole flow in a browser,
  including that the quoted passage is on screen and marked.
- Rust: unit tests in `src-tauri/src/knowledge/`.
