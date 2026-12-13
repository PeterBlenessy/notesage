import { useEffect, useState } from "react";

import { basename } from "@/lib/transcription/bundle";
import { defaultSpeakerNames, readSegments, readSpeakers } from "@/lib/transcription/transcript-files";
import { groupTurns, type Turn } from "@/lib/transcription/turns";

export interface LoadedTranscript {
  /** `null` until the first read finishes. */
  turns: Turn[] | null;
  failed: boolean;
}

/**
 * A recording's transcript as turns, read from its `segments.json` and
 * `speakers.json`.
 *
 * `version` is whatever changes when the files may have: the caller passes the
 * bundle object of the list, which is a new object after every reload. The
 * previous turns stay on screen while the new ones are read, so a reload does
 * not blank a transcript someone is reading.
 */
export function useRecordingTranscript(
  dir: string | null,
  transcriptPath: string | null,
  version: unknown,
): LoadedTranscript {
  const [state, setState] = useState<{ dir: string | null; turns: Turn[] | null; failed: boolean }>({
    dir: null,
    turns: null,
    failed: false,
  });

  useEffect(() => {
    if (!dir || !transcriptPath) return;
    let cancelled = false;
    void Promise.all([readSegments(dir, basename(transcriptPath)), readSpeakers(dir)])
      .then(([{ segments }, speakers]) => {
        if (cancelled) return;
        setState({ dir, turns: groupTurns(segments, speakers, { defaultNames: defaultSpeakerNames() }), failed: false });
      })
      .catch(() => {
        if (!cancelled) setState({ dir, turns: null, failed: true });
      });
    return () => {
      cancelled = true;
    };
  }, [dir, transcriptPath, version]);

  // Another recording's turns are never shown under this one's name.
  if (!dir || !transcriptPath || state.dir !== dir) return { turns: null, failed: false };
  return { turns: state.turns, failed: state.failed };
}
