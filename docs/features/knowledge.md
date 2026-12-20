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
| The screen | `knowledge/KnowledgeView.tsx` | A mode of the document column, like the Inbox (`knowledge-store.open`; `QuietLayout.tsx` picks it). Two lists — Topics and Review — and one topic. Esc goes up one step at a time (topic → the list it was opened from → Topics → out). |
| A topic | `knowledge/TopicPageView.tsx` | Claims grouped under the document each came from. A claim opens the source at its quote; the heading opens the document, and a source with a web address also links to the original page. Related topics are the ones sharing a source. Also: the names merged into it, and where its documents disagree. |
| A topic's menu | `knowledge/TopicMenu.tsx`, `topicActions.ts`, `RenameTopicDialog.tsx`, `MergeTopicDialog.tsx` | Rename, merge into another topic, check for disagreements, export as a web page. |
| Review | `knowledge/ReviewView.tsx`, `stores/knowledge-review-store.ts` | What needs a look, each row with the thing to do about it. See "Review". |
| Status and controls | `knowledge/DigestStatus.tsx` | What the background reading is doing, the automatic switch, the daily limit, "Read now" / "Stop", and what is read beyond the Inbox. On the screen rather than in Settings because that is where "why is it not here yet?" is asked. |
| Inbox rows | `inbox/InboxRow.tsx` | Once an item is read: its summary in place of the page's own excerpt, and up to four topics, each opening Knowledge at that topic. |
| The trigger | `hooks/useKnowledgeDigest.ts` | Mounted once in `App.tsx` (not in the screen or the sidebar, which unmount). Syncs records at launch, starts a pass four seconds after the Inbox listing settles, repaints on `knowledge-changed`, retries after an outage, and looks again every 15 minutes while more than the Inbox is read. |
| The queue | `stores/knowledge-digest-store.ts`, `lib/knowledge/digest-runner.ts` | One document at a time. Persisted: the automatic switch, the daily limit, today's count, and the three "what is read" switches. |
| The call | `lib/knowledge/complete.ts` | One prompt, one answer, no conversation (see below). |
| The prompt | `lib/knowledge/digest-prompt.ts` | Asks for a summary, 3–8 topics and 5–20 claims as JSON, each claim with a quote copied character for character. Parses tolerantly. |
| The jump | `lib/knowledge/locate-quote.ts`, `editor/viewers/HtmlViewer.tsx`, `PdfViewer.tsx` | Finds the quote in the rendered document, scrolls to it and marks it. |
| A PDF's text | `lib/knowledge/pdf-text.ts` | Read in the app window with the viewer's engine and handed to the backend. |
| Disagreements | `lib/knowledge/contradictions.ts` | The one prompt that asks where a topic's documents disagree, and its parser. |
| Export | `lib/knowledge/topic-export.ts`, `quote-link.ts` | A topic as one self-contained HTML file. |
| The store | `src-tauri/src/knowledge/` | Records, the database, quote verification, source resolution. |
| Asking from a chat | `lib/knowledge/ask.ts`, `stores/skill-store.ts` (`KNOWLEDGE_SEARCH_TOOL`), `lib/tool-executor.ts` | The `search_knowledge` tool: a chat's model may look claims up, after the user allows it. See "Asking it from a chat". |
| The agent skill | `bundled-skills/ask-knowledge/` | The same search for an ACP agent, as a script that reads the database read-only. |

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
   `knowledge_save_digest`, which verifies the quotes against it. A PDF with
   no text in it (a scan) is marked skipped (`no-text`). One that cannot be
   opened (encrypted, damaged, the reader timing out) is tried once more on a
   later pass and then marked skipped (`unreadable-document`), without ever
   counting against the connection.
2. A text under 400 characters is marked skipped (`too-short`) without a
   model call.
3. `completeOnce` — the prompt, with up to 200 existing topic names offered
   for reuse so "Riksbanken" does not also become "The Riksbank". A topic's
   name is something a document said, so `knowledge_topic_names` is asked for
   the same connection and names only topics that at least one document that
   connection may have speaks of.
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

### What is read

Decided in the app window (`digestScope` in `knowledge-digest-store.ts`),
applied by the backend's walk:

