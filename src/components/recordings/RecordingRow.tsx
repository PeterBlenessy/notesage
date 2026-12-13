import { memo } from "react";
import { ChevronDown } from "lucide-react";

import { Button } from "@/components/ui/button";
import type { RecordingBundle } from "@/stores/recordings-store";
import { useRecordingPlayerStore } from "@/stores/recording-player-store";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { PlayToggle, PlayerScrubber, toPlayable } from "./RecordingPlayer";
import { RecordingTranscript } from "./RecordingTranscript";
import { useRecordingTranscript } from "./useRecordingTranscript";
import {
  RecordingJobButtons,
  RecordingMenu,
  RecordingStatus,
  SourceIcon,
  SpeakerHint,
  useRecordingState,
  type RecordingHandlers,
} from "./recording-parts";

export type { RowDialog } from "./recording-parts";

export interface RecordingRowProps {
  bundle: RecordingBundle;
  handlers: RecordingHandlers;
  /** The transcript is showing inside this card. */
  expanded: boolean;
  onToggleExpanded: (bundle: RecordingBundle) => void;
  /** Called with a sentence when the row's status CHANGES, for the view's live region. */
  onAnnounce: (message: string) => void;
  /** Position among ALL rows, for assistive tech: a windowed list mounts only some of them. */
  posInSet: number;
  setSize: number;
}

/** The transcript inside a card: read only while the card is open. */
function InlineTranscript({ bundle, handlers }: { bundle: RecordingBundle; handlers: RecordingHandlers }) {
  const { turns, failed } = useRecordingTranscript(bundle.dir, bundle.transcriptPath, bundle);
  const recording = toPlayable(bundle);
  return (
    <div className="mt-2 rounded-md border border-border/70 bg-background/60 p-1.5" data-testid="recording-inline">
      {turns === null && !failed ? (
        <p className="px-2 py-3 text-xs text-muted-foreground">{t("recordings.transcriptLoading")}</p>
      ) : !turns || turns.length === 0 ? (
        <p className="px-2 py-3 text-xs text-muted-foreground">{t("recordings.transcriptEmpty")}</p>
      ) : (
        <RecordingTranscript turns={turns} recording={recording} dir={bundle.dir} scrollBox />
      )}
      <div className="mt-1 flex flex-wrap items-center justify-end gap-1 border-t border-border/70 px-1 pt-1.5">
        <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => handlers.onOpenPage(bundle)}>
          {t("recordings.openRecording")}
        </Button>
        <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => handlers.onOpen(bundle)}>
          {t("recordings.openAsDocument")}
        </Button>
      </div>
    </div>
  );
}

/**
 * One recording.
 *
 * The card says what the recording IS (name, when, how long, how big, what
 * was captured, in which language, who speaks) and what state it is honestly
 * in. It plays the recording where it stands, and opens its transcript in
 * place; the name leads to the recording's own page.
 *
 * Every action names the recording in its accessible name: "Play: Weekly
 * sync", not forty buttons all called "Play".
 */
export const RecordingRow = memo(function RecordingRow({
  bundle,
  handlers,
  expanded,
  onToggleExpanded,
  onAnnounce,
  posInSet,
  setSize,
}: RecordingRowProps) {
  const state = useRecordingState(bundle, onAnnounce);
  const { status, facts, named, title } = state;
  const recording = toPlayable(bundle);
  // The scrubber appears once this recording has been started, and stays while it is the one loaded.
  const loaded = useRecordingPlayerStore((s) => s.current?.dir === bundle.dir);
  const hasTranscript = Boolean(bundle.transcriptPath);
  const transcriptLabel = expanded ? t("recordings.hideTranscript") : t("recordings.showTranscript");

  return (
    <div
      role="listitem"
      aria-posinset={posInSet}
      aria-setsize={setSize}
      className="rounded-md border border-border px-4 py-3 transition-colors duration-150 hover:bg-muted/30"
      data-testid="recording-row"
      data-status={status}
      data-dir={bundle.dir}
      data-expanded={expanded ? "true" : "false"}
    >
      <div className="flex items-start gap-3">
        {recording ? <PlayToggle recording={recording} className="-ml-1 mt-px" /> : <SourceIcon bundle={bundle} />}
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <h3 className="min-w-0 truncate text-sm font-medium text-foreground" title={title}>
              <button
                type="button"
                className="max-w-full truncate rounded-sm text-left underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="recording-open-page"
                onClick={() => handlers.onOpenPage(bundle)}
              >
                {title}
              </button>
            </h3>
          </div>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
            {facts.map((fact, i) => (
              <span key={i} className="inline-flex items-center gap-1.5">
                {i > 0 && <span aria-hidden="true">·</span>}
                {fact}
              </span>
            ))}
          </p>
          {bundle.speakers.length > 0 && (
            <p className="mt-0.5 truncate text-xs text-muted-foreground" data-testid="recording-speakers">
              {t("recordings.speakersList", { names: bundle.speakers.join(", ") })}
            </p>
          )}

          <SpeakerHint bundle={bundle} handlers={handlers} />

          {recording && loaded && <PlayerScrubber recording={recording} className="mt-2 max-w-xl" />}

          {/* Status on the left, what can be done about it on the right, on
              one line; the actions drop below when the status is a long
              sentence (a failure's reason) or the column is narrow. */}
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <RecordingStatus state={state} />

            <div className="-mr-2 flex shrink-0 flex-wrap items-center justify-end gap-1">
              {hasTranscript && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1 text-xs"
                  aria-label={named(transcriptLabel)}
                  aria-expanded={expanded}
                  data-testid="recording-transcript-toggle"
                  onClick={() => onToggleExpanded(bundle)}
                >
                  {t("recordings.transcript")}
                  <ChevronDown
                    className={cn(
                      "h-3 w-3 transition-transform duration-150 motion-reduce:transition-none",
                      expanded && "rotate-180",
                    )}
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                </Button>
              )}
              <RecordingJobButtons bundle={bundle} state={state} handlers={handlers} />
              <RecordingMenu bundle={bundle} state={state} handlers={handlers} />
            </div>
          </div>

          {expanded && hasTranscript && <InlineTranscript bundle={bundle} handlers={handlers} />}
        </div>
      </div>
    </div>
  );
});

/** Gap between rows, and a first guess at a row's height for the windowed list. */
export const ROW_GAP_PX = 8;
export const ROW_ESTIMATE_PX = 118;
