import {
  iosAudioPause,
  iosAudioPlay,
  iosAudioResume,
  iosAudioSeek,
  iosAudioSetRate,
  iosAudioSkip,
  iosAudioState,
  iosAudioStop,
  onIosAudioEvent,
  type IosAudioState,
  type IosChromeAudio,
} from "@/lib/ios-api";
import { t } from "@/lib/i18n";
import { reportActionError } from "@/lib/mobile-action-report";
import { formatElapsed } from "@/lib/recording-controller";
import { resolveRecording, type ResolvedRecording } from "@/lib/recording-bundle";
import type { FileEntry } from "@/lib/tauri";
import { useMobileStore, type AudioSession } from "@/stores/mobile-store";

/**
 * The app-wide controller for playing a recording back (recordings PRD,
 * phase 3).
 *
 * The native player owns playback — it has to: sound must survive the screen
 * locking, the lock screen scrubs it without asking anyone, and a file that
 * is still in iCloud is downloaded on a native queue. This module is the one
 * JS controller for it. It writes the session into `mobile-store.audio`,
 * which the list rows, the Reader and both transports render, and it does the
 * bookkeeping the native side does not: which audio file a recording's folder
 * means, and where each one was left.
 *
 * Like the read-aloud controller, nothing here stops playback because a
 * surface went away. Leaving the list for the transcript, or the transcript
 * for another note, keeps the sound going.
 */

/** Playback speeds offered by the transport, as plain multipliers. */
export const AUDIO_RATES = [1.0, 1.25, 1.5, 2.0] as const;

/** What the skip buttons, VoiceOver's adjust gesture and the lock screen all
 *  move by. Must match `AudioPlayer.skipInterval`. */
export const AUDIO_SKIP_SECS = 15;

/** A native error code, in the user's words. Plain: nothing here is something
 *  the user can act on by reading an `NSError`. */
function messageFor(code: string): string {
  if (code.includes("recording-in-progress")) return t("audio.error.recording");
  if (code.includes("not-found")) return t("audio.error.missing");
  if (code.includes("download-failed")) return t("audio.error.download");
  if (code.includes("unplayable")) return t("audio.error.unplayable");
  return t("audio.error.generic", { error: code });
}

/** The session, if it is playing this audio file. */
export function audioFor(relPath: string): AudioSession | null {
  const session = useMobileStore.getState().audio;
  return session && session.relPath === relPath ? session : null;
}

/** Wire native player events into the store. Mount ONCE, at the app root. */
export function startAudioEvents(): () => void {
  return onIosAudioEvent((event) => {
    const store = useMobileStore.getState();
    const session = store.audio;
    if (!session || event.relPath !== session.relPath) {
      // The tail of a file that has already been replaced. Its last position
      // is still worth keeping — that is the one fact only this event has.
      if (event.event === "finished" && event.relPath) {
        store.rememberAudioPosition(event.relPath, event.reason === "ended" ? 0 : event.positionSecs);
      }
      return;
    }
    switch (event.event) {
      case "loading":
        store.setAudio({ status: "loading", playing: false });
        return;
      case "downloading":
        store.setAudio({ status: "downloading", playing: false });
        return;
      case "playing":
      case "paused":
      case "tick":
        // `playing` comes from the event, not from which event it is: play
        // and pause can originate on the lock screen, which never touches
        // this code, and a tick says which it is as surely as the others.
        store.setAudio({
          status: "ready",
          playing: event.playing,
          positionSecs: event.positionSecs,
          durationSecs: event.durationSecs,
          rate: event.rate,
        });
        store.rememberAudioPosition(session.relPath, event.positionSecs);
        return;
      case "finished":
        // `replaced` is the OLD playback making way for a new start — and
        // when the same file is started again, old and new share a path, so
        // this event is about the session it would otherwise clear. The new
        // one is already in the store; it stays.
        if (event.reason === "replaced") return;
        // Only a recording played to its END starts from the top next time.
        // One the user stopped, or the app stopped to hand the audio session
        // to read-aloud or to a new recording, resumes where it was.
        store.rememberAudioPosition(session.relPath, event.reason === "ended" ? 0 : event.positionSecs);
        store.setAudio(null);
        return;
      case "error":
        store.setAudio(null);
        void reportActionError(messageFor(event.message));
        return;
    }
  });
}

