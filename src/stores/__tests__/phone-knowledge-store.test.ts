// @vitest-environment jsdom
import "@/test/tauri-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import {
  KNOWLEDGE_ALIASES_DIR,
  KNOWLEDGE_SOURCES_DIR,
  usePhoneKnowledgeStore,
} from "@/stores/phone-knowledge-store";

const id = (letter: string) => letter.repeat(64);

function record(letter: string, topic: string, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    id: id(letter),
    path: `Inbox/${letter}.html`,
    title: `Document ${letter}`,
    kind: "html",
    digestedAt: "2026-12-01T10:00:00Z",
    topics: [{ name: topic, kind: "concept" }],
    claims: [{ text: `Claim in ${letter}`, quote: "q", start: 0, topics: [topic] }],
    ...over,
  });
}

interface Disk {
  files: Record<string, { text: string; modified: number }>;
  /** Paths whose read fails until iCloud has delivered them. */
  inCloud: Set<string>;
  reads: string[];
  downloads: string[];
}

function entry(name: string, dir: string, modified: number) {
  return { name, path: `${dir}/${name}`, is_directory: false, hidden: false, modified };
}

function mount(disk: Disk): void {
  setMockInvokeHandler("ios_list_directory", (args) => {
    const dir = (args as { relPath: string }).relPath;
    const inDir = Object.keys(disk.files).filter((path) => path.startsWith(`${dir}/`));
    if (inDir.length === 0 && dir !== KNOWLEDGE_SOURCES_DIR) throw new Error("No such folder");
    return inDir.map((path) => entry(path.slice(dir.length + 1), dir, disk.files[path].modified));
  });
  setMockInvokeHandler("ios_read_file", (args) => {
    const path = (args as { relPath: string }).relPath;
    disk.reads.push(path);
    if (disk.inCloud.has(path) || !(path in disk.files)) throw new Error("not readable");
    return disk.files[path].text;
  });
  setMockInvokeHandler("ios_ensure_downloaded", (args) => {
    const path = (args as { relPath: string }).relPath;
    disk.downloads.push(path);
    return disk.inCloud.has(path) ? "downloading" : "failed";
  });
}

const store = () => usePhoneKnowledgeStore.getState();
const sourceFile = (letter: string) => `${KNOWLEDGE_SOURCES_DIR}/${id(letter)}.json`;

