import { toast } from "sonner";
import { log } from "@/lib/logger";
import {
  iosContextMenu,
  iosOpenSettings,
  iosRecordingPause,
  iosRecordingRecover,
  iosRecordingResume,
  iosRecordingStart,
  iosRecordingState,
  iosRecordingStop,
  onIosRecordingEvent,
} from "@/lib/ios-api";
import { t } from "@/lib/i18n";
import { reportActionDone, reportActionError } from "@/lib/mobile-action-report";
import { nativeChromeStatus } from "@/components/mobile/useNativeChrome";
import { useMobileStore } from "@/stores/mobile-store";

/**
 * Dispatched on `window` when something OTHER than the browser's own actions
 * put a new item in the library — today, a recording being finalised.
 *
 * The listing reloads on its own mutations (create, delete, rename, a sweep)
 * because each of those calls `load(true)` directly. A recording is finalised
 * natively, started and stopped from an island that knows nothing about the
 * listing, and so nothing reloaded it: the new recording was on disk and not
 * on screen until the folder was left and re-entered (v0.66.0, device).
 *
 * The native folder screens are told by the native side itself, from
 * `LibraryAccess.finalizeRecording`. This is the same announcement for the
 * web layer — the fallback listing, and the listing cache behind both.
 */
export const LIBRARY_CHANGED_EVENT = "notesage:library-changed";

function announceLibraryChanged(relPath: string): void {
  window.dispatchEvent(new CustomEvent(LIBRARY_CHANGED_EVENT, { detail: { relPath } }));
}

/**
 * Say a recording was saved, somewhere the user can see it.
 *
 * A toast is drawn by the web view, and with a native folder screen on top
 * the web view is not on screen at all — so "Saved to Recordings" was said
 * into a view nobody was looking at, which together with the stale list made
 * a saved recording look like a lost one. The native status line is drawn
 * above everything; the toast remains for builds with no native chrome.
 */
function sayDone(message: string): void {
  if (nativeChromeStatus() === true) reportActionDone(message);
  else toast.success(message);
}

/**
 * The recorder belongs to the app, not to a screen: it keeps running while
 * the user browses or reads, like the read-aloud session. Native events
 * feed `mobile-store.recording`; these functions are the transport.
 */
export function startRecordingEvents(): () => void {
  return onIosRecordingEvent((event) => {
    const store = useMobileStore.getState();
    switch (event.event) {
      case "started":
        store.setRecording({ status: "recording", startedAt: Date.now(), elapsedSecs: 0, level: 0, interrupted: false });
        return;
      case "tick":
        store.setRecording({ elapsedSecs: event.elapsedSecs, level: event.level });
        return;
      case "paused":
        store.setRecording({ status: "paused", level: 0 });
        return;
      case "resumed":
        store.setRecording({ status: "recording", interrupted: false });
        return;
      case "interrupted":
        // Began: paused by the system. Ended without a resume: still paused,
        // and the island says why.
        store.setRecording({ status: "paused", interrupted: true, level: 0 });
        return;
      case "route":
        // Kept recording on the new route; nothing to change.
        return;
      case "finished":
        // The recorder stopped ITSELF — a media-services reset — rather than
        // being stopped through `stopRecording`. Nothing has been finalised:
        // the audio is in the staging folder. Ask where things stand, which
        // finds it and raises the keep-or-discard question now instead of at
        // the next launch.
        store.setRecording({ ...IDLE, micPermission: store.recording.micPermission });
        void syncRecordingState();
        return;
      case "error":
        void reportActionError(t("recording.failed", { error: event.message }));
        return;
    }
  });
}

const IDLE = { status: "idle" as const, startedAt: null, elapsedSecs: 0, level: 0, interrupted: false, orphan: null };

/** Ask the native recorder where things stand (launch, foreground). */
export async function syncRecordingState(): Promise<void> {
  try {
    const s = await iosRecordingState();
    useMobileStore.getState().setRecording({
      status: s.status,
      elapsedSecs: s.elapsedSecs,
      level: s.level,
      interrupted: s.interrupted,
      micPermission: s.micPermission,
      orphan: s.orphan ?? null,
    });
  } catch {
    // No native side (desktop dev, tests).
  }
}

export async function startRecording(language?: string | null): Promise<void> {
  const store = useMobileStore.getState();
  if (store.recording.status !== "idle") return;
  // The article is NOT stopped here. One owner of the audio session still
  // holds, but the hand-over belongs to the native side, which performs it
  // only once the checks that can fail without the session have passed
  // (#932). Stopping speech here made every one of those failures — a
  // near-full phone being the ordinary one — tear down the reading before
  // anything had been attempted: `SpeechPlayer.stop()` clears the paragraph
  // array, so there was nothing left to resume and the listener's place was
  // gone. When native does stop speech it emits `finished`, which the speech
  // controller already follows into the store, so the session still clears
  // itself — just not before the recording exists.
  try {
    // The lock screen and Control Center show this while the app is away.
    await iosRecordingStart(language, {
      title: t("recording.nowPlaying"),
      subtitle: t("recording.nowPlayingHint"),
    });
    // The `started` event follows; set the status now so the island shows
    // before the first tick.
    store.setRecording({ status: "recording", startedAt: Date.now(), elapsedSecs: 0, level: 0, interrupted: false, micPermission: "granted" });
  } catch (err) {
    const message = String(err);
    log.error("recording", `start failed: ${message}`);
    // Said natively first, like every other outcome here: a recording is
    // started from the browser, whose screens are native, and a toast is
    // drawn by the web view behind them.
    if (message.includes("microphone-denied")) {
      store.setRecording({ micPermission: "denied" });
      try {
        const chosen = await iosContextMenu({
          title: t("recording.micDenied"),
          items: [{ id: "settings", title: t("recording.openSettings") }],
        });
        if (chosen === "settings") void iosOpenSettings().catch(() => {});
      } catch {
        toast.error(t("recording.micDenied"), {
          action: { label: t("recording.openSettings"), onClick: () => void iosOpenSettings().catch(() => {}) },
        });
      }
    } else if (message.includes("low-disk-space")) {
      await reportActionError(t("recording.lowDisk"));
    } else {
      await reportActionError(t("recording.failed", { error: message }));
    }
  }
}

