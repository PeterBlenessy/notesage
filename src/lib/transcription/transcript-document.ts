import { tauriApi } from '@/lib/tauri';
import { parseFrontmatter, serializeFrontmatter, type Frontmatter } from '@/lib/frontmatter';
import {
  basename,
  dirname,
  findAudioFile,
  joinPath,
  readRecordingManifest,
  recordingTitle,
} from '@/lib/transcription/bundle';
import { RECORDING_MANIFEST } from '@/lib/transcription/manifest';
import { TRANSCRIPT_NOTE_TYPE } from '@/lib/transcription/render-transcript';
import { listBundleFiles } from '@/lib/transcription/transcript-files';
import type { PlayableRecording } from '@/stores/recording-player-store';

/**
 * A transcript as a document of its own, and the way back from a document to
 * the recording it came from.
 *
 * The transcript a recording is given lives INSIDE the recording's folder and
 * is regenerated when the speakers are renamed or the recording is transcribed
 * again. "Save as document" makes a COPY somewhere else — a project, the
 * library — that is an ordinary note: nothing rewrites it. The copy carries
 * one extra frontmatter key, `recording`, naming the folder it came from, and
 * that is what puts the player over it when it is opened.
 */

/** The frontmatter key of a saved transcript that names its recording. */
export const RECORDING_REF_KEY = 'recording';

function normalise(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * How a document refers to a recording: relative to the library when the
 * recording is in it (so the reference survives the library being reached
 * under another path, as it is on a second Mac), else the full path.
 */
export function recordingRef(bundleDir: string, notesRoot: string | null): string {
  const dir = normalise(bundleDir);
  const root = notesRoot ? normalise(notesRoot) : null;
  return root && dir.startsWith(`${root}/`) ? dir.slice(root.length + 1) : dir;
}

/** The folder a `recording` reference points at; `null` when it cannot be one. */
export function resolveRecordingRef(ref: unknown, notesRoot: string | null): string | null {
  if (typeof ref !== 'string') return null;
  const value = normalise(ref.trim());
  if (!value || value.split('/').includes('..')) return null;
  if (value.startsWith('/')) return value;
  return notesRoot ? joinPath(normalise(notesRoot), value) : null;
}

/** `<title>.md`, or `<title> 2.md`, … — the first name not taken in `destDir`. */
async function freeDocumentPath(destDir: string, title: string): Promise<string> {
  const safe = title.replace(/[/\\:]/g, '-').trim() || 'Transcript';
  for (let n = 1; n < 1000; n++) {
    const path = joinPath(destDir, n === 1 ? `${safe}.md` : `${safe} ${n}.md`);
    if (!(await tauriApi.pathExists(path))) return path;
  }
  throw new Error(`No free file name for "${safe}" in ${destDir}`);
}

export interface TranscriptSource {
  dir: string;
  title: string;
  transcriptPath: string | null;
}

/**
 * Copy a recording's transcript to `destDir` as a note of its own. Returns
 * the new file's path. The copy gets its own identity (no `id` carried over)
 * and the `recording` reference.
 */
export async function saveTranscriptAsDocument(
  source: TranscriptSource,
  destDir: string,
  notesRoot: string | null,
): Promise<string> {
  if (!source.transcriptPath) throw new Error('This recording has no transcript yet.');
  const markdown = await tauriApi.readFile(source.transcriptPath);
  const { frontmatter, content } = parseFrontmatter(markdown);
  const next: Frontmatter = { ...(frontmatter ?? {}) };
  delete next.id;
  next[RECORDING_REF_KEY] = recordingRef(source.dir, notesRoot);
  const path = await freeDocumentPath(destDir, source.title);
  await tauriApi.writeFile(path, serializeFrontmatter(next, content));
  return path;
}

/**
 * The recording a document belongs to, or `null`.
 *
 * Two ways to belong: the document says so (`recording:` — a saved copy), or
 * it is a transcript note sitting in a recording's own folder. Only a note
 * typed as a transcript costs a folder listing; every other document is
 * answered from its frontmatter alone.
 */
export async function recordingForDocument(
  filePath: string,
  frontmatter: Frontmatter | null | undefined,
  notesRoot: string | null,
): Promise<PlayableRecording | null> {
  if (!frontmatter) return null;
  const referenced = resolveRecordingRef(frontmatter[RECORDING_REF_KEY], notesRoot);
  const dir = referenced ?? (frontmatter.type === TRANSCRIPT_NOTE_TYPE ? dirname(filePath) : null);
  if (!dir) return null;
  let names: string[];
  try {
    names = await listBundleFiles(dir);
  } catch {
    return null;
  }
  const audio = findAudioFile(names);
  if (!audio) return null;
  const manifest = names.includes(RECORDING_MANIFEST) ? await readRecordingManifest(dir) : null;
  return {
    dir,
    audioPath: joinPath(dir, audio),
    title: recordingTitle(dir, manifest) || basename(dir),
    durationSecs: manifest && manifest.durationSecs > 0 ? manifest.durationSecs : null,
  };
}
