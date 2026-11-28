import { useEffect, useRef, type RefObject } from "react";
import { seekAudio } from "@/lib/audio-controller";
import { useMobileStore } from "@/stores/mobile-store";

/**
 * Listening to a recording while reading its transcript: tap a paragraph to
 * hear it, and see which paragraph is being heard.
 *
 * Driven by the transcript NOTE, not by `segments.json`. The Mac writes a
 * `[hh:mm:ss]` marker at the head of every speaker turn and at least once a
 * minute (`renderTranscriptBody`), and the Reader already renders the note —
 * so the markers are in the DOM with nothing more to read, parse or keep in
 * step. The price is granularity: the unit is a marked paragraph, not a
 * sentence. A paragraph with no marker (a pause inside a long turn) belongs
 * to the marked one before it, and tapping it does nothing.
 *
 * Nothing here touches the document: an attribute on a `<p>` the Reader
 * already rendered, and a click listener on its container.
 */

/** The marker, as the Mac writes it. Hours may run past two digits in
 *  principle; minutes and seconds never past 59. */
const MARKER = /\[(\d{1,3}):([0-5]\d):([0-5]\d)\]/;

/** How far into a paragraph a marker may sit and still be its heading: room
 *  for a speaker's name before it, not for a sentence that merely quotes a
 *  time. */
const LEAD_CHARS = 80;

/** Set on the paragraph being heard. Styled in `globals.css`. */
export const AUDIO_CURRENT_ATTR = "data-audio-current";

export interface TranscriptCue {
  element: HTMLElement;
  /** Seconds from the start of the recording. */
  secs: number;
}

/** The time a paragraph is marked with, or `null` when it carries no marker
 *  in its lead. */
export function markerSeconds(text: string): number | null {
  const match = MARKER.exec(text.slice(0, LEAD_CHARS));
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

/** Every marked paragraph under `root`, in document order. */
export function indexTranscript(root: ParentNode): TranscriptCue[] {
  const cues: TranscriptCue[] = [];
  for (const element of root.querySelectorAll<HTMLElement>("p")) {
    const secs = markerSeconds(element.textContent ?? "");
    if (secs !== null) cues.push({ element, secs });
  }
  return cues;
}

/**
 * The paragraph being heard at `positionSecs`: the last one whose marker has
 * been reached. `null` before the first marker.
 *
 * Not assumed sorted. A transcript's markers do run forward, but a note the
 * user has edited need not, and the latest marker not after the position is
 * the right answer either way.
 */
export function cueAt(cues: readonly TranscriptCue[], positionSecs: number): TranscriptCue | null {
  let current: TranscriptCue | null = null;
  for (const cue of cues) {
    if (cue.secs <= positionSecs && (current === null || cue.secs >= current.secs)) current = cue;
  }
  return current;
}

/**
 * The cue a tap landed on, or `null` when the tap was not on a marked
 * paragraph — or was on something with a job of its own. A link must still
 * be a link.
 */
export function cueForTarget(cues: readonly TranscriptCue[], target: EventTarget | null): TranscriptCue | null {
  if (!(target instanceof Element)) return null;
  if (target.closest("a, button, input, textarea, select, summary, [contenteditable='true']")) return null;
  const paragraph = target.closest("p");
  if (!paragraph) return null;
  return cues.find((cue) => cue.element === paragraph) ?? null;
}

/**
 * Wire a rendered transcript to the recording it belongs to.
 *
 * `audioRelPath` is the recording's audio file, or `null` when the open
 * document is not a transcript. Everything is inert unless THAT recording is
 * the one playing: an ordinary note is never made tappable, and a transcript
 * is only while its own sound is running — reading it stays reading.
 *
 * `contentKey` changes whenever the Reader replaces the rendered markup (a
 * new document, a theme flip, a save), which is when the paragraph index has
 * to be rebuilt.
 */
export function useTranscriptAudio(
  rootRef: RefObject<HTMLElement | null>,
  contentKey: unknown,
  audioRelPath: string | null,
): void {
  const active = useMobileStore(
    (s) => audioRelPath !== null && s.audio !== null && s.audio.relPath === audioRelPath && s.audio.status === "ready",
  );
  const cuesRef = useRef<TranscriptCue[]>([]);

  // Declared first: effects run in order, and the two below read the index.
  useEffect(() => {
    const root = rootRef.current;
    cuesRef.current = root && active ? indexTranscript(root) : [];
  }, [rootRef, contentKey, active]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || !active) return;
    const onClick = (event: MouseEvent) => {
      // A tap that ends a text selection is a selection, not a seek.
      if (window.getSelection()?.toString()) return;
      const cue = cueForTarget(cuesRef.current, event.target);
      if (cue) seekAudio(cue.secs);
    };
    root.addEventListener("click", onClick);
    return () => root.removeEventListener("click", onClick);
  }, [rootRef, contentKey, active]);

  useEffect(() => {
    if (!active || audioRelPath === null) return;
    let current: HTMLElement | null = null;
    const show = (positionSecs: number) => {
      const next = cueAt(cuesRef.current, positionSecs)?.element ?? null;
      if (next === current) return;
      current?.removeAttribute(AUDIO_CURRENT_ATTR);
      next?.setAttribute(AUDIO_CURRENT_ATTR, "");
      current = next;
    };
    show(useMobileStore.getState().audio?.positionSecs ?? 0);
    // A subscription, not a selector: the position changes every second, and
    // moving an attribute does not need the Reader to render.
    const unsubscribe = useMobileStore.subscribe((s) => {
      if (s.audio && s.audio.relPath === audioRelPath) show(s.audio.positionSecs);
    });
    return () => {
      unsubscribe();
      current?.removeAttribute(AUDIO_CURRENT_ATTR);
    };
  }, [contentKey, active, audioRelPath]);
}
