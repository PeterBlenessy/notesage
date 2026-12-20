// Builds a knowledge database for tests of the `ask-knowledge` skill script,
// with the REAL schema: the SQL is cut out of `src-tauri/src/knowledge/db.rs`
// by the test and handed over in a file, so a schema change the script cannot
// read fails a test instead of a user's search.
//
// Usage: node build-knowledge-db.mjs <db path> <schema.sql path> <data.json path>
//
// data.json: {
//   sources: [{ id, root, path, title, url, digestedAt, topics: [name],
//               claims: [{ text, quote, start, topics: [name] }] }],
//   aliases: [{ name, into }],           the user's topic merges
//   fileHashes: [{ path, id }],          Knowledge's own note of where a file is
//   indexes: [{ path, files: [{ path, projectPath, hash }] }],   the app's index
//   dropFts: boolean
// }
//
// Rows are written the way `db::upsert_record` writes them. Run as its own
// process because `node:sqlite` is not something the test runner's module
// loader is asked to resolve.

import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

const [dbPath, schemaPath, dataPath] = process.argv.slice(2);
const emitWarning = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
  if (String(warning?.message ?? warning).includes("SQLite")) return;
  emitWarning.call(process, warning, ...rest);
};
const { DatabaseSync } = await import("node:sqlite");

const data = JSON.parse(readFileSync(dataPath, "utf8"));
const db = new DatabaseSync(dbPath);
db.exec("PRAGMA journal_mode = WAL");
db.exec(readFileSync(schemaPath, "utf8"));

const key = (name) => name.split(/\s+/).filter(Boolean).join(" ").toLowerCase();
const topicId = (name) => {
  db.prepare("INSERT OR IGNORE INTO topics (key, name, kind) VALUES (?, ?, 'other')").run(key(name), name);
  return db.prepare("SELECT id FROM topics WHERE key = ?").get(key(name)).id;
};

for (const source of data.sources ?? []) {
  db.prepare(
    "INSERT INTO sources (id, root, abs_path, title, url, kind, digested_at, model, summary, dropped) VALUES (?, ?, ?, ?, ?, 'html', ?, 'test / model', '', 0)",
  ).run(source.id, source.root, source.path ?? "", source.title, source.url ?? null, source.digestedAt);
  const link = (topic) =>
    db.prepare("INSERT OR IGNORE INTO source_topics (source_id, topic_id) VALUES (?, ?)").run(source.id, topic);
  for (const name of source.topics ?? []) link(topicId(name));
  (source.claims ?? []).forEach((claim, ordinal) => {
    const claimId = db
      .prepare("INSERT INTO claims (source_id, ordinal, text, quote, start) VALUES (?, ?, ?, ?, ?)")
      .run(source.id, ordinal, claim.text, claim.quote, claim.start ?? 0).lastInsertRowid;
    db.prepare("INSERT INTO claims_fts (rowid, text, quote, title) VALUES (?, ?, ?, ?)").run(
      claimId,
      claim.text,
      claim.quote,
      source.title,
    );
    for (const name of claim.topics ?? []) {
      const topic = topicId(name);
      db.prepare("INSERT OR IGNORE INTO claim_topics (claim_id, topic_id) VALUES (?, ?)").run(claimId, topic);
      link(topic);
    }
  });
}

for (const alias of data.aliases ?? []) {
  db.prepare(
    "INSERT INTO topic_aliases (id, root, file_mtime, key, name, into_key, into_name) VALUES (?, '/lib', 1, ?, ?, ?, ?)",
  ).run(`alias-${key(alias.name)}`, key(alias.name), alias.name, key(alias.into), alias.into);
}

for (const file of data.fileHashes ?? []) {
  db.prepare("INSERT INTO file_hashes (path, mtime, size, id) VALUES (?, 0, 0, ?)").run(file.path, file.id);
}

// A SQLite built without FTS5 cannot read the index at all; dropping it is
// the nearest a test can get to that with a SQLite that has it.
if (data.dropFts) db.exec("DROP TABLE claims_fts");
db.close();

// The app's document index: only the columns the script reads.
for (const index of data.indexes ?? []) {
  mkdirSync(dirname(index.path), { recursive: true });
  const indexDb = new DatabaseSync(index.path);
  indexDb.exec("CREATE TABLE files (path TEXT NOT NULL UNIQUE, project_path TEXT, content_hash TEXT NOT NULL)");
  for (const file of index.files ?? []) {
    indexDb
      .prepare("INSERT INTO files (path, project_path, content_hash) VALUES (?, ?, ?)")
      .run(file.path, file.projectPath ?? null, file.hash);
  }
  indexDb.close();
}
