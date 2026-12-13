import { create } from "zustand";
import { convertFileSrc } from "@tauri-apps/api/core";
import { toast } from "sonner";

import { t } from "@/lib/i18n";
import { log } from "@/lib/logger";
import { tauriApi } from "@/lib/tauri";

/**
 * Playing a recording on the desktop.
 *
 * ONE audio element for the whole app: the card in the list, the recording's
 * own page and the bar over a transcript document are three views of the same
 * player, so starting a second recording stops the first, and leaving the
 * Recordings list does not stop the sound.
 *
 * The audio is read through the asset protocol, which already covers the
 * library and every opened project (`allow_asset_dir`), and answers range
 * requests — an hour of WAV is streamed, not loaded.
 */

/** What the player needs to know about a recording. */
export interface PlayableRecording {
  /** The recording's folder: its identity. */
  dir: string;
  audioPath: string;
  title: string;
  /** From the manifest, shown until the file itself reports a length. */
  durationSecs: number | null;
}

export const PLAYBACK_RATES = [1, 1.25, 1.5, 2, 0.75] as const;
export const SKIP_SECS = 15;

interface RecordingPlayerStore {
  current: PlayableRecording | null;
  playing: boolean;
  /** Seconds into `current`. */
  position: number;
  /** Seconds; 0 while unknown. */
  duration: number;
  rate: number;

  /** Play `recording`, or pause it if it is the one playing. */
  toggle: (recording: PlayableRecording) => void;
  /** Play `recording` from `secs` — a click on a line of the transcript. */
  playFrom: (recording: PlayableRecording, secs: number) => void;
  pause: () => void;
  seek: (secs: number) => void;
  skip: (deltaSecs: number) => void;
  cycleRate: () => void;
  /** Stop and forget the recording: its files are going away. */
  stop: (dir?: string) => void;
}

let audio: HTMLAudioElement | null = null;
/** A position asked for before the file had reported its length. */
let pendingSeek: number | null = null;
/** Where each recording was left, for this run of the app. */
const leftAt = new Map<string, number>();

function finite(value: number, fallback: number): number {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function element(): HTMLAudioElement {
  if (audio) return audio;
  const el = new Audio();
  el.preload = "metadata";
  const set = useRecordingPlayerStore.setState;
  const get = useRecordingPlayerStore.getState;
  el.addEventListener("loadedmetadata", () => {
    if (pendingSeek !== null) {
      el.currentTime = pendingSeek;
      pendingSeek = null;
    }
    set({ duration: finite(el.duration, get().duration) });
  });
  el.addEventListener("durationchange", () => set({ duration: finite(el.duration, get().duration) }));
  el.addEventListener("timeupdate", () => {
    // Until the pending position is applied the element still reports 0.
    if (pendingSeek !== null) return;
    const position = finite(el.currentTime, 0);
    const current = get().current;
    if (current) leftAt.set(current.dir, position);
    set({ position });
  });
  el.addEventListener("play", () => set({ playing: true }));
  el.addEventListener("pause", () => set({ playing: false }));
  el.addEventListener("ended", () => {
    const current = get().current;
    if (current) leftAt.delete(current.dir);
    set({ playing: false });
  });
  el.addEventListener("error", () => {
    // Clearing `src` on stop also lands here; that is not a failure.
    if (!get().current) return;
    log.warn("recording-player", "audio element error", { code: el.error?.code });
    set({ playing: false });
    void explainFailure(get().current?.audioPath ?? null);
  });
  audio = el;
  return el;
}

/**
 * Why did it not play? A transcribed recording made on another device can
 * have its audio in iCloud and not on this disk; the list does not check that
 * for every row, so it is found out here. Ask for the download and say so,
 * rather than report a failure the user cannot act on.
 */
async function explainFailure(audioPath: string | null): Promise<void> {
  if (audioPath) {
    const file = await tauriApi.audioFileStatus(audioPath).catch(() => null);
    if (file && file.exists && !file.local) {
      void tauriApi.icloudEnsureDownloaded(audioPath).catch(() => undefined);
      toast.error(t("recordings.playNotDownloaded"));
      return;
    }
  }
  toast.error(t("recordings.playFailed"));
}

function start(el: HTMLAudioElement): void {
  void el.play().catch((err: unknown) => {
    // A newer play() or a pause() interrupting this one is not a failure.
    if (err instanceof DOMException && err.name === "AbortError") return;
    log.warn("recording-player", "play() rejected", { error: String(err) });
    toast.error(t("recordings.playFailed"));
    useRecordingPlayerStore.setState({ playing: false });
  });
}

/** Point the element at `recording`; `true` when it was already loaded. */
function load(recording: PlayableRecording, at: number | null): boolean {
  const el = element();
  const state = useRecordingPlayerStore.getState();
  const same = state.current?.dir === recording.dir && state.current.audioPath === recording.audioPath;
  if (same) {
    if (state.current !== recording) useRecordingPlayerStore.setState({ current: recording });
    return true;
  }
  el.pause();
  const position = at ?? leftAt.get(recording.dir) ?? 0;
  pendingSeek = position > 0 ? position : null;
  el.src = convertFileSrc(recording.audioPath);
  el.playbackRate = state.rate;
  useRecordingPlayerStore.setState({
    current: recording,
    playing: false,
    position,
    duration: finite(recording.durationSecs ?? 0, 0),
  });
  return false;
}

function moveTo(secs: number): void {
  const el = element();
  const { duration } = useRecordingPlayerStore.getState();
  const target = Math.max(0, duration > 0 ? Math.min(secs, duration) : secs);
  if (el.readyState >= 1) {
    el.currentTime = target;
    pendingSeek = null;
  } else {
    pendingSeek = target;
  }
  useRecordingPlayerStore.setState({ position: target });
}

export const useRecordingPlayerStore = create<RecordingPlayerStore>((set, get) => ({
  current: null,
  playing: false,
  position: 0,
  duration: 0,
  rate: 1,

  toggle: (recording) => {
    const el = element();
    const loaded = load(recording, null);
    if (loaded && !el.paused) {
      el.pause();
      return;
    }
    // Finished last time: start over rather than play nothing.
    const { duration, position } = get();
    if (loaded && duration > 0 && position >= duration - 0.25) moveTo(0);
    start(el);
  },

  playFrom: (recording, secs) => {
    const el = element();
    if (load(recording, secs)) moveTo(secs);
    start(el);
  },

  pause: () => audio?.pause(),

  seek: (secs) => {
    if (get().current) moveTo(secs);
  },

  skip: (deltaSecs) => {
    if (get().current) moveTo(get().position + deltaSecs);
  },

  cycleRate: () => {
    const index = PLAYBACK_RATES.indexOf(get().rate as (typeof PLAYBACK_RATES)[number]);
    const rate = PLAYBACK_RATES[(index + 1) % PLAYBACK_RATES.length];
    if (audio) audio.playbackRate = rate;
    set({ rate });
  },

  stop: (dir) => {
    const current = get().current;
    if (!current || (dir !== undefined && current.dir !== dir)) return;
    leftAt.delete(current.dir);
    pendingSeek = null;
    set({ current: null, playing: false, position: 0, duration: 0 });
    if (audio) {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    }
  },
}));

/** Test seam: drop the element so each test starts with a fresh one. */
export function resetRecordingPlayerForTests(): void {
  audio?.pause();
  audio = null;
  pendingSeek = null;
  leftAt.clear();
  useRecordingPlayerStore.setState({ current: null, playing: false, position: 0, duration: 0, rate: 1 });
}
