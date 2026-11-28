import { iosListDirectory, iosReadFile } from "@/lib/ios-api";
import { RECORDINGS_FOLDER_NAME } from "@/lib/notes-root";
import { RECORDING_MANIFEST, parseRecordingManifest, type RecordingManifest } from "@/lib/transcription/manifest";
import type { AudioSession } from "@/stores/mobile-store";

/**
 * A recording as the phone plays it: which audio file, and what to call it.
 *
 * A recording is a FOLDER (`Recordings/Recording <stamp>/`) holding
 * `recording.json`, the audio, and — once the Mac has been at it — a
 * transcript note with its `segments.json` and `speakers.json`. The layout is
 * the desktop's (`docs/handoff/2026-11-25-recording/CONTRACT-NOTE-library.md`);
 * everything here only READS it.
 */

/**
 * Audio the in-app player opens, by extension. Must match
 * `libraryIsAudioFile` in `LibraryOrdering.swift`: a row that offers Play
 * natively and an "unsupported" card here is a bug report. Video stays with
 * QuickLook, and so does anything `AVAudioPlayer` cannot decode (`.ogg`).
 */
export const PLAYABLE_AUDIO_EXTENSIONS = ["m4a", "mp3", "wav", "aac", "aiff", "aif", "caf", "flac"];

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

function stemOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

export function isPlayableAudioName(name: string): boolean {
  return PLAYABLE_AUDIO_EXTENSIONS.includes(extensionOf(name));
}

/** The desktop's rule: a folder holding a manifest or an `audio.*` file is a
 *  recording, whatever it is called and wherever it has been filed. */
export function isRecordingListing(names: readonly string[]): boolean {
  return names.some((name) => name === RECORDING_MANIFEST || (stemOf(name) === "audio" && isPlayableAudioName(name)));
}

/**
 * Does this row get the Play control?
 *
 * An audio file always does. A FOLDER does when it is a recording — and the
 * web listing cannot see inside a folder, so here that means "directly inside
 * `Recordings/`", which is where every recording is made. This is the web
 * fallback's rule only: on a device the rows are native, and the native
 * listing looks inside each folder for a manifest or an `audio.*`
 * (`LibraryAccess.recordingBundles`), so a recording filed elsewhere is still
 * recognised there. A folder that turns out to hold no audio says so when
 * Play is tapped.
 */
export function isPlayableEntry(entry: { name: string; path: string; is_directory?: boolean }): boolean {
  if (!entry.is_directory) return isPlayableAudioName(entry.name);
  return parentOf(entry.path) === RECORDINGS_FOLDER_NAME;
}

/** Is `session` the one this row started — by the row itself, or by the audio
 *  file it resolved to? A recording's folder row and the `audio.m4a` inside
 *  it are the same recording. */
export function isAudioRow(session: AudioSession | null, rowRelPath: string): session is AudioSession {
  return session !== null && (session.rowRelPath === rowRelPath || session.relPath === rowRelPath);
}

/**
 * How much of the ring is filled, in hundredths.
 *
 * Quantised on purpose. The position moves every second, and both the web
 * row and the native row redraw when this number changes — once a second for
 * an hour would be 3,600 redraws to move a ring by a pixel. A hundredth is
 * finer than the ring can show.
 */
export function audioRingFraction(positionSecs: number, durationSecs: number): number {
  if (!(durationSecs > 0)) return 0;
  return Math.round(Math.min(1, Math.max(0, positionSecs / durationSecs)) * 100) / 100;
}

export type BundleAudioChoice ="manifest" | "mix" | "track-mix" | "mic" | "system";

export interface BundleAudio {
  /** Basename inside the bundle. */
  file: string;
  /** Why this file: which rule picked it. */
  choice: BundleAudioChoice;
}

/**
 * Which file in a recording is the one to play.
 *
 * In order:
 *
 *  1. the file the manifest names as `audio.file` — the producer's own answer,
 *     and for a Mac recording of both sources it is the MIX;
 *  2. `audio.*` by name, for a bundle with no readable manifest. `.wav` before
 *     `.m4a` when both exist: the desktop treats a same-named `.m4a` beside a
 *     `.wav` as an unverified leftover of an encode that did not finish;
 *  3. a track the manifest marks as the mix;
 *  4. `mic.*`, then `system.*` — a bundle that lost its mix still has the
 *     user's own side of the conversation, which beats playing nothing.
 *
 * `null` when the folder holds no audio the player can open.
 */
