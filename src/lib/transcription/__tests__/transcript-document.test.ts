// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";

import "@/test/tauri-mock";
import { RECORDINGS_DIR, addBundle, installFakeDisk, type FakeDisk } from "@/test/fake-recordings-disk";
import { parseFrontmatter } from "@/lib/frontmatter";
import {
  recordingForDocument,
  recordingRef,
  resolveRecordingRef,
  saveTranscriptAsDocument,
} from "@/lib/transcription/transcript-document";

const LIBRARY = "/Users/peter/Notesage";
const NAME = "Recording 2026-09-05 14-02-11";
const NOTE = `---\ntype: meeting-transcript\ntitle: Weekly sync\nid: abc123\nspeakers:\n  - Anna\n---\n# Weekly sync\n\n**Anna** [00:00:00] Hello.\n`;

let disk: FakeDisk;
beforeEach(() => {
  disk = installFakeDisk();
});

describe("recordingRef / resolveRecordingRef", () => {
  it("is relative to the library for a recording inside it, and resolves back", () => {
    const dir = `${RECORDINGS_DIR}/${NAME}`;
    const ref = recordingRef(dir, LIBRARY);
    expect(ref).toBe(`Recordings/${NAME}`);
    expect(resolveRecordingRef(ref, LIBRARY)).toBe(dir);
    // The same library reached under another path, as on a second Mac.
    expect(resolveRecordingRef(ref, "/Users/anna/Library/Mobile Documents/x/Notesage")).toBe(
      `/Users/anna/Library/Mobile Documents/x/Notesage/Recordings/${NAME}`,
    );
  });

  it("is the full path for a recording outside the library", () => {
    expect(recordingRef("/Users/peter/Work/Project/Rec", LIBRARY)).toBe("/Users/peter/Work/Project/Rec");
    expect(resolveRecordingRef("/Users/peter/Work/Project/Rec", LIBRARY)).toBe("/Users/peter/Work/Project/Rec");
  });

  it("refuses what cannot be a reference", () => {
    expect(resolveRecordingRef(undefined, LIBRARY)).toBeNull();
    expect(resolveRecordingRef(42, LIBRARY)).toBeNull();
    expect(resolveRecordingRef("  ", LIBRARY)).toBeNull();
    expect(resolveRecordingRef("../../etc", LIBRARY)).toBeNull();
    expect(resolveRecordingRef("Recordings/x", null)).toBeNull();
  });
});

describe("saveTranscriptAsDocument", () => {
  it("copies the note, names its recording, and gives the copy its own identity", async () => {
    const dir = addBundle(disk, NAME, {
      manifest: { title: "Weekly sync", transcript: { file: "Weekly sync.md" } },
      files: { "Weekly sync.md": NOTE },
    });
    const path = await saveTranscriptAsDocument(
      { dir, title: "Weekly sync", transcriptPath: `${dir}/Weekly sync.md` },
      "/Users/peter/Work/Project",
      LIBRARY,
    );
    expect(path).toBe("/Users/peter/Work/Project/Weekly sync.md");
    const { frontmatter, content } = parseFrontmatter(disk.files.get(path)!);
    expect(frontmatter).toMatchObject({
      type: "meeting-transcript",
      title: "Weekly sync",
      speakers: ["Anna"],
      recording: `Recordings/${NAME}`,
    });
    expect(frontmatter).not.toHaveProperty("id");
    expect(content).toContain("**Anna** [00:00:00] Hello.");
    // The recording's own transcript is untouched.
    expect(disk.files.get(`${dir}/Weekly sync.md`)).toBe(NOTE);
  });

  it("never overwrites: a second copy gets a number, and a title with a slash gets a safe name", async () => {
    const dir = addBundle(disk, NAME, { files: { "transcript.md": NOTE } });
    const source = { dir, title: "Q3/Q4 review", transcriptPath: `${dir}/transcript.md` };
    expect(await saveTranscriptAsDocument(source, LIBRARY, LIBRARY)).toBe(`${LIBRARY}/Q3-Q4 review.md`);
    expect(await saveTranscriptAsDocument(source, LIBRARY, LIBRARY)).toBe(`${LIBRARY}/Q3-Q4 review 2.md`);
  });

  it("fails for a recording with no transcript", async () => {
    await expect(
      saveTranscriptAsDocument({ dir: "/x", title: "T", transcriptPath: null }, LIBRARY, LIBRARY),
    ).rejects.toThrow();
  });
});

describe("recordingForDocument", () => {
  it("finds the recording a saved copy names", async () => {
    const dir = addBundle(disk, NAME, { manifest: { title: "Weekly sync", durationSecs: 120 } });
    const found = await recordingForDocument(
      "/Users/peter/Work/Project/Weekly sync.md",
      { recording: `Recordings/${NAME}` },
      LIBRARY,
    );
    expect(found).toEqual({ dir, audioPath: `${dir}/audio.m4a`, title: "Weekly sync", durationSecs: 120 });
  });

  it("finds the recording a transcript note sits in", async () => {
    const dir = addBundle(disk, NAME, { manifest: { title: "Weekly sync" }, files: { "Weekly sync.md": NOTE } });
    const found = await recordingForDocument(`${dir}/Weekly sync.md`, { type: "meeting-transcript" }, LIBRARY);
    expect(found?.dir).toBe(dir);
  });

  it("is null for an ordinary note, without listing anything", async () => {
    disk.resetCalls();
    expect(await recordingForDocument(`${LIBRARY}/Notes.md`, { title: "Notes" }, LIBRARY)).toBeNull();
    expect(await recordingForDocument(`${LIBRARY}/Notes.md`, null, LIBRARY)).toBeNull();
    expect(disk.calls).toHaveLength(0);
  });

  it("is null when the recording is gone or has no audio", async () => {
    expect(await recordingForDocument("/a/b.md", { recording: "Recordings/Missing" }, LIBRARY)).toBeNull();
    addBundle(disk, NAME, { audio: null });
    expect(await recordingForDocument("/a/b.md", { recording: `Recordings/${NAME}` }, LIBRARY)).toBeNull();
  });
});
