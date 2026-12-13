// @vitest-environment jsdom
import "@/test/tauri-mock";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { useMobileStore } from "@/stores/mobile-store";
import {
  AUDIO_RATES,
  AUDIO_SKIP_SECS,
  audioChromeSpec,
  cycleAudioRate,
  pauseAudio,
  resumeAudio,
  seekAudio,
  skipAudio,
  startAudio,
  startAudioEvents,
  stopAudio,
  syncAudioState,
  toggleAudio,
} from "@/lib/audio-controller";

const AUDIO = "Recordings/Standup/audio.m4a";
const BUNDLE = "Recordings/Standup";

/** A native event. Every one carries the whole picture. */
const emit = (event: string, patch: Record<string, unknown> = {}) =>
  window.dispatchEvent(
    new CustomEvent("notesage:audio", {
      detail: { event, relPath: AUDIO, positionSecs: 0, durationSecs: 600, rate: 1, playing: false, ...patch },
    }),
  );

/** Calls the native side received, in order. */
let calls: Array<[string, Record<string, unknown> | undefined]>;

function mockNative(): void {
  for (const command of [
    "ios_audio_play",
    "ios_audio_pause",
    "ios_audio_resume",
    "ios_audio_stop",
    "ios_audio_seek",
    "ios_audio_skip",
    "ios_audio_set_rate",
  ]) {
    setMockInvokeHandler(command, (args) => {
      calls.push([command, args]);
      return null;
    });
  }
  setMockInvokeHandler("ios_list_directory", (args) => {
    const rel = (args as { relPath: string }).relPath;
    if (rel === BUNDLE) {
      return ["audio.m4a", "Standup.md"].map((name) => ({
        name,
        path: `${rel}/${name}`,
        is_directory: false,
        hidden: false,
      }));
    }
    if (rel === "Recordings/Empty") return [];
    throw new Error("no such folder");
  });
}