/**
 * Ask the native player where things stand — on launch and on every return
 * to the foreground. The web layer sleeps while the screen is locked, which
 * is exactly when a recording plays to its end; without this the transport
 * would come back showing Pause for something that finished ten minutes ago.
 */
export async function syncAudioState(): Promise<void> {
  let state: IosAudioState;
  try {
    state = await iosAudioState();
  } catch {
    // No native side (desktop dev, tests).
    return;
  }
  const store = useMobileStore.getState();
  const session = store.audio;
  if (state.status === "idle") {
    if (session) store.setAudio(null);
    return;
  }
  if (!session || session.relPath !== state.relPath) return;
  store.setAudio({
    status: state.status,
    playing: state.playing,
    positionSecs: state.positionSecs,
    durationSecs: state.durationSecs,
    rate: state.rate,
  });
}

/** A control call failed. That does NOT mean the player is gone — on a locked
 *  device the round trip is what fails while the sound carries on (#889, the
 *  read-aloud controller's lesson). Silence it, then say so. */
function fail(relPath: string, err: unknown): void {
  if (audioFor(relPath)) {
    void iosAudioStop().catch(() => {});
    useMobileStore.getState().setAudio(null);
  }
  void reportActionError(messageFor(String(err)));
}

/** Starts in flight, by row: a second tap while a folder is still being
 *  listed must not start the same recording twice. */
const starting = new Set<string>();

/**
 * Play what `rowRelPath` names — a recording's folder or an audio file — from
 * where it was left.
 *
 * `known` skips the lookup when the caller has already resolved the recording
 * (the Reader has, for the transcript it is showing).
 *
 * Read-aloud is NOT stopped here. One owner of the audio session still holds,
 * but the hand-over is the native side's, performed only once the file has
 * actually been opened — so a recording that turns out to be missing or
 * unplayable does not cost someone their place in an article. Speech reports
 * its own `finished`, which the speech controller already follows.
 */
export async function startAudio(rowRelPath: string, known?: ResolvedRecording): Promise<void> {
  if (useMobileStore.getState().recording.status !== "idle") {
    await reportActionError(t("audio.error.recording"));
    return;
  }
  if (starting.has(rowRelPath)) return;
  starting.add(rowRelPath);
  try {
    const resolved = known ?? (await resolveRecording(rowRelPath));
    if (!resolved) {
      await reportActionError(t("audio.error.noAudio"));
      return;
    }
    // Already the one playing — reached from the Reader's menu, which offers
    // Play whether or not the transport is up. Starting it again would
    // restart the file from its remembered position; what was meant is
    // "play", so resume if it is paused and otherwise leave it alone.
    const live = audioFor(resolved.audioRelPath);
    if (live) {
      if (live.status === "ready" && !live.playing) resumeAudio();
      return;
    }
    // From here on, synchronous until the native call is dispatched: while
    // the old file is still audible its events would otherwise land on the
    // new one's session.
    const store = useMobileStore.getState();
    const startSecs = store.audioPositions[resolved.audioRelPath] ?? 0;
    const rate = store.audioRate;
    store.setAudio(null);
    store.setAudio({
      relPath: resolved.audioRelPath,
      rowRelPath,
      title: resolved.title,
      status: "loading",
      playing: false,
      positionSecs: startSecs,
      durationSecs: 0,
      rate,
    });
    try {
      await iosAudioPlay({
        relPath: resolved.audioRelPath,
        title: resolved.title,
        subtitle: t("audio.nowPlayingHint"),
        startSecs,
        rate,
      });
    } catch (err) {
      // Only if this start is still the live one.
      if (audioFor(resolved.audioRelPath)) useMobileStore.getState().setAudio(null);
      await reportActionError(messageFor(String(err)));
    }
  } finally {
    starting.delete(rowRelPath);
  }
}

export function pauseAudio(): void {
  const session = useMobileStore.getState().audio;
  if (!session || session.status !== "ready") return;
  useMobileStore.getState().setAudio({ playing: false });
  void iosAudioPause().catch((err) => fail(session.relPath, err));
}

