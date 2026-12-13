// @vitest-environment jsdom
import "@/test/tauri-mock";
import { describe, it, expect, beforeEach } from "vitest";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import {
  audioRingFraction,
  isAudioRow,
  isPlayableAudioName,
  isPlayableEntry,
  isRecordingListing,
  pickBundleAudio,
  recordingForDocument,
  resolveRecording,
} from "@/lib/recording-bundle";
import { parseRecordingManifest, type RecordingManifest } from "@/lib/transcription/manifest";
import type { AudioSession } from "@/stores/mobile-store";

/** A manifest as the phone writes it, with whatever the test overrides. */
function manifest(patch: Partial<RecordingManifest> = {}): RecordingManifest {
  const parsed = parseRecordingManifest(
    JSON.stringify({
      version: 1,
      createdBy: { device: "iPhone", app: "notesage-ios", appVersion: "0.66.0" },
      startedAt: "2026-11-28T10:00:00+01:00",
      durationSecs: 61.5,
      source: "microphone",
      audio: { file: "audio.m4a", bytes: 1000, codec: "aac", sampleRate: 48000, channels: 1, bitrate: 64000 },
      transcription: null,
    }),
  );
  if (!parsed) throw new Error("the fixture manifest no longer parses");
  return { ...parsed, ...patch };
}

const file = (name: string, dir: string) => ({ name, path: `${dir}/${name}`, is_directory: false, hidden: false });

describe("which file in a recording is the one to play", () => {
  it("plays what the manifest names — for a Mac recording of both sources, the mix", () => {
    const names = ["recording.json", "audio.m4a", "mic.m4a", "system.m4a", "Standup.md", "segments.json"];
    const both = manifest({ source: "both", tracks: [{ role: "mic", file: "mic.m4a" }, { role: "system", file: "system.m4a" }] });
    expect(pickBundleAudio(names, both)).toEqual({ file: "audio.m4a", choice: "manifest" });
  });

  it("falls back to audio.* by name when there is no readable manifest", () => {
    expect(pickBundleAudio(["audio.m4a", "notes.md"], null)).toEqual({ file: "audio.m4a", choice: "mix" });
  });

  it("does not trust a manifest that names a file which is not there", () => {
    const stale = manifest({ audio: { ...manifest().audio, file: "audio.m4a" } });
    expect(pickBundleAudio(["recording.json", "audio.wav"], stale)).toEqual({ file: "audio.wav", choice: "mix" });
  });

  it("prefers the .wav when an .m4a sits beside it — the desktop treats that .m4a as an unfinished encode", () => {
    expect(pickBundleAudio(["audio.m4a", "audio.wav"], null)).toEqual({ file: "audio.wav", choice: "mix" });
  });

  it("uses a track the manifest marks as the mix when audio.* is missing", () => {
    const mixed = manifest({
      audio: { ...manifest().audio, file: "gone.m4a" },
      tracks: [{ role: "mix", file: "mixdown.m4a" }, { role: "mic", file: "mic.m4a" }],
    });
    expect(pickBundleAudio(["recording.json", "mixdown.m4a", "mic.m4a"], mixed)).toEqual({
      file: "mixdown.m4a",
      choice: "track-mix",
    });
  });

  it("plays the microphone side when only the separate tracks survive, then the system side", () => {
    expect(pickBundleAudio(["mic.wav", "system.wav"], null)).toEqual({ file: "mic.wav", choice: "mic" });
    expect(pickBundleAudio(["system.wav"], null)).toEqual({ file: "system.wav", choice: "system" });
  });

  it("answers null for a folder with nothing the player can open", () => {
    expect(pickBundleAudio(["recording.json", "Standup.md", "audio.ogg"], manifest())).toBeNull();
    expect(pickBundleAudio([], null)).toBeNull();
  });
});