describe("phone-knowledge-store", () => {
  let disk: Disk;
  beforeEach(() => {
    store().reset();
    disk = { files: {}, inCloud: new Set(), reads: [], downloads: [] };
    mount(disk);
  });

  it("knows there is nothing to show in a library the Mac never read in", async () => {
    setMockInvokeHandler("ios_list_directory", () => {
      throw new Error("No such folder");
    });
    await store().check("container:Notesage");
    expect(store().available).toBe(false);
  });

  it("knows there is something to show from one listing, without reading a record", async () => {
    disk.files[sourceFile("a")] = { text: record("a", "Solar power"), modified: 1 };
    await store().check("container:Notesage");
    expect(store().available).toBe(true);
    expect(disk.reads).toEqual([]);
  });

  it("does not take other files in the folder for records", async () => {
    disk.files[`${KNOWLEDGE_SOURCES_DIR}/notes.json`] = { text: "{}", modified: 1 };
    disk.files[`${KNOWLEDGE_SOURCES_DIR}/${id("a")}.json.tmp`] = { text: "{}", modified: 1 };
    await store().check("container:Notesage");
    expect(store().available).toBe(false);
  });

  it("reads the records and the merges and builds the topics", async () => {
    disk.files[sourceFile("a")] = { text: record("a", "The Riksbank"), modified: 1 };
    disk.files[sourceFile("b")] = { text: record("b", "Riksbanken"), modified: 1 };
    disk.files[`${KNOWLEDGE_ALIASES_DIR}/${id("c")}.json`] = {
      text: JSON.stringify({ version: 1, name: "The Riksbank", into: "Riksbanken" }),
      modified: 1,
    };

    await store().load("container:Notesage");

    expect(store().status).toBe("ready");
    expect(store().knowledge?.topics).toEqual([
      { name: "Riksbanken", kind: "concept", claimCount: 2, sourceCount: 2, lastSeen: "2026-12-01T10:00:00Z" },
    ]);
    expect(store().done).toBe(3);
    expect(store().total).toBe(3);
    expect(store().waiting).toBe(0);
    expect(store().leftOut).toBe(0);
  });

  it("works in a library where no merge was ever made", async () => {
    disk.files[sourceFile("a")] = { text: record("a", "Solar power"), modified: 1 };
    await store().load("container:Notesage");
    expect(store().status).toBe("ready");
    expect(store().knowledge?.topics.map((t) => t.name)).toEqual(["Solar power"]);
  });

  it("reads a file once, and again only when it changed", async () => {
    disk.files[sourceFile("a")] = { text: record("a", "Solar power"), modified: 1 };
    disk.files[sourceFile("b")] = { text: record("b", "Wind power"), modified: 1 };
    await store().load("container:Notesage");
    expect(disk.reads).toHaveLength(2);

    await store().load("container:Notesage");
    expect(disk.reads).toHaveLength(2);

    disk.files[sourceFile("b")] = { text: record("b", "Tidal power"), modified: 2 };
    await store().load("container:Notesage");
    expect(disk.reads).toHaveLength(3);
    expect(store().knowledge?.topics.map((t) => t.name).sort()).toEqual(["Solar power", "Tidal power"]);
  });

  it("forgets a document whose record is gone", async () => {
    disk.files[sourceFile("a")] = { text: record("a", "Solar power"), modified: 1 };
    disk.files[sourceFile("b")] = { text: record("b", "Wind power"), modified: 1 };
    await store().load("container:Notesage");
    delete disk.files[sourceFile("b")];
    await store().load("container:Notesage");
    expect(store().knowledge?.topics.map((t) => t.name)).toEqual(["Solar power"]);
  });

  it("asks iCloud for a record that is not on the phone, says so, and reads it when it has arrived", async () => {
    disk.files[sourceFile("a")] = { text: record("a", "Solar power"), modified: 1 };
    disk.files[sourceFile("b")] = { text: record("b", "Wind power"), modified: 1 };
    disk.inCloud.add(sourceFile("b"));

    await store().load("container:Notesage");

    expect(disk.downloads).toEqual([sourceFile("b")]);
    expect(store().waiting).toBe(1);
    expect(store().knowledge?.topics.map((t) => t.name)).toEqual(["Solar power"]);

    // Same modification time: a file that was waiting is tried again anyway.
    disk.inCloud.delete(sourceFile("b"));
    await store().load("container:Notesage");
    expect(store().waiting).toBe(0);
    expect(store().knowledge?.topics.map((t) => t.name).sort()).toEqual(["Solar power", "Wind power"]);
  });

  it("counts what it cannot use, and shows the rest", async () => {
    disk.files[sourceFile("a")] = { text: record("a", "Solar power"), modified: 1 };
    disk.files[sourceFile("b")] = { text: "{ broken", modified: 1 };
    disk.files[sourceFile("c")] = { text: JSON.stringify({ version: 9, id: id("c") }), modified: 1 };
    disk.files[sourceFile("d")] = { text: record("d", "x", { skipped: "no text", topics: [], claims: [] }), modified: 1 };

    await store().load("container:Notesage");

    expect(store().leftOut).toBe(2);
    expect(store().knowledge?.sources).toBe(1);
  });

  it("says so when the records cannot be listed", async () => {
    setMockInvokeHandler("ios_list_directory", () => {
      throw new Error("iCloud is unavailable");
    });
    await store().load("container:Notesage");
    expect(store().status).toBe("error");
    expect(store().error).toContain("iCloud is unavailable");
  });

  it("shows nothing of one library in another", async () => {
    disk.files[sourceFile("a")] = { text: record("a", "Solar power"), modified: 1 };
    await store().load("container:Notesage");
    expect(store().knowledge).not.toBeNull();

    const other: Disk = { files: {}, inCloud: new Set(), reads: [], downloads: [] };
    other.files[sourceFile("a")] = { text: record("a", "Wind power"), modified: 1 };
    mount(other);
    const loading = store().load("picked:Elsewhere");
    // At once, before anything of the new library is read.
    expect(store().knowledge).toBeNull();
    await loading;
    // Same file name and modification time, and still read afresh.
    expect(other.reads).toHaveLength(1);
    expect(store().knowledge?.topics.map((t) => t.name)).toEqual(["Wind power"]);
  });

  it("drops a load that a newer one overtook", async () => {
    disk.files[sourceFile("a")] = { text: record("a", "Solar power"), modified: 1 };
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = vi.fn(async () => {
      await held;
      return record("a", "Stale topic");
    });
    setMockInvokeHandler("ios_read_file", read);
    const first = store().load("container:Notesage");
    await vi.waitFor(() => expect(read).toHaveBeenCalled());

    store().reset();
    mount(disk);
    await store().load("container:Notesage");
    release?.();
    await first;

    expect(store().knowledge?.topics.map((t) => t.name)).toEqual(["Solar power"]);
  });
});
