import { speakerDisplayName, type Segment, type SpeakerNames } from '@/lib/transcription/segments';

/**
 * A transcript as the recording's own page shows it: a list of TURNS, each a
 * place the sound can be started from.
 *
 * The transcript note groups the same segments into paragraphs for reading
 * (`renderTranscriptBody`); this groups them for LISTENING. The rules are the
 * note's, so the page and the note break in the same places: a new turn when
 * the speaker changes, when nobody is credited and there is a pause, and about
 * once a minute inside a long stretch of one voice.
 */
export interface Turn {
  /** Seconds from the start of the audio. */
  start: number;
  end: number;
  /** The speaker's LABEL (`me`, `speaker-2`, a Teams name), or `null`. */
  speaker: string | null;
  /** What to call the speaker, or `null` when nobody is credited. */
  name: string | null;
  text: string;
}

export interface GroupTurnsOptions {
  defaultNames?: SpeakerNames;
  /** A new turn at least this often. Default 60 s. */
  maxTurnSecs?: number;
  /** Without speakers, a silence longer than this starts a new turn. Default 2 s. */
  pauseSecs?: number;
}

export function groupTurns(
  segments: readonly Segment[],
  speakers: SpeakerNames = {},
  opts: GroupTurnsOptions = {},
): Turn[] {
  const maxTurn = opts.maxTurnSecs ?? 60;
  const pause = opts.pauseSecs ?? 2;
  const defaults = opts.defaultNames ?? {};
  const spoken = segments.filter((s) => s.text.trim().length > 0);
  const withSpeakers = spoken.some((s) => s.speaker);

  const turns: Turn[] = [];
  let current: Turn | null = null;
  let prev: Segment | null = null;
  for (const seg of spoken) {
    const speaker = seg.speaker ?? null;
    const speakerChanged = current !== null && withSpeakers && current.speaker !== speaker;
    const paused = prev !== null && !withSpeakers && seg.start - prev.end > pause;
    const tooLong = current !== null && seg.start - current.start >= maxTurn;
    if (current === null || speakerChanged || paused || tooLong) {
      current = {
        start: seg.start,
        end: seg.end,
        speaker,
        name: speaker ? speakerDisplayName(speaker, speakers, defaults) : null,
        text: seg.text.trim(),
      };
      turns.push(current);
    } else {
      current.text = `${current.text} ${seg.text.trim()}`;
      current.end = Math.max(current.end, seg.end);
    }
    prev = seg;
  }
  return turns;
}

/**
 * The turn being spoken at `position`: the last one that has started. `-1`
 * before the first. A silence between two turns still belongs to the one
 * before it, so the highlight never blinks off mid-recording.
 */
export function activeTurnIndex(turns: readonly Turn[], position: number): number {
  let lo = 0;
  let hi = turns.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (turns[mid].start <= position) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

export interface TalkTime {
  speaker: string;
  name: string;
  secs: number;
}

/** How long each credited speaker talks, longest first. */
export function talkTimes(turns: readonly Turn[]): TalkTime[] {
  const byLabel = new Map<string, TalkTime>();
  for (const turn of turns) {
    if (!turn.speaker || !turn.name) continue;
    const entry = byLabel.get(turn.speaker) ?? { speaker: turn.speaker, name: turn.name, secs: 0 };
    entry.secs += Math.max(0, turn.end - turn.start);
    byLabel.set(turn.speaker, entry);
  }
  return [...byLabel.values()].sort((a, b) => b.secs - a.secs);
}

/** `m:ss` under an hour, `h:mm:ss` over: a position in a recording. */
export function formatPlayhead(secs: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(secs) ? secs : 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}
