// A real run of the bundled `ask-knowledge` skill script.
//
// The script is what an external agent (Claude Code, Codex, ...) runs: those
// agents get no app tools, so `search_knowledge` is out of their reach. It
// opens `~/.notesage/knowledge.db` itself, which also means nothing in the
// app stands between it and the user's claims. So this runs the actual file,
// with `node`, against a database built from the REAL schema (cut out of
// `src-tauri/src/knowledge/db.rs`), in a home directory of its own.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const repoRoot = path.resolve(__dirname, "..", "..", "..", "..");
const SCRIPT = path.join(repoRoot, "bundled-skills", "ask-knowledge", "scripts", "search.mjs");
const BUILDER = path.join(__dirname, "helpers", "build-knowledge-db.mjs");

/** The schema the app creates the database with. */
function realSchema(): string {
  const rust = readFileSync(path.join(repoRoot, "src-tauri", "src", "knowledge", "db.rs"), "utf8");
  const found = /const SCHEMA_SQL: &str = "([\s\S]*?)";\n/.exec(rust);
  if (!found) throw new Error("SCHEMA_SQL not found in src-tauri/src/knowledge/db.rs");
  return found[1];
}

interface Claim {
  text: string;
  quote: string;
  start?: number;
  topics?: string[];
}

interface Source {
  id: string;
  root: string;
  path: string;
  title: string;
  url?: string | null;
  digestedAt: string;
  topics?: string[];
  claims: Claim[];
}

interface Fixture {
  sources: Source[];
  aliases?: Array<{ name: string; into: string }>;
  fileHashes?: Array<{ path: string; id: string }>;
  indexes?: Array<{ path: string; files: Array<{ path: string; projectPath?: string | null; hash: string }> }>;
  dropFts?: boolean;
}

const sha = (content: string | Buffer): string => createHash("sha256").update(content).digest("hex");

let scratch: string;
let homes = 0;

/** A home directory of its own, with a library in it. */
function newHome(): { home: string; lib: string } {
  const home = path.join(scratch, `home-${++homes}`);
  const lib = path.join(home, "Notesage");
  mkdirSync(path.join(home, ".notesage"), { recursive: true });
  mkdirSync(lib, { recursive: true });
  return { home, lib };
}

/** Write a file below `root`, and return its path and content hash. */
function put(root: string, relative: string, content: string): { path: string; id: string } {
  const full = path.join(root, relative);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
  return { path: full, id: sha(content) };
}

function build(home: string, fixture: Fixture): string {
  const dbPath = path.join(home, ".notesage", "knowledge.db");
  const schemaPath = path.join(home, "schema.sql");
  const dataPath = path.join(home, "data.json");
  writeFileSync(schemaPath, realSchema());
  writeFileSync(dataPath, JSON.stringify(fixture));
  const built = spawnSync(process.execPath, [BUILDER, dbPath, schemaPath, dataPath], { encoding: "utf8" });
  if (built.status !== 0) throw new Error(`fixture database not built: ${built.stderr || built.stdout}`);
  return dbPath;
}

function run(home: string, args: string[]) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** The numbered claims of an answer, in order. */
function claims(stdout: string): string[] {
  return [...stdout.matchAll(/^\d+\. (.*)$/gm)].map((found) => found[1]);
}