export function pauseRecording(): void {
  void iosRecordingPause().catch(() => {});
}

export function resumeRecording(): void {
  void iosRecordingResume().catch(() => {});
}

/** Under five seconds is a slip of the finger: ask before keeping nothing. */
export const DISCARD_UNDER_SECS = 5;

/**
 * The discard question, asked natively.
 *
 * It lives HERE rather than at the call site because it used to live at one
 * call site only: the browser passed it, the Reader did not, and since the
 * recorder deliberately keeps running while an article is open, stopping from
 * the Reader silently saved every accidental two-second recording instead of
 * offering to throw it away. A default no caller can forget is the fix.
 */
async function askWhetherToDiscard(): Promise<boolean> {
  try {
    const chosen = await iosContextMenu({
      title: t("recording.discardTitle"),
      items: [
        { id: "discard", title: t("recording.discard"), destructive: true },
        { id: "keep", title: t("recording.keep") },
      ],
    });
    return chosen === "discard";
  } catch {
    return window.confirm(t("recording.discardTitle"));
  }
}

export async function stopRecording(options: { confirmDiscard?: () => Promise<boolean> } = {}): Promise<string | null> {
  const store = useMobileStore.getState();
  if (store.recording.status === "idle") return null;
  let discard = false;
  if (store.recording.elapsedSecs < DISCARD_UNDER_SECS) {
    discard = await (options.confirmDiscard ?? askWhetherToDiscard)();
  }
  store.setRecording({ status: "finalizing" });
  try {
    const { relPath } = await iosRecordingStop(discard);
    store.setRecording({ ...IDLE, micPermission: store.recording.micPermission });
    if (relPath) {
      // Wherever the stop came from — the browser's island or the Reader's —
      // the listing has to learn of the new recording. HERE, in the one
      // function every stop goes through, for the same reason the discard
      // question lives here: a call site that forgets is how this broke.
      announceLibraryChanged(relPath);
      sayDone(t("recording.saved"));
    }
    return relPath;
  } catch (err) {
    store.setRecording({ ...IDLE, micPermission: store.recording.micPermission });
    await reportActionError(t("recording.failed", { error: String(err) }));
    // A failed finalise leaves the audio in the staging folder. Offer it back
    // now rather than at the next launch.
    void syncRecordingState();
    return null;
  }
}

/** Keep or discard what a force-quit left behind. */
export async function recoverRecording(action: "keep" | "discard"): Promise<string | null> {
  const store = useMobileStore.getState();
  const orphan = store.recording.orphan;
  if (!orphan) return null;
  try {
    const relPath = await iosRecordingRecover(action, orphan.dir);
    store.setRecording({ orphan: null });
    if (relPath) {
      announceLibraryChanged(relPath);
      sayDone(t("recording.saved"));
    }
    return relPath;
  } catch (err) {
    await reportActionError(t("recording.failed", { error: String(err) }));
    return null;
  }
}

/**
 * Ask the keep-or-discard question NATIVELY.
 *
 * `RecoverRecordingSheet` is drawn by the web view, and at launch the screen
 * on top is Home — a native screen, with the web view not on screen behind
 * it. The sheet was there and could not be seen, so an interrupted recording
 * stayed in its staging folder for good. The native action sheet is drawn
 * above every screen.
 *
 * Resolves `false` when there is no native layer to ask with, which is the
 * web sheet's cue to ask instead. A sheet dismissed without an answer decides
 * nothing: the audio stays where it is and the question returns at the next
 * launch.
 */
export async function offerRecoveryNatively(): Promise<boolean> {
  const store = useMobileStore.getState();
  const orphan = store.recording.orphan;
  if (!orphan) return true;
  let chosen: string | null;
  try {
    chosen = await iosContextMenu({
      title: `${t("recording.recoverTitle")}\n\n${t(orphan.readable ? "recording.recoverBody" : "recording.recoverUnreadable")}`,
      items: [
        ...(orphan.readable ? [{ id: "keep", title: t("recording.keep") }] : []),
        { id: "discard", title: t("recording.discard"), destructive: true },
      ],
    });
  } catch {
    return false;
  }
  if (chosen === "keep" || chosen === "discard") await recoverRecording(chosen);
  else store.setRecording({ orphan: null });
  return true;
}

/** "02:14" — pause-aware seconds from the native tick. */
export function formatElapsed(secs: number): string {
  const total = Math.max(0, Math.floor(secs));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** The island's spec, or `undefined` when nothing is recording. */
export function recorderChromeSpec(): import("@/lib/ios-api").IosChromeRecorder | undefined {
  const r = useMobileStore.getState().recording;
  if (r.status === "idle") return undefined;
  return {
    elapsed: formatElapsed(r.elapsedSecs),
    paused: r.status === "paused" || r.status === "finalizing",
    level: r.level,
    interrupted: r.interrupted,
    interruptedLabel: t("recording.interrupted"),
  };
}