describe("audio-controller — playing a recording back", () => {
  let stop: () => void;
  beforeEach(() => {
    useMobileStore.getState().reset();
    useMobileStore.setState({ audioRate: 1 });
    calls = [];
    mockNative();
    stop = startAudioEvents();
    return () => stop();
  });

  it("starts a recording's folder by finding its audio, and writes the session before the native call", async () => {
    let sessionAtCall: string | null = null;
    setMockInvokeHandler("ios_audio_play", (args) => {
      sessionAtCall = useMobileStore.getState().audio?.relPath ?? null;
      calls.push(["ios_audio_play", args]);
      return null;
    });
    await startAudio(BUNDLE);
    expect(calls).toEqual([
      ["ios_audio_play", { relPath: AUDIO, title: "Standup", subtitle: "Notesage", startSecs: 0, rate: 1 }],
    ]);
    // The session exists by the time native is asked: the events that follow
    // have somewhere to land.
    expect(sessionAtCall).toBe(AUDIO);
    expect(useMobileStore.getState().audio).toMatchObject({
      relPath: AUDIO,
      rowRelPath: BUNDLE,
      title: "Standup",
      status: "loading",
      playing: false,
    });
  });

  it("resumes where the recording was left, at the speed the user settled on", async () => {
    useMobileStore.setState({ audioPositions: { [AUDIO]: 312.5 }, audioRate: 1.5 });
    await startAudio(BUNDLE);
    expect(calls[0][1]).toMatchObject({ startSecs: 312.5, rate: 1.5 });
  });

  it("follows the native events into the store, and remembers the position as it goes", async () => {
    await startAudio(BUNDLE);
    emit("downloading");
    expect(useMobileStore.getState().audio).toMatchObject({ status: "downloading", playing: false });
    emit("playing", { playing: true, positionSecs: 0 });
    expect(useMobileStore.getState().audio).toMatchObject({ status: "ready", playing: true, durationSecs: 600 });
    emit("tick", { playing: true, positionSecs: 42 });
    expect(useMobileStore.getState().audio?.positionSecs).toBe(42);
    expect(useMobileStore.getState().audioPositions[AUDIO]).toBe(42);
    // A pause from the lock screen never touches the controller; the event
    // is the only way the transport learns of it.
    emit("paused", { playing: false, positionSecs: 43 });
    expect(useMobileStore.getState().audio).toMatchObject({ playing: false, positionSecs: 43 });
  });

  it("starts from the top next time only when the recording played to its END", async () => {
    await startAudio(BUNDLE);
    emit("playing", { playing: true, positionSecs: 10 });
    emit("finished", { reason: "ended", positionSecs: 600 });
    expect(useMobileStore.getState().audio).toBeNull();
    expect(useMobileStore.getState().audioPositions[AUDIO]).toBe(0);
  });

  it("keeps the place when the app took the audio session for something else", async () => {
    // Read-aloud or a new recording: the native side stops playback and says
    // `yielded`. That is not the listener finishing.
    await startAudio(BUNDLE);
    emit("tick", { playing: true, positionSecs: 120 });
    emit("finished", { reason: "yielded", positionSecs: 121 });
    expect(useMobileStore.getState().audio).toBeNull();
    expect(useMobileStore.getState().audioPositions[AUDIO]).toBe(121);
  });

  it("ignores the tail of a replaced file, except for where it was left", async () => {
    await startAudio(BUNDLE);
    emit("tick", { playing: true, positionSecs: 30 });
    // The user starts something else; the first file's `finished` arrives
    // after the session has already moved on.
    await startAudio("Notes/Memo.m4a");
    emit("finished", { reason: "replaced", positionSecs: 31 });
    expect(useMobileStore.getState().audio?.relPath).toBe("Notes/Memo.m4a");
    expect(useMobileStore.getState().audioPositions[AUDIO]).toBe(31);
    // And a late tick for the old file moves nothing.
    emit("tick", { playing: true, positionSecs: 99 });
    expect(useMobileStore.getState().audio?.positionSecs).toBe(0);
  });

  it("Play on what is already playing does not restart it; on what is paused, it resumes", async () => {
    // The Reader's menu offers Play whether or not the transport is up.
    await startAudio(BUNDLE);
    emit("playing", { playing: true, positionSecs: 200 });
    await startAudio(BUNDLE);
    expect(calls.map((c) => c[0])).toEqual(["ios_audio_play"]);
    expect(useMobileStore.getState().audio).toMatchObject({ playing: true, positionSecs: 200 });
    emit("paused", { playing: false, positionSecs: 201 });
    await startAudio(BUNDLE);
    expect(calls.map((c) => c[0])).toEqual(["ios_audio_play", "ios_audio_resume"]);
  });

  it("a `replaced` for the path now playing never clears the session that replaced it", async () => {
    // The native player emits `finished: replaced` for the OLD playback when
    // a new start arrives. Old and new can be the same file.
    await startAudio(BUNDLE);
    emit("finished", { reason: "replaced", positionSecs: 12 });
    expect(useMobileStore.getState().audio).toMatchObject({ relPath: AUDIO, status: "loading" });
    emit("playing", { playing: true, positionSecs: 12 });
    expect(useMobileStore.getState().audio).toMatchObject({ status: "ready", playing: true });
  });

  it("one gesture on a row: start, then pause, then resume — and nothing while it is still loading", async () => {
    toggleAudio({ path: BUNDLE });
    await vi.waitFor(() => expect(calls.map((c) => c[0])).toEqual(["ios_audio_play"]));
    // Still loading: a second tap is not a second start, and there is
    // nothing to pause yet.
    toggleAudio({ path: BUNDLE });
    expect(calls).toHaveLength(1);
    emit("playing", { playing: true });
    toggleAudio({ path: BUNDLE });
    expect(useMobileStore.getState().audio?.playing).toBe(false);
    // The audio file's own row is the same recording.
    toggleAudio({ path: AUDIO });
    expect(useMobileStore.getState().audio?.playing).toBe(true);
    await vi.waitFor(() =>
      expect(calls.map((c) => c[0])).toEqual(["ios_audio_play", "ios_audio_pause", "ios_audio_resume"]),
    );
  });

  it("skips relative to the native position and seeks to an absolute one", async () => {
    await startAudio(BUNDLE);
    emit("playing", { playing: true, positionSecs: 100 });
    skipAudio(-AUDIO_SKIP_SECS);
    seekAudio(250);
    expect(useMobileStore.getState().audio?.positionSecs).toBe(250);
    seekAudio(99999);
    expect(useMobileStore.getState().audio?.positionSecs).toBe(600);
    await vi.waitFor(() =>
      expect(calls.slice(1)).toEqual([
        ["ios_audio_skip", { delta: -15 }],
        ["ios_audio_seek", { position: 250 }],
        ["ios_audio_seek", { position: 600 }],
      ]),
    );
  });

  it("cycles 1× → 1.25× → 1.5× → 2× → 1×, remembers it, and tells the player", async () => {
    expect([...AUDIO_RATES]).toEqual([1, 1.25, 1.5, 2]);
    await startAudio(BUNDLE);
    emit("playing", { playing: true });
    const seen: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      cycleAudioRate();
      seen.push(useMobileStore.getState().audioRate);
    }
    expect(seen).toEqual([1.25, 1.5, 2, 1]);
    expect(useMobileStore.getState().audio?.rate).toBe(1);
    await vi.waitFor(() =>
      expect(calls.filter((c) => c[0] === "ios_audio_set_rate").map((c) => c[1])).toEqual([
        { rate: 1.25 },
        { rate: 1.5 },
        { rate: 2 },
        { rate: 1 },
      ]),
    );
  });

  it("stopping keeps the place — stopping is not finishing", async () => {
    await startAudio(BUNDLE);
    emit("tick", { playing: true, positionSecs: 77 });
    stopAudio();
    expect(useMobileStore.getState().audio).toBeNull();
    expect(useMobileStore.getState().audioPositions[AUDIO]).toBe(77);
    await vi.waitFor(() => expect(calls.map((c) => c[0])).toContain("ios_audio_stop"));
  });

  it("refuses while a recording runs, without asking the native side", async () => {
    const { toast } = await import("sonner");
    useMobileStore.getState().setRecording({ status: "recording" });
    await startAudio(BUNDLE);
    expect(calls).toEqual([]);
    expect(useMobileStore.getState().audio).toBeNull();
    expect(vi.mocked(toast.error)).toHaveBeenCalledWith("Stop the recording before playing something.");
  });

  it("says so when a recording holds no audio", async () => {
    const { toast } = await import("sonner");
    await startAudio("Recordings/Empty");
    expect(calls).toEqual([]);
    expect(useMobileStore.getState().audio).toBeNull();
    expect(vi.mocked(toast.error)).toHaveBeenCalledWith("There is no audio in this recording.");
  });

  it("turns a native error into plain words and closes the transport", async () => {
    const { toast } = await import("sonner");
    const cases: Array<[string, string]> = [
      ["download-failed", "The audio could not be downloaded from iCloud. Check the connection and try again."],
      ["not-found", "The audio file is no longer there."],
      ["unplayable", "This audio file cannot be played."],
      // The gate: a recording began while the file was loading.
      ["recording-in-progress", "Stop the recording before playing something."],
    ];
    for (const [code, message] of cases) {
      await startAudio(BUNDLE);
      emit("error", { message: code });
      expect(useMobileStore.getState().audio, code).toBeNull();
      await vi.waitFor(() => expect(vi.mocked(toast.error)).toHaveBeenCalledWith(message));
    }
  });

  it("drops the session when the native start is rejected", async () => {
    setMockInvokeHandler("ios_audio_play", () => {
      throw new Error("recording-in-progress");
    });
    await startAudio(BUNDLE);
    expect(useMobileStore.getState().audio).toBeNull();
  });

  it("reconciles with the native player on a return to the foreground", async () => {
    await startAudio(BUNDLE);
    emit("playing", { playing: true, positionSecs: 5 });
    // Played to the end with the screen locked: the web layer was asleep and
    // never heard `finished`.
    setMockInvokeHandler("ios_audio_state", () => ({
      status: "idle",
      relPath: "",
      positionSecs: 0,
      durationSecs: 0,
      rate: 1,
      playing: false,
    }));
    await syncAudioState();
    expect(useMobileStore.getState().audio).toBeNull();

    // Still playing: the mirror catches up with where the player really is.
    await startAudio(BUNDLE);
    setMockInvokeHandler("ios_audio_state", () => ({
      status: "ready",
      relPath: AUDIO,
      positionSecs: 480,
      durationSecs: 600,
      rate: 1,
      playing: true,
    }));
    await syncAudioState();
    expect(useMobileStore.getState().audio).toMatchObject({ status: "ready", playing: true, positionSecs: 480 });
  });

  it("does nothing on a build with no native player", async () => {
    setMockInvokeHandler("ios_audio_state", () => {
      throw new Error("ios_audio_state is only available on iOS");
    });
    useMobileStore.getState().setAudio({ relPath: AUDIO, title: "Standup", status: "ready", playing: true });
    await expect(syncAudioState()).resolves.toBeUndefined();
    expect(useMobileStore.getState().audio).not.toBeNull();
  });

  it("pause and resume are no-ops with nothing loaded", () => {
    pauseAudio();
    resumeAudio();
    skipAudio(15);
    seekAudio(10);
    expect(calls).toEqual([]);
  });
});