describe("what counts as a recording, and as playable", () => {
  it("follows the desktop's rule: a manifest, or an audio.* file, whatever the folder is called", () => {
    expect(isRecordingListing(["recording.json"])).toBe(true);
    expect(isRecordingListing(["audio.wav", "notes.md"])).toBe(true);
    expect(isRecordingListing(["a.md", "b.md"])).toBe(false);
    expect(isRecordingListing(["mic.m4a", "system.m4a"])).toBe(false);
    expect(isRecordingListing(["audio.json"])).toBe(false);
  });

  it("plays audio, not video and not what AVAudioPlayer cannot decode", () => {
    for (const name of ["audio.m4a", "Memo.WAV", "a.mp3", "a.flac", "a.caf", "a.aiff"]) {
      expect(isPlayableAudioName(name), name).toBe(true);
    }
    for (const name of ["clip.mp4", "a.ogg", "a.md", "recording.json", "audio"]) {
      expect(isPlayableAudioName(name), name).toBe(false);
    }
  });

  it("gives the Play control to audio files anywhere and, in the web listing, to folders directly inside Recordings", () => {
    expect(isPlayableEntry({ name: "memo.m4a", path: "Notes/memo.m4a", is_directory: false })).toBe(true);
    expect(isPlayableEntry({ name: "Recording 1", path: "Recordings/Recording 1", is_directory: true })).toBe(true);
    expect(isPlayableEntry({ name: "Recordings", path: "Recordings", is_directory: true })).toBe(false);
    expect(isPlayableEntry({ name: "Projects", path: "Work/Projects", is_directory: true })).toBe(false);
    expect(isPlayableEntry({ name: "a.md", path: "Recordings/a.md", is_directory: false })).toBe(false);
  });

  it("treats a recording's folder row and the audio inside it as the same recording", () => {
    const session = { relPath: "Recordings/R/audio.m4a", rowRelPath: "Recordings/R" } as AudioSession;
    expect(isAudioRow(session, "Recordings/R")).toBe(true);
    expect(isAudioRow(session, "Recordings/R/audio.m4a")).toBe(true);
    expect(isAudioRow(session, "Recordings/Other")).toBe(false);
    expect(isAudioRow(null, "Recordings/R")).toBe(false);
  });

  it("moves the ring in hundredths, so an hour of playback is a hundred redraws and not 3,600", () => {
    expect(audioRingFraction(0, 3600)).toBe(0);
    expect(audioRingFraction(1, 3600)).toBe(0);
    expect(audioRingFraction(1800, 3600)).toBe(0.5);
    expect(audioRingFraction(1801, 3600)).toBe(0.5);
    expect(audioRingFraction(5000, 3600)).toBe(1);
    expect(audioRingFraction(10, 0)).toBe(0);
  });
});

describe("resolving what Play means", () => {
  beforeEach(() => {
    setMockInvokeHandler("ios_list_directory", (args) => {
      const rel = (args as { relPath: string }).relPath;
      if (rel === "Recordings/Standup") {
        return ["recording.json", "audio.m4a", "Standup notes.md", "segments.json"].map((n) => file(n, rel));
      }
      if (rel === "Recordings/Bare") return [file("audio.wav", rel)];
      if (rel === "Recordings/Empty") return [file("recording.json", rel)];
      if (rel === "Notes") return [file("a.md", rel), file("b.md", rel)];
      throw new Error("no such folder");
    });
    setMockInvokeHandler("ios_read_file", (args) => {
      const rel = (args as { relPath: string }).relPath;
      if (rel === "Recordings/Standup/recording.json") return JSON.stringify({ ...manifest(), title: "Monday standup" });
      // Empty's manifest is an evicted placeholder: listed, unreadable.
      throw new Error("not downloaded");
    });
  });

  it("an audio file is played as it is, with no read at all", async () => {
    let listed = 0;
    setMockInvokeHandler("ios_list_directory", () => {
      listed += 1;
      return [];
    });
    expect(await resolveRecording("Notes/Voice memo.m4a")).toEqual({
      audioRelPath: "Notes/Voice memo.m4a",
      title: "Voice memo",
      bundleRelPath: null,
    });
    expect(listed).toBe(0);
  });

  it("names audio.m4a after the folder it sits in — the file name says nothing", async () => {
    expect(await resolveRecording("Recordings/Standup/audio.m4a")).toEqual({
      audioRelPath: "Recordings/Standup/audio.m4a",
      title: "Standup",
      bundleRelPath: "Recordings/Standup",
    });
  });

  it("a recording's folder resolves to its audio, titled by the manifest", async () => {
    expect(await resolveRecording("Recordings/Standup")).toEqual({
      audioRelPath: "Recordings/Standup/audio.m4a",
      title: "Monday standup",
      bundleRelPath: "Recordings/Standup",
    });
  });

  it("plays a bundle with no manifest, titled by its folder", async () => {
    expect(await resolveRecording("Recordings/Bare")).toEqual({
      audioRelPath: "Recordings/Bare/audio.wav",
      title: "Bare",
      bundleRelPath: "Recordings/Bare",
    });
  });

  it("answers null for a recording with no audio, and for a folder that cannot be listed", async () => {
    expect(await resolveRecording("Recordings/Empty")).toBeNull();
    expect(await resolveRecording("Recordings/Gone")).toBeNull();
  });

  it("finds the recording a transcript belongs to — and nothing for an ordinary note", async () => {
    expect(await recordingForDocument("Recordings/Standup/Standup notes.md")).toEqual({
      audioRelPath: "Recordings/Standup/audio.m4a",
      title: "Monday standup",
      bundleRelPath: "Recordings/Standup",
    });
    expect(await recordingForDocument("Notes/a.md")).toBeNull();
  });

  it("does not list anything for a note at the library root", async () => {
    let listed = 0;
    setMockInvokeHandler("ios_list_directory", () => {
      listed += 1;
      return [];
    });
    expect(await recordingForDocument("todo.md")).toBeNull();
    expect(listed).toBe(0);
  });
});