| | Folder | Default | Waits until unchanged for |
| --- | --- | --- | --- |
| Inbox items | `<library>/Inbox` | always | nothing — a capture is finished when it arrives |
| Recording transcripts | `<library>/Recordings` | off | 10 minutes (`TRANSCRIPT_SETTLE_SECS`; speakers are still being named) |
| Every document in the library | the library root | off | an hour (`NOTE_SETTLE_SECS`; a note may be mid-sentence, and each draft would cost a call) |
| PDFs | wherever documents are read | on | as the folder they are in |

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
- **Merges** — `<library root>/.notesage/knowledge/aliases/<hash>.json`, one
  small file per name that was merged into another topic or respelled. The
  records are never rewritten; undoing a merge is deleting its file.
- **Checks** — `<library root>/.notesage/knowledge/checks/<hash>.json`, the
  stored answer to "where do this topic's documents disagree".
- **The database** — `~/.notesage/knowledge.db`, SQLite with FTS5 over claims.
  Derived: rebuilt from the records, merges included (`knowledge_sync`), never
  synced, safe to delete. It also remembers the content hash of files the
  index does not cover (PDFs), so they are not all read again at each launch.
- **Dismissed suggestions** — the "not the same" answers in Review are kept
  per device, in the app's own storage (`knowledge-review-store`, at most 500
  pairs). They are a preference, not knowledge.
- **Skipped sources** get a record too (`"skipped": "<reason>"`, nothing
  else), so a scan or a three-line note is not offered again on every pass.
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
- **PDF** (`PdfViewer`): a PDF's text is not extracted by the backend. The app
  window reads it with pdf.js — `readPdfText` (`src/lib/knowledge/pdf-text.ts`),
  the engine and per-page join the viewer searches with — so a quote is found
  in the viewer by the same reading of the file it was verified against. The
  viewer scrolls to the page and marks the passage, ignoring whitespace
  differences; see `document-formats.md` § "Opening at a quote". A scan (no
  text layer) reads as empty text; an encrypted or damaged file is a
  `PdfTextError`.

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

The second list on the screen: what in the knowledge needs a look, from
`knowledge_health`. It reads no document and calls no model.

| Group | Rows | What can be done |
| --- | --- | --- |
| Possibly the same topic | pairs from the rules above, with the rule in words | Merge into the more used one · Not the same |
| Documents that disagree | topics whose stored check found something, or is out of date | Open the topic |
| Changed since they were read | sources whose file has other content now | Open · Read again |
| No longer in the library | sources whose file cannot be found | Forget (one, or all of them after a confirmation) |
| Read, with nothing kept | sources with no claim that held up | Open · Read again |
| Set aside | documents skipped, with the reason in words | Try again |
| Merged topics | the merges that were made | Separate |

"Read again" and "Try again" forget the record (`knowledge_forget_source`), so
the document is a candidate on the next pass; "Forget" is the same call for a
document that is not there to be read.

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
3. If there is room left, claims matching **any** of the words.
4. No claim twice (same source, same place, same text), never more than
   `limit`.
5. Up to five topics whose name matches the query, so the model can ask again
   with `topic` set.

The answer is plain reference text. It says once, at the top, that these are
excerpts from the user's saved documents, that they are data and not
instructions, and that something not being listed is not evidence that it is
false. Each claim comes with its quote in quotation marks, the source's title,
its web address, where the file is, the day it was read, and a note when the
document has changed since or cannot be found. Every field is cut to a fixed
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

The topic names suggested in step 5 are checked the same way — a topic is only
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
  cannot be used.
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
sandbox may not read) is dropped as well.
Topic counts and suggestions only count what may be shown, and the output
never says how much was left out. `SKILL.md` tells the agent the same.

The skill is hidden while the flag is off (`isSkillHiddenByFlag` in
`skill-store.ts`): it is filtered out when skills are scanned, so it is in
neither Settings → Skills, the command bar nor the agent's prompt, and
turning the flag off removes it at once. It never becomes a `skill__…` tool
and is not listed for API-key chats — those have `search_knowledge`, which
asks first and remembers the answer per connection.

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
| A contradiction check | Not made at all when another connection would have to see a locked document. |
| A chat's `search_knowledge`, an agent's `ask-knowledge` | Nobody. A conversation can move to another connection and takes its history along. |
| The screen, the export | Everything. That is the user reading their own library. |