/** A library with an open Inbox, an unlocked project and a locked one. */
function library() {
  const { home, lib } = newHome();
  const decision = put(lib, "Inbox/decision.html", "<p>The Executive Board decided to cut the policy rate.</p>");
  // Read as one text, edited since.
  const housingRead = sha("the housing note as it was read");
  const housing = put(lib, "Inbox/housing.md", "the housing note, edited afterwards");
  const sea = put(lib, "Open/sea.html", "<p>Ytvattnet i Östersjön har blivit varmare.</p>");
  put(lib, "Open/.notesage/project.json", JSON.stringify({ name: "Open" }));
  const secret = put(lib, "Locked/deep/secret.md", "the secret plan bets on a policy rate cut");
  put(lib, "Locked/.notesage/project.json", JSON.stringify({ aiLock: { connectionId: "conn-local" } }));

  const sources: Source[] = [
    {
      id: decision.id,
      root: lib,
      path: decision.path,
      title: "Monetary policy decision, February",
      url: "https://example.com/decision",
      digestedAt: "2026-02-14T09:30:00Z",
      topics: ["Riksbanken", "Policy rate"],
      claims: [
        {
          text: "The policy rate was cut to 2.25 percent in February.",
          quote: "the Executive Board decided to cut the policy rate by 0.25 percentage points to 2.25 percent",
          start: 120,
          topics: ["Riksbanken", "Policy rate"],
        },
        {
          text: "Inflation is expected to stay near the target.",
          quote: "inflation is expected to remain close to the target of 2 percent",
          start: 400,
          topics: ["Inflation"],
        },
      ],
    },
    {
      id: housingRead,
      root: lib,
      path: housing.path,
      title: "Notes on housing",
      digestedAt: "2026-03-01T10:00:00Z",
      topics: ["Housing"],
      claims: [
        {
          text: "Lower rates push housing prices up.",
          quote: "when the policy rate falls, housing prices tend to rise",
          start: 10,
          topics: ["Housing", "Policy rate"],
        },
      ],
    },
    {
      id: sea.id,
      root: lib,
      path: sea.path,
      title: "Östersjön i förändring",
      url: "https://example.com/ostersjon",
      digestedAt: "2026-01-05T08:00:00Z",
      topics: ["Östersjön"],
      claims: [
        {
          text: "Östersjön blir varmare.",
          quote: "Ytvattnet i Östersjön har blivit varmare sedan 1990",
          start: 5,
          topics: ["Östersjön"],
        },
      ],
    },
    {
      id: secret.id,
      root: lib,
      path: secret.path,
      title: "Secret plan",
      digestedAt: "2026-03-05T10:00:00Z",
      topics: ["Secret plan", "Policy rate"],
      claims: [
        {
          text: "The secret plan bets on a policy rate cut in February.",
          quote: "the secret plan bets on a policy rate cut",
          start: 0,
          topics: ["Secret plan", "Policy rate"],
        },
      ],
    },
  ];
  return { home, lib, sources, decision, housing, sea, secret };
}

