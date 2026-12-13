import { AudioLines, ChevronLeft, FileText } from "lucide-react";

import { Button } from "@/components/ui/button";
import type { RecordingBundle } from "@/stores/recordings-store";
import { t } from "@/lib/i18n";
import { formatPlayhead, talkTimes } from "@/lib/transcription/turns";
import { PlayerTransport, toPlayable } from "./RecordingPlayer";
import { RecordingTranscript } from "./RecordingTranscript";
import { useRecordingTranscript } from "./useRecordingTranscript";
import {
  RecordingJobButtons,
  RecordingMenu,
  RecordingStatus,
  SpeakerHint,
  useRecordingState,
  type RecordingHandlers,
} from "./recording-parts";

/**
 * One recording as a place of its own: the sound and what was said in it,
 * together. The player stays at the top of the column while the transcript
 * scrolls under it; the turn being spoken is marked and kept in view, and
 * every turn is somewhere the sound can be started from.
 *
 * The text here is for listening along. Correcting it is done in the
 * transcript note ("Open as document"), which is the one copy of the text.
 */
export function RecordingPage({
  bundle,
  handlers,
  onBack,
  onAnnounce,
}: {
  bundle: RecordingBundle;
  handlers: RecordingHandlers;
  onBack: () => void;
  onAnnounce: (message: string) => void;
}) {
  const state = useRecordingState(bundle, onAnnounce);
  const { facts, status, title } = state;
  const recording = toPlayable(bundle);
  const { turns, failed } = useRecordingTranscript(bundle.dir, bundle.transcriptPath, bundle);
  const talk = turns ? talkTimes(turns) : [];
  const canIdentify = Boolean(bundle.transcriptPath && bundle.audioPath && !bundle.hasTeamsTranscript);

  return (
    <div className="mx-auto flex min-h-full w-full max-w-4xl flex-col px-6 pb-36 pt-4" data-testid="recording-page">
      <div>
        <Button
          variant="ghost"
          size="sm"
          className="-ml-2 h-7 gap-1 text-xs text-muted-foreground"
          data-testid="recording-page-back"
          onClick={onBack}
        >
          <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
          {t("recordings.backToList")}
        </Button>
      </div>

      <header className="mt-2 flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-64">
          <h1 className="font-serif text-[22px] font-semibold leading-tight text-foreground">{title}</h1>
          <p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
            {facts.map((fact, i) => (
              <span key={i} className="inline-flex items-center gap-1.5">
                {i > 0 && <span aria-hidden="true">·</span>}
                {fact}
              </span>
            ))}
          </p>
        </div>
        <div className="-mr-2 flex shrink-0 flex-wrap items-center justify-end gap-1">
          {canIdentify && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1.5 text-xs"
              disabled={state.busy}
              onClick={() => handlers.onDialog("identify", bundle)}
            >
              <AudioLines className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
              {t("speakers.identify")}
            </Button>
          )}
          {bundle.transcriptPath && (
            <Button variant="ghost" size="sm" className="h-7 gap-1.5 text-xs" onClick={() => handlers.onOpen(bundle)}>
              <FileText className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
              {t("recordings.openAsDocument")}
            </Button>
          )}
          <RecordingMenu bundle={bundle} state={state} handlers={handlers} />
        </div>
      </header>

      {/* Stays put while the transcript scrolls under it. */}
      <div className="sticky top-0 z-10 -mx-2 mt-3 rounded-md border border-border bg-background/95 px-3 py-2 backdrop-blur-sm">
        {recording ? (
          <PlayerTransport recording={recording} />
        ) : (
          <p className="py-1 text-xs text-muted-foreground">{t("recordings.audioNotHere")}</p>
        )}
      </div>

      {(status !== "done" || state.busy) && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <RecordingStatus state={state} />
          <div className="flex shrink-0 items-center gap-1">
            <RecordingJobButtons bundle={bundle} state={state} handlers={handlers} />
          </div>
        </div>
      )}

      <SpeakerHint bundle={bundle} handlers={handlers} />

      {talk.length > 0 && (
        <ul className="mt-3 flex flex-wrap gap-1.5" aria-label={t("recordings.speakers")} data-testid="recording-talk-times">
          {talk.map((entry) => (
            <li
              key={entry.speaker}
              className="rounded-full border border-border px-2.5 py-0.5 text-xs text-muted-foreground tabular-nums"
            >
              {t("recordings.talkTime", { name: entry.name, time: formatPlayhead(entry.secs) })}
            </li>
          ))}
        </ul>
      )}

      <section className="mt-4" aria-label={t("recordings.transcript")}>
        {!bundle.transcriptPath ? (
          <p className="py-8 text-center text-sm text-muted-foreground">{t("recordings.transcriptNone")}</p>
        ) : turns === null && !failed ? (
          <p className="py-8 text-center text-sm text-muted-foreground">{t("recordings.transcriptLoading")}</p>
        ) : !turns || turns.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">{t("recordings.transcriptEmpty")}</p>
        ) : (
          <RecordingTranscript turns={turns} recording={recording} dir={bundle.dir} className="-mx-2" />
        )}
      </section>
    </div>
  );
}