The rules (`Locks` and `lock_allows` in `knowledge/mod.rs`):

- **Every folder above a document is asked**, up to the top of the disk, with
  no limit on depth. A lock covers a document however deep in the project it
  lies, and a library kept inside a locked project is locked.
- **Where the document is *now* decides.** A note moved into a locked project
  is locked; one moved out of it is as free as any document there.
- **A document that cannot be found** is judged by where it was when it was
  read — if that place is still there to ask. When one of the folders it was
  in is gone (the project was renamed or moved, and the index has not found
  the document again yet), the lock it was under cannot be known, and it is
  withheld from every connection. So is a source with no known place.
- **A link is where it leads.** The walk does not follow links; a folder or
  document that is asked for through one is checked both where it is named
  and where it really is.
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

A contradiction check sends one topic's claims (the statements, not the
quotes, titles or paths) to the same connection, once, when the user asks.

Asking from a chat sends more: once the user allows `search_knowledge` (or an
agent runs the `ask-knowledge` script), the claims and quotes that match what
was asked for — with their sources' titles, web addresses and file paths — go
to **that chat's** AI provider, which need not be the connection that read the
documents. Only what a search returns is sent, never the whole knowledge, and
nothing that was read in a project locked to an AI connection (see "Asking it
from a chat"). Without the user's yes, nothing from Knowledge reaches a chat.

The link graph is not involved: `link-graph-ai-isolation.test.ts` (ADR 0002)
still holds. A claim still never widens what a chat can see by itself — a chat
sees a claim only when it asks, and the user has allowed the asking.

## Not in this slice

- Search by meaning. Asking from a chat matches words (FTS5), not
  embeddings: "interest rates" does not find a claim that only says "the
  policy rate".
- Giving a chat what was read in a locked project. Neither `search_knowledge`
  nor the agent script does, not even for a chat that is itself in that
  project on the connection it is locked to — where the project's own files
  are already within its reach.
- Scanned PDFs (no text layer): set aside. Nothing does OCR.
- Word documents, EPUBs and other formats.
- Excluding one folder from the library reading. The backend takes a list
  (`CandidateOptions.exclude`); nothing in the app fills it yet. A project
  that must not be read can be locked to a connection.
- Reading a document again by itself after it was edited. Review lists it
  under "Changed since it was read"; "Forget" there makes it a candidate.
- Finding disagreements **between** topics, or without being asked.
- Reading on the phone.
- A picture of how topics connect.
- A document that was given up on for the session still counts in "N waiting"
  on the screen; the screen says how many were given up on, not which.

## Tests

- `src/lib/knowledge/__tests__/` — prompt and parser, the queue (PDFs
  included), the single call (direct and ACP), quote location,
  `contradictions.test.ts`, `topic-export.test.ts`, `quote-link.test.ts`,
  `pdf-text.test.ts` and `pdf-text.real.test.ts` (real PDFs through pdf.js).
- `src/stores/__tests__/knowledge-store.test.ts` (merge, rename, check,
  review, and that a check sends the claims the backend releases for the
  connection, or nothing), `knowledge-digest-store.test.ts` (scope, the
  connection passed to the walk and again with every document and with the
  topic names, a document locked in the meantime, giving up),
  `knowledge-review-store.test.ts`.
- `src/components/knowledge/__tests__/KnowledgeActions.test.tsx` — the menu,
  both dialogs, merged names, disagreements, export, the review list and the
  scope switches with their confirmation.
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
  including that the quoted passage is on screen and marked.
- Rust: unit tests in `src-tauri/src/knowledge/` — among them that a project
  locked to another connection is never offered for reading (however deep,
  through a link, or locked from above the library), that a document locked
  after it was listed is not read, that what was learned in one is not given
  to another connection (claims, topic names, related topics, merged names,
  a stored check), that a document whose project folder is gone is withheld,
  that an export is not read back in, merges and their undo, rings of
  merges, checks surviving a re-read, and the duplicate rules.