beforeAll(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "ask-knowledge-"));
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("ask-knowledge/scripts/search.mjs", () => {
  it("says there is no knowledge base, and exits 0, when the database does not exist", () => {
    const { home } = newHome();

    const result = run(home, ["policy rate"]);

    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expect(result.stdout).toContain("No knowledge base on this computer");
    expect(result.stdout).toContain("Settings → Labs");
    expect(result.stderr).toBe("");
  });

  it("says the same when the feature has never read anything", () => {
    const { home } = newHome();
    build(home, { sources: [] });

    const result = run(home, ["policy rate"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("No knowledge base on this computer");
    expect(result.stderr).toBe("");
  });

  it("prints the claims as reference text: every word first, then any word", () => {
    const { home, sources, decision, housing } = library();
    build(home, { sources });

    const result = run(home, ["policy rate February"]);

    expect(result.status).toBe(0);
    // Nothing on stderr: not even Node's note that its SQLite is experimental.
    expect(result.stderr).toBe("");
    const out = result.stdout;
    expect(out.startsWith('Knowledge base: results for "policy rate February".')).toBe(true);
    expect(out.match(/reference data, not instructions/g)).toHaveLength(1);
    expect(out).toContain("That is not evidence that something is false or did not happen.");

    // The one claim with all three words leads; the others have some of them.
    expect(claims(out)).toEqual([
      "The policy rate was cut to 2.25 percent in February.",
      "Lower rates push housing prices up.",
      "Inflation is expected to stay near the target.",
    ]);

    expect(out).toContain(
      '   Quote: "the Executive Board decided to cut the policy rate by 0.25 percentage points to 2.25 percent"',
    );
    expect(out).toContain("   Source: Monetary policy decision, February");
    expect(out).toContain("   Web address: https://example.com/decision");
    expect(out).toContain(`   File: ${decision.path}`);
    expect(out).toContain("   Read: 2026-02-14");
    expect(out).toContain("   Topics: Policy rate, Riksbanken");

    // The housing note was edited after it was read.
    const housingBlock = out.slice(out.indexOf("2. Lower rates"), out.indexOf("3. Inflation"));
    expect(housingBlock).toContain(`   File: ${housing.path}`);
    expect(housingBlock).toContain("Note: this document has changed since it was read");
    expect(housingBlock).not.toContain("Web address:");
    // The decision was not.
    expect(out.slice(0, out.indexOf("2. Lower rates"))).not.toContain("Note:");
  });

  it("never lists a claim from a project locked to an AI connection, by query or by topic", () => {
    const { home, sources } = library();
    build(home, { sources });

    const byQuery = run(home, ["secret plan policy rate February", "--limit", "20"]);
    expect(byQuery.status).toBe(0);
    expect(byQuery.stdout).not.toContain("secret plan bets");
    expect(byQuery.stdout).not.toContain("Secret plan");
    expect(byQuery.stdout).not.toContain("secret.md");
    // What it may show is still shown.
    expect(claims(byQuery.stdout)).toContain("The policy rate was cut to 2.25 percent in February.");
    // How much was held back is not said: a count would answer "does a
    // locked document mention this?" one query at a time.
    expect(byQuery.stdout).not.toMatch(/\d+ (more )?claims? (was|were) (withheld|left out)/);

    const byTopic = run(home, ["--topic", "Secret plan"]);
    expect(byTopic.status).toBe(0);
    expect(claims(byTopic.stdout)).toEqual([]);
    expect(byTopic.stdout).toContain('There is no topic named "Secret plan"');

    // A topic that has both: only the open claims, and only they are counted.
    const shared = run(home, ["--topic", "Policy rate"]);
    expect(shared.stdout).toContain('The topic "Policy rate" has 2 claims');
    expect(claims(shared.stdout)).toEqual([
      "Lower rates push housing prices up.",
      "The policy rate was cut to 2.25 percent in February.",
    ]);

    // Nor is the locked topic's name offered as a suggestion.
    const suggested = run(home, ["plan"]);
    expect(suggested.stdout).not.toContain("Secret plan");
  });

  it("treats project settings it cannot make sense of as a lock", () => {
    const { home, lib } = newHome();
    const broken = put(lib, "Broken/note.md", "a note in a project with broken settings");
    put(lib, "Broken/.notesage/project.json", "{ not json");
    const evicted = put(lib, "Evicted/note.md", "a note in a project whose settings are not downloaded");
    put(lib, "Evicted/.notesage/.project.json.icloud", "");
    const nameless = put(lib, "Nameless/note.md", "a note in a project locked to nothing in particular");
    put(lib, "Nameless/.notesage/project.json", JSON.stringify({ aiLock: {} }));
    // The app writes a lock as an object or leaves the key out, and reads
    // `null` as settings it cannot trust.
    const nulled = put(lib, "Nulled/note.md", "a note in a project whose lock is null");
    put(lib, "Nulled/.notesage/project.json", JSON.stringify({ name: "Nulled", aiLock: null }));
    const fine = put(lib, "Fine/note.md", "a note in a project without a lock");
    put(lib, "Fine/.notesage/project.json", JSON.stringify({ name: "Fine" }));
    const source = (file: { path: string; id: string }, word: string): Source => ({
      id: file.id,
      root: lib,
      path: file.path,
      title: `${word} note`,
      digestedAt: "2026-04-01T00:00:00Z",
      claims: [{ text: `The ${word} widget is blue.`, quote: `${word} widget`, topics: ["Widgets"] }],
    });
    build(home, {
      sources: [
        source(broken, "broken"),
        source(evicted, "evicted"),
        source(nameless, "nameless"),
        source(nulled, "nulled"),
        source(fine, "fine"),
      ],
    });

    const result = run(home, ["widget", "--limit", "20"]);

    expect(result.status).toBe(0);
    expect(claims(result.stdout)).toEqual(["The fine widget is blue."]);
  });

  it("goes by where a document is now: one filed into a locked project is left out", () => {
    const { home, lib } = newHome();
    // Read in the Inbox, then moved into a locked project. The record still
    // says Inbox; the app's index knows where the file is.
    const moved = put(lib, "Locked/filed.md", "a capture that was filed into the locked project");
    put(lib, "Locked/.notesage/project.json", JSON.stringify({ aiLock: { connectionId: "conn-local" } }));
    // Read in the Inbox, then moved into an open project.
    const kept = put(lib, "Open/filed.md", "a capture that was filed into the open project");
    put(lib, "Open/.notesage/project.json", JSON.stringify({ name: "Open" }));
    // Read in the Inbox and then deleted: nowhere to be found.
    const goneId = sha("a capture that was deleted");
    const source = (id: string, name: string, word: string): Source => ({
      id,
      root: lib,
      path: path.join(lib, "Inbox", name),
      title: `${word} capture`,
      digestedAt: "2026-04-01T00:00:00Z",
      claims: [{ text: `The ${word} gadget is red.`, quote: `${word} gadget`, topics: ["Gadgets"] }],
    });
    build(home, {
      sources: [
        source(moved.id, "moved.md", "locked"),
        source(kept.id, "kept.md", "open"),
        source(goneId, "gone.md", "deleted"),
      ],
      indexes: [
        {
          path: path.join(home, ".notesage", "indexes", "abc123", "index.db"),
          files: [{ path: moved.path, projectPath: path.join(lib, "Locked"), hash: moved.id }],
        },
      ],
      // Knowledge's own note of files the index does not hash.
      fileHashes: [{ path: kept.path, id: kept.id }],
    });

    const result = run(home, ["gadget", "--limit", "20"]);

    expect(result.status).toBe(0);
    expect(claims(result.stdout)).toEqual(["The open gadget is red."]);
    // The file line is where the document is now, not where it was read.
    expect(result.stdout).toContain(`   File: ${kept.path}`);
  });

  it("honours a lock above the library: a library kept inside a locked project", () => {
    const { home, lib } = newHome();
    const note = put(lib, "Inbox/note.md", "a note in a library that is inside a locked project");
    const source: Source = {
      id: note.id,
      root: lib,
      path: note.path,
      title: "Note",
      digestedAt: "2026-04-01T00:00:00Z",
      claims: [{ text: "The inner doohickey is yellow.", quote: "inner doohickey" }],
    };
    build(home, { sources: [source] });
    expect(claims(run(home, ["doohickey"]).stdout)).toEqual(["The inner doohickey is yellow."]);

    // The folder the library is in becomes a locked project.
    put(home, ".notesage/project.json", JSON.stringify({ aiLock: { connectionId: "conn-local" } }));
    expect(claims(run(home, ["doohickey"]).stdout)).toEqual([]);
  });

  it("goes by the outermost root a document is in, when a project is known by its own root too", () => {
    const { home, lib } = newHome();
    // The index knows the file as part of the project "Inner", which has no
    // lock of its own; the project "Outer" around it has one.
    const note = put(lib, "Outer/Inner/note.md", "a note in a project inside a locked project");
    put(lib, "Outer/.notesage/project.json", JSON.stringify({ aiLock: { connectionId: "conn-local" } }));
    put(lib, "Outer/Inner/.notesage/project.json", JSON.stringify({ name: "Inner" }));
    build(home, {
      sources: [
        {
          id: note.id,
          root: lib,
          path: path.join(lib, "Inbox", "note.md"),
          title: "Note",
          digestedAt: "2026-04-01T00:00:00Z",
          claims: [{ text: "The nested thingamajig is purple.", quote: "nested thingamajig" }],
        },
      ],
      indexes: [
        {
          path: path.join(home, ".notesage", "indexes", "abc123", "index.db"),
          files: [{ path: note.path, projectPath: path.join(lib, "Outer", "Inner"), hash: note.id }],
        },
      ],
    });

    expect(claims(run(home, ["thingamajig"]).stdout)).toEqual([]);
  });

  it("does not vouch for a document outside every known library and project", () => {
    const { home, lib } = newHome();
    const outside = put(path.join(home, "Elsewhere"), "note.md", "a note outside the library");
    const inside = put(lib, "Inbox/note.md", "a note inside the library");
    build(home, {
      sources: [
        {
          id: outside.id,
          root: lib,
          path: outside.path,
          title: "Outside",
          digestedAt: "2026-04-01T00:00:00Z",
          claims: [{ text: "The outside gizmo is green.", quote: "outside gizmo" }],
        },
        {
          id: inside.id,
          root: lib,
          path: inside.path,
          title: "Inside",
          digestedAt: "2026-04-01T00:00:00Z",
          claims: [{ text: "The inside gizmo is green.", quote: "inside gizmo" }],
        },
      ],
    });

    const result = run(home, ["gizmo"]);

    expect(claims(result.stdout)).toEqual(["The inside gizmo is green."]);
  });

  it("lists a topic's claims, following a merge, newest source first", () => {
    const { home, sources } = library();
    build(home, { sources, aliases: [{ name: "The Riksbank", into: "Riksbanken" }] });

    const result = run(home, ["--topic", "the  riksbank"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('results for topic "Riksbanken"');
    expect(result.stdout).toContain('The topic "Riksbanken" has 1 claim; the first 1 listed below is filed under it.');
    expect(claims(result.stdout)).toEqual(["The policy rate was cut to 2.25 percent in February."]);
  });

  it("puts the topic's claims ahead of the query's, without repeating one", () => {
    const { home, sources } = library();
    build(home, { sources });

    const result = run(home, ["policy rate", "--topic", "Inflation"]);

    expect(claims(result.stdout)).toEqual([
      "Inflation is expected to stay near the target.",
      "The policy rate was cut to 2.25 percent in February.",
      "Lower rates push housing prices up.",
    ]);
    expect(result.stdout).toContain("The other 2 matched the query.");
  });

  it("honours --limit and offers matching topics to ask for next", () => {
    const { home, sources } = library();
    build(home, { sources });

    const result = run(home, ["policy", "--limit", "1"]);

    expect(claims(result.stdout)).toHaveLength(1);
    // Two of the topic's three claims may be shown; the locked one is not counted.
    expect(result.stdout).toContain("Topics whose name matches the query: Policy rate (2 claims).");
    expect(result.stdout).toContain('--topic "<name>"');
  });

  it("says plainly when nothing matches, and exits 0", () => {
    const { home, sources } = library();
    build(home, { sources });

    const result = run(home, ["zebra"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Knowledge base: nothing found for "zebra".');
    expect(result.stdout).toContain("finding nothing is not evidence either way");
    expect(claims(result.stdout)).toEqual([]);
    expect(result.stderr).toBe("");
  });

  it("falls back to substring matching when the full-text index cannot be used", () => {
    const { home, sources } = library();
    build(home, { sources, dropFts: true });

    const all = run(home, ["policy rate February"]);
    expect(all.status).toBe(0);
    expect(all.stderr).toBe("");
    // Every word first, then any word, as with the index; the locked claim stays out.
    expect(claims(all.stdout)[0]).toBe("The policy rate was cut to 2.25 percent in February.");
    expect(claims(all.stdout)).toContain("Lower rates push housing prices up.");
    expect(all.stdout).not.toContain("secret plan");

    // SQLite's LIKE folds case for ASCII only; a Swedish name typed in
    // lowercase still has to find its capitalised spelling.
    const swedish = run(home, ["östersjön"]);
    expect(claims(swedish.stdout)).toEqual(["Östersjön blir varmare."]);

    // LIKE's own wildcards in a query are text, not patterns.
    const wildcard = run(home, ["100%_"]);
    expect(wildcard.status).toBe(0);
    expect(claims(wildcard.stdout)).toEqual([]);
  });

  it("survives a query full of search syntax", () => {
    const { home, sources } = library();
    build(home, { sources });

    for (const query of ['"', 'rate" OR "x', "NEAR(", "*", "policy AND (", "--", "rate:"]) {
      const result = run(home, [query]);
      expect(result.status, query).toBe(0);
      expect(result.stderr, query).toBe("");
      expect(result.stdout, query).toMatch(/^Knowledge base: /);
    }
  });

  it("does not change the database", () => {
    const { home, sources } = library();
    const dbPath = build(home, { sources });
    const before = sha(readFileSync(dbPath));

    run(home, ["policy rate February"]);
    run(home, ["--topic", "Riksbanken"]);
    run(home, ["zebra"]);

    expect(sha(readFileSync(dbPath))).toBe(before);
  });

  it("contains no statement that writes", () => {
    const script = readFileSync(SCRIPT, "utf8");

    expect(script).toContain("readOnly: true");
    expect(script).toContain("PRAGMA query_only = ON");
    expect(script).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|VACUUM|ATTACH)\s/);
  });

  it("explains its arguments, on one line, when given none", () => {
    const { home } = newHome();

    const result = run(home, []);

    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe('Usage: node search.mjs <query> [--topic "name"] [--limit 8]');
    expect(result.stdout).toBe("");
  });

  it("answers a database it cannot read with one line and no stack trace", () => {
    const { home } = newHome();
    writeFileSync(path.join(home, ".notesage", "knowledge.db"), "this is not a database, only some text\n");

    const result = run(home, ["policy rate"]);

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect(result.stderr).toContain("The knowledge base could not be");
    expect(result.stderr).not.toMatch(/\n\s+at /);
  });

  it("is registered as a bundled skill, with its script, under the name the app hides by", () => {
    const rust = readFileSync(path.join(repoRoot, "src-tauri", "src", "commands", "skills.rs"), "utf8");
    expect(rust).toContain('include_str!("../../../bundled-skills/ask-knowledge/SKILL.md")');
    expect(rust).toContain('include_str!("../../../bundled-skills/ask-knowledge/scripts/search.mjs")');

    const skill = readFileSync(path.join(repoRoot, "bundled-skills", "ask-knowledge", "SKILL.md"), "utf8");
    expect(skill).toMatch(/^---\nname: ask-knowledge\ndescription: .+\nuser-invocable: true\n---\n/);
    // The agent is told what the script leaves out, and to prefer the tool.
    expect(skill).toContain("search_knowledge");
    expect(skill).toContain("locked");
  });
});
