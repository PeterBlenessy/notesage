import { useMemo } from "react";
import {
  AUDIO_SKIP_SECS,
  audioChromeSpec,
  cycleAudioRate,
  pauseAudio,
  resumeAudio,
  skipAudio,
  stopAudio,
} from "@/lib/audio-controller";
import type { IosChromeAudio } from "@/lib/ios-api";
import { useLocale } from "@/lib/useLocale";
import { useMobileStore } from "@/stores/mobile-store";

/**
 * The audio transport, as a screen declares it to the native chrome.
 *
 * Playback belongs to the app, so BOTH screens — the browser and the Reader —
 * declare the same island with the same actions; this is the one place that
 * says what they are, so the two cannot drift.
 *
 * Subscribes to the session field by field, and never to its position. The
 * position changes every second and the native island reads it for itself; a
 * selector returning the session object would re-render a 1,900-line Reader
 * once a second to re-declare a spec that had not changed.
 */
export function useAudioChrome(): {
  /** `undefined` when nothing is playing — the slot is simply not declared. */
  spec: IosChromeAudio | undefined;
  /** Handlers for the island's `notesage:chrome` ids. */
  actions: Record<string, () => void>;
  active: boolean;
} {
  const locale = useLocale();
  const status = useMobileStore((s) => s.audio?.status ?? null);
  const playing = useMobileStore((s) => s.audio?.playing ?? false);
  const rate = useMobileStore((s) => s.audio?.rate ?? 1);
  const durationSecs = useMobileStore((s) => s.audio?.durationSecs ?? 0);

  const spec = useMemo(
    () => (status === null ? undefined : audioChromeSpec({ status, playing, rate, durationSecs })),
    // `locale`: the island's VoiceOver words are in the spec, already
    // translated, so a language change has to rebuild it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [status, playing, rate, durationSecs, locale],
  );

  return { spec, actions: AUDIO_CHROME_ACTIONS, active: status !== null };
}

/** Stable: every handler reads the store when it runs. */
const AUDIO_CHROME_ACTIONS: Record<string, () => void> = {
  "audio-toggle": () => (useMobileStore.getState().audio?.playing ? pauseAudio() : resumeAudio()),
  "audio-back": () => skipAudio(-AUDIO_SKIP_SECS),
  "audio-forward": () => skipAudio(AUDIO_SKIP_SECS),
  "audio-rate": () => cycleAudioRate(),
  "audio-close": () => stopAudio(),
};