export function resumeAudio(): void {
  const session = useMobileStore.getState().audio;
  if (!session || session.status !== "ready") return;
  useMobileStore.getState().setAudio({ playing: true });
  void iosAudioResume().catch((err) => fail(session.relPath, err));
}

/** Stop and close the transport. The position is kept: stopping is not
 *  finishing. Also how a download that is taking too long is given up on. */
export function stopAudio(): void {
  const store = useMobileStore.getState();
  const session = store.audio;
  if (session && session.status === "ready") store.rememberAudioPosition(session.relPath, session.positionSecs);
  store.setAudio(null);
  void iosAudioStop().catch(() => {});
}

/** Move by `delta` seconds; negative goes back. Relative on the native side,
 *  so this mirror being up to a second stale cannot make the jump land short. */
export function skipAudio(delta: number): void {
  const session = useMobileStore.getState().audio;
  if (!session || session.status !== "ready") return;
  void iosAudioSkip(delta).catch((err) => fail(session.relPath, err));
}

/** Move to an absolute position, in seconds. */
export function seekAudio(secs: number): void {
  const store = useMobileStore.getState();
  const session = store.audio;
  if (!session || session.status !== "ready") return;
  const target = Math.min(Math.max(0, secs), session.durationSecs || secs);
  // Shown at once; the native `tick` that follows confirms it.
  store.setAudio({ positionSecs: target });
  void iosAudioSeek(target).catch((err) => fail(session.relPath, err));
}

/** Cycle to the next speed in `AUDIO_RATES`, wrapping at the end. */
export function cycleAudioRate(): void {
  const store = useMobileStore.getState();
  const at = AUDIO_RATES.indexOf(store.audioRate as (typeof AUDIO_RATES)[number]);
  const next = AUDIO_RATES[(at + 1) % AUDIO_RATES.length];
  store.setAudioRate(next);
  const session = store.audio;
  if (session) void iosAudioSetRate(next).catch((err) => fail(session.relPath, err));
}

/**
 * A row's one gesture: play this recording, or pause/resume it if it is the
 * one playing. Matches the session by the ROW that started it and by the
 * audio file, so a recording's folder row and the `audio.m4a` inside it are
 * the same recording.
 */
export function toggleAudio(entry: Pick<FileEntry, "path">): void {
  const session = useMobileStore.getState().audio;
  if (session && (session.rowRelPath === entry.path || session.relPath === entry.path)) {
    // Still loading or downloading: a second tap is not a second start.
    if (session.status !== "ready") return;
    if (session.playing) pauseAudio();
    else resumeAudio();
    return;
  }
  void startAudio(entry.path);
}

/** "1×", "1.25×" — no trailing zeros, the way the read-aloud transport
 *  writes its own. */
export function formatAudioRate(rate: number): string {
  return `${rate}×`;
}

/** "02:14 of 31:07", for a screen reader. */
export function audioPositionText(positionSecs: number, durationSecs: number): string {
  return t("audio.positionValue", {
    elapsed: formatElapsed(positionSecs),
    total: formatElapsed(durationSecs),
  });
}

/**
 * The native transport's spec for a session, or `undefined` when nothing is
 * playing.
 *
 * Deliberately no position: the native island reads the player's own clock,
 * so this changes — and the chrome is re-declared — only on a real transition
 * (start, pause, speed, the file arriving), not once a second.
 */
export function audioChromeSpec(
  session: Pick<AudioSession, "status" | "playing" | "rate" | "durationSecs"> | null,
): IosChromeAudio | undefined {
  if (!session) return undefined;
  const loading = session.status !== "ready";
  return {
    playing: session.playing,
    loading,
    status: loading ? t(session.status === "downloading" ? "audio.downloading" : "audio.loading") : undefined,
    rate: formatAudioRate(session.rate),
    durationSecs: session.durationSecs,
    labels: {
      play: t("audio.play"),
      pause: t("audio.pause"),
      back: t("audio.back", { seconds: AUDIO_SKIP_SECS }),
      forward: t("audio.forward", { seconds: AUDIO_SKIP_SECS }),
      speed: t("audio.speed"),
      close: t("audio.close"),
      position: t("audio.position"),
      // A template: the native island fills in the times it reads itself.
      positionValue: t("audio.positionValue"),
      route: t("audio.route"),
    },
  };
}