describe("the transport's spec", () => {
  it("is absent with nothing playing", () => {
    expect(audioChromeSpec(null)).toBeUndefined();
  });

  it("carries no position, so the chrome is not re-declared every second", () => {
    const spec = audioChromeSpec({ status: "ready", playing: true, rate: 1.5, durationSecs: 600 });
    expect(spec).toMatchObject({ playing: true, loading: false, rate: "1.5×", durationSecs: 600 });
    expect(spec).not.toHaveProperty("elapsedSecs");
    expect(spec?.status).toBeUndefined();
  });

  it("says what it is waiting for while the file is fetched", () => {
    expect(audioChromeSpec({ status: "downloading", playing: false, rate: 1, durationSecs: 0 })).toMatchObject({
      loading: true,
      status: "Downloading from iCloud…",
    });
    expect(audioChromeSpec({ status: "loading", playing: false, rate: 1, durationSecs: 0 })).toMatchObject({
      loading: true,
      status: "Opening…",
    });
  });

  it("gives VoiceOver a word for every control, and a template for the position", () => {
    const labels = audioChromeSpec({ status: "ready", playing: false, rate: 1, durationSecs: 600 })?.labels;
    expect(labels).toEqual({
      play: "Play",
      pause: "Pause",
      back: "Back 15 seconds",
      forward: "Forward 15 seconds",
      speed: "Playback speed",
      close: "Close player",
      position: "Position",
      positionValue: "{elapsed} of {total}",
      route: "Audio output",
    });
  });
});
