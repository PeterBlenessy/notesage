# Knowledge is stored as claims with verified quotes, not as generated pages

What the app learns from a document is stored as **claims** — one statement,
the topics it is about, and a quote the backend has found word for word in the
source — in one JSON record per source under the library's hidden
`.notesage/knowledge/`, with a derived SQLite database (`~/.notesage/knowledge.db`)
for queries. A topic's page is assembled from those claims when it is opened;
no wiki page is ever written to disk. A claim whose quote cannot be found in
the source is not stored.

The earlier design (`docs/prds/2026-04-05-knowledge-base-synthesis.md`, after
the "LLM wiki" pattern) had a model write and maintain a folder of markdown
pages. It was never built, and the two objections that stopped it are the
reasons for this shape (Peter, 2026-12-16): a wiki's file structure becomes
the thing you navigate instead of your documents, and once prose has been
synthesised the path back to the original is gone. Markdown files in the
library make both worse, because they sit beside the real documents.

## Considered Options

- **A model-maintained folder of markdown pages** — rejected for the reasons
  above, and because a page that is rewritten on every new source cannot be
  verified: there is no mechanical check that a sentence in it is supported.
- **An embedded graph database (Relate)** — rejected for now. Its markdown
  mode imposes exactly the folder layout being avoided
  (`<Label>/<name>.md`, relationships in frontmatter, a sidecar and lock files
  in the library), it holds the whole graph in memory in one process, and
  nothing in this slice needs a traversal SQLite cannot do: "claims for a
  topic", "topics sharing a source" and full-text search are joins and FTS5.
  Revisit if multi-hop questions become the product.
- **Vector embeddings** — not needed to file claims under topics, and they add
  a model dependency on every device. Still deferred: a chat can now ask the
  knowledge (below), and it does so with the same word search (FTS5).

## Consequences

- Every claim is checkable and navigable: the quote is the evidence and the
  way back. The cost is recall — a correct statement with a paraphrased quote
  is dropped.
- A source is identified by the hash of its content, so moving or renaming a
  file keeps its claims. Editing it makes them stale, which is shown rather
  than hidden; re-reading an edited document is a later decision.
- The records are the truth and travel with the library; the database is
  disposable and rebuilt per device, like the search index and the link graph
  (ADR 0003).
- Topic identity is a case-insensitive name. Existing names are offered to
  the model for reuse. Amended 2026-12: two names for one thing are merged by
  a person, and a merge is a small file beside the records (an alias), never
  an edit to them — so the records stay what was verified, the merge travels
  with the library, and undoing it is deleting the file. Suggestions come
  from plain string rules; no model decides that two topics are one.
- Sources are still never blended. Amended 2026-12: a model may be asked, for
  one topic and only by the user, which of its claims cannot both be true.
  Its answer is stored as pairs of existing claims with the model's one
  sentence of why, shown as a reading rather than a finding; it rewrites
  nothing, and both claims keep their quote.
- Amended 2026-12: a project locked to one AI connection is honoured in the
  backend, read from the project's own settings and failing closed — its
  documents are read only by that connection, and the two things made for
  one prompt to one connection (the topic names offered to the reader, a
  contradiction check) are made only from what that connection may have.
  The screen holds nothing back.
- Reading costs a model call per document, so it is capped per day and stops
  on a failing provider; see `docs/features/knowledge.md`.
- Nothing here reads the link graph, and a claim never widens what a chat can
  see (ADR 0002 stands). Amended 2026-12: a chat may *ask* — the
  `search_knowledge` tool, or the `ask-knowledge` skill for an ACP agent —
  and gets only what one search returns, only after the user has allowed it,
  and never a claim from a project locked to an AI connection, whichever
  connection the chat is on: a tool result stays in the conversation, and a
  conversation can be carried on with another connection. Nothing
  from Knowledge is put into a chat that did not ask. See
  `docs/features/knowledge.md` § "Asking it from a chat".
