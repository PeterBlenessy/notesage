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
  a model dependency on every device. Deferred to when the knowledge is asked
  from chat.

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
  the model for reuse, but two names for one thing are not merged yet.
- Reading costs a model call per document, so it is capped per day and stops
  on a failing provider; see `docs/features/knowledge.md`.
- Nothing here reads the link graph, and a claim never widens what a chat can
  see (ADR 0002 stands).