export function pickBundleAudio(names: readonly string[], manifest: RecordingManifest | null): BundleAudio | null {
  const present = new Set(names);
  const playable = (file: string | undefined): file is string =>
    typeof file === "string" && present.has(file) && isPlayableAudioName(file);

  const named = manifest?.audio?.file;
  if (playable(named)) return { file: named, choice: "manifest" };

  const byStem = (stem: string): string | null => {
    const candidates = names.filter((name) => stemOf(name) === stem && isPlayableAudioName(name));
    if (candidates.length === 0) return null;
    return candidates.find((name) => extensionOf(name) === "wav") ?? candidates.slice().sort()[0];
  };

  const mix = byStem("audio");
  if (mix) return { file: mix, choice: "mix" };

  const trackMix = manifest?.tracks?.find((track) => track.role === "mix")?.file;
  if (playable(trackMix)) return { file: trackMix, choice: "track-mix" };

  const mic = byStem("mic");
  if (mic) return { file: mic, choice: "mic" };
  const system = byStem("system");
  if (system) return { file: system, choice: "system" };
  return null;
}

export interface ResolvedRecording {
  /** The audio file, relative to the library root: what the player opens and
   *  what a remembered position is keyed by. */
  audioRelPath: string;
  /** What the lock screen and the transport call it. */
  title: string;
  /** The recording's folder, or `null` for a lone audio file. */
  bundleRelPath: string | null;
}

function parentOf(relPath: string): string {
  const slash = relPath.lastIndexOf("/");
  return slash < 0 ? "" : relPath.slice(0, slash);
}

function baseOf(relPath: string): string {
  return relPath.slice(relPath.lastIndexOf("/") + 1);
}

/** The file names in a folder; `null` when it cannot be listed. */
async function namesIn(relPath: string): Promise<string[] | null> {
  try {
    const entries = await iosListDirectory(relPath);
    return entries.filter((entry) => !entry.is_directory).map((entry) => entry.name);
  } catch {
    return null;
  }
}

/** The manifest, when there is one and it can be read. An evicted or
 *  malformed manifest is not a reason to refuse to play the audio. */
async function manifestIn(bundleRelPath: string, names: readonly string[]): Promise<RecordingManifest | null> {
  if (!names.includes(RECORDING_MANIFEST)) return null;
  try {
    return parseRecordingManifest(await iosReadFile(`${bundleRelPath}/${RECORDING_MANIFEST}`));
  } catch {
    return null;
  }
}

async function resolveBundle(bundleRelPath: string): Promise<ResolvedRecording | null> {
  const names = await namesIn(bundleRelPath);
  if (!names) return null;
  const manifest = await manifestIn(bundleRelPath, names);
  const audio = pickBundleAudio(names, manifest);
  if (!audio) return null;
  return {
    audioRelPath: `${bundleRelPath}/${audio.file}`,
    title: manifest?.title?.trim() || baseOf(bundleRelPath),
    bundleRelPath,
  };
}

/**
 * What tapping Play on `relPath` means.
 *
 * `relPath` is either an audio file — played as it is, with no read at all —
 * or a recording's folder, which is listed to find its audio. `null` when
 * there is nothing to play.
 */
export async function resolveRecording(relPath: string): Promise<ResolvedRecording | null> {
  const name = baseOf(relPath);
  if (isPlayableAudioName(name)) {
    const parent = parentOf(relPath);
    // `audio.m4a` says nothing; the folder it sits in is the recording's name.
    const generic = ["audio", "mic", "system"].includes(stemOf(name));
    return {
      audioRelPath: relPath,
      title: generic && parent ? baseOf(parent) : stemOf(name),
      bundleRelPath: generic && parent ? parent : null,
    };
  }
  return resolveBundle(relPath);
}

/**
 * The recording a DOCUMENT belongs to — a transcript opened in the Reader —
 * or `null` when its folder is not a recording.
 *
 * One listing per opened note that sits in a folder. A note at the library
 * root is never part of a recording and costs nothing.
 */
export async function recordingForDocument(relPath: string): Promise<ResolvedRecording | null> {
  const parent = parentOf(relPath);
  if (!parent) return null;
  const names = await namesIn(parent);
  if (!names || !isRecordingListing(names)) return null;
  return resolveBundle(parent);
}
