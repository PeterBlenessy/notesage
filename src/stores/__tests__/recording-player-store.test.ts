// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// First: it replaces `sonner` and the Tauri API for everything imported after it.
import "@/test/tauri-mock";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { toast } from "sonner";


import { installFakeAudio, type FakeAudio } from "@/test/fake-audio";
import {
  resetRecordingPlayerForTests,
  useRecordingPlayerStore,
  type PlayableRecording,
} from "@/stores/recording-player-store";

const A: PlayableRecording = { dir: "/lib/Recordings/A", audioPath: "/lib/Recordings/A/audio.m4a", title: "A", durationSecs: 100 };
const B: PlayableRecording = { dir: "/lib/Recordings/B", audioPath: "/lib/Recordings/B/audio.wav", title: "B", durationSecs: null };

let audio: () => FakeAudio;
const player = () => useRecordingPlayerStore.getState();

beforeEach(() => {
  vi.clearAllMocks();
  resetRecordingPlayerForTests();
  audio = installFakeAudio();
});
afterEach(() => {
  resetRecordingPlayerForTests();
  vi.unstubAllGlobals();
});

describe("recording player", () => {
  it("plays a recording, and pauses it when toggled again", () => {
    player().toggle(A);
    expect(audio().src).toContain(encodeURIComponent(A.audioPath));
    expect(audio().play).toHaveBeenCalledTimes(1);
    expect(player().current?.dir).toBe(A.dir);
    expect(player().playing).toBe(true);
    // The manifest's length stands in until the file reports its own.
    expect(player().duration).toBe(100);

    player().toggle(A);
    expect(player().playing).toBe(false);
    player().toggle(A);
    expect(audio().play).toHaveBeenCalledTimes(2);
  });

  it("follows the element's position and length", () => {
    player().toggle(A);
    audio().ready(98.5);
    audio().tick(12.25);
    expect(player().duration).toBe(98.5);
    expect(player().position).toBe(12.25);
  });

  it("starting another recording stops the first, on the same element", () => {
    player().toggle(A);
    const first = audio();
    player().toggle(B);
    expect(audio()).toBe(first);
    expect(first.src).toContain(encodeURIComponent(B.audioPath));
    expect(player().current?.dir).toBe(B.dir);
    expect(player().duration).toBe(0);
  });

  it("comes back to a recording where it was left", () => {
    player().toggle(A);
    audio().ready(100);
    audio().tick(40);
    player().toggle(B);
    player().toggle(A);
    // Asked for before the file is readable again: applied when it is.
    expect(player().position).toBe(40);
    audio().ready(100);
    expect(audio().currentTime).toBe(40);
  });

  it("plays from a place in the transcript, before or after the file is readable", () => {
    player().playFrom(A, 30);
    expect(player().position).toBe(30);
    expect(audio().seeks).toEqual([]);
    audio().ready(100);
    expect(audio().seeks).toEqual([30]);

    player().playFrom(A, 55);
    expect(audio().currentTime).toBe(55);
    expect(audio().play).toHaveBeenCalledTimes(2);
  });

  it("a pending position is not overwritten by the element still reporting zero", () => {
    player().playFrom(A, 30);
    audio().dispatchEvent(new Event("timeupdate"));
    expect(player().position).toBe(30);
  });

  it("skips within the recording and never past either end", () => {
    player().toggle(A);
    audio().ready(100);
    audio().tick(10);
    player().skip(-15);
    expect(player().position).toBe(0);
    player().seek(95);
    player().skip(15);
    expect(player().position).toBe(100);
  });

  it("cycles the speed and keeps it for the next recording", () => {
    player().toggle(A);
    player().cycleRate();
    expect(player().rate).toBe(1.25);
    expect(audio().playbackRate).toBe(1.25);
    player().toggle(B);
    expect(audio().playbackRate).toBe(1.25);
  });

  it("starts over when a finished recording is played again", () => {
    player().toggle(A);
    audio().ready(100);
    audio().tick(100);
    audio().finish();
    expect(player().playing).toBe(false);
    player().toggle(A);
    expect(audio().currentTime).toBe(0);
    expect(player().playing).toBe(true);
  });

  it("stop lets go of the file, and only of the recording named", () => {
    player().toggle(A);
    player().stop(B.dir);
    expect(player().current?.dir).toBe(A.dir);
    player().stop(A.dir);
    expect(player().current).toBeNull();
    expect(audio().src).toBe("");
    // Clearing the source makes the element report an error; that is not a failure.
    audio().fail();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("says so when the file cannot be played", async () => {
    setMockInvokeHandler("audio_file_status", () => ({ exists: true, local: true, size: 10 }));
    player().toggle(A);
    audio().fail();
    expect(player().playing).toBe(false);
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith("This recording could not be played."));
  });

  it("asks for the download when the audio is still in iCloud", async () => {
    const ensure = vi.fn(() => undefined);
    setMockInvokeHandler("audio_file_status", () => ({ exists: true, local: false, size: 0 }));
    setMockInvokeHandler("icloud_ensure_downloaded", ensure);
    player().toggle(A);
    audio().fail();
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "The audio is still in iCloud. It is being downloaded; try again in a moment.",
      ),
    );
    expect(ensure).toHaveBeenCalledTimes(1);
  });

  it("a play() that is rejected is reported; one that was merely interrupted is not", async () => {
    player().toggle(A);
    audio().play.mockRejectedValueOnce(new DOMException("interrupted", "AbortError"));
    player().playFrom(A, 5);
    await Promise.resolve();
    await Promise.resolve();
    expect(toast.error).not.toHaveBeenCalled();

    audio().play.mockRejectedValueOnce(new DOMException("no", "NotSupportedError"));
    player().playFrom(A, 6);
    await Promise.resolve();
    await Promise.resolve();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });
});
