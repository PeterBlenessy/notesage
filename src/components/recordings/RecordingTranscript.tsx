import { memo, useEffect, useRef } from "react";

import { t } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { activeTurnIndex, formatPlayhead, type Turn } from "@/lib/transcription/turns";
import { useRecordingPlayerStore, type PlayableRecording } from "@/stores/recording-player-store";

/**
 * A transcript that follows the sound.
 *
 * Each turn is a button: clicking it plays the recording from there. The turn
 * being spoken is marked, and while the recording plays it is kept in view —
 * inside the transcript's own scroll box when it has one (`scrollBox`), else
 * in the column. Without audio on this disk the turns are plain text.
 */

const TurnRow = memo(function TurnRow({
  turn,
  active,
  recording,
}: {
  turn: Turn;
  active: boolean;
  recording: PlayableRecording | null;
}) {
  const body = (
    <>
      <span className="w-14 shrink-0 pt-px text-[11px] text-muted-foreground tabular-nums">
        {formatPlayhead(turn.start)}
      </span>
      <span className="min-w-0 flex-1">
        {turn.name && <span className="mr-1.5 font-medium text-foreground">{turn.name}</span>}
        <span className={active ? "text-foreground" : "text-foreground/80"}>{turn.text}</span>
      </span>
    </>
  );
  const className = cn(
    "flex w-full gap-2 rounded-md px-2 py-1.5 text-left text-[13px] leading-relaxed",
    active && "bg-muted",
  );
  if (!recording) {
    return (
      <div className={className} data-testid="transcript-turn" data-active={active ? "true" : "false"}>
        {body}
      </div>
    );
  }
  return (
    <button
      type="button"
      className={cn(
        className,
        "transition-colors duration-150 hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
      )}
      aria-current={active ? "true" : undefined}
      aria-label={t("recordings.playFromTurn", {
        time: formatPlayhead(turn.start),
        speaker: turn.name ?? "",
        text: turn.text,
      }).replace(/\s+/g, " ")}
      data-testid="transcript-turn"
      data-active={active ? "true" : "false"}
      onClick={() => useRecordingPlayerStore.getState().playFrom(recording, turn.start)}
    >
      {body}
    </button>
  );
});

export function RecordingTranscript({
  turns,
  recording,
  dir,
  scrollBox = false,
  className,
}: {
  turns: readonly Turn[];
  /** `null` when the audio cannot be played here: the text is still shown. */
  recording: PlayableRecording | null;
  dir: string;
  /** The transcript scrolls inside itself (the card) instead of with the column (the page). */
  scrollBox?: boolean;
  className?: string;
}) {
  const active = useRecordingPlayerStore((s) =>
    s.current?.dir === dir && (s.playing || s.position > 0) ? activeTurnIndex(turns, s.position) : -1,
  );
  const playing = useRecordingPlayerStore((s) => s.playing && s.current?.dir === dir);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!playing || active < 0) return;
    const row = boxRef.current?.querySelector<HTMLElement>(`[data-turn-index="${active}"]`);
    if (!row) return;
    if (scrollBox) {
      // Only the box moves: `scrollIntoView` would also scroll the list behind it.
      const box = boxRef.current;
      if (!box) return;
      const top = row.offsetTop - box.offsetTop;
      if (top < box.scrollTop || top + row.offsetHeight > box.scrollTop + box.clientHeight) {
        box.scrollTop = Math.max(0, top - box.clientHeight / 3);
      }
    } else if (typeof row.scrollIntoView === "function") {
      row.scrollIntoView({ block: "nearest" });
    }
  }, [active, playing, scrollBox]);

  return (
    <div
      ref={boxRef}
      className={cn("relative flex flex-col", scrollBox && "max-h-64 overflow-y-auto", className)}
      data-testid="recording-transcript"
    >
      {turns.map((turn, index) => (
        <div key={`${turn.start}-${index}`} data-turn-index={index}>
          <TurnRow turn={turn} active={index === active} recording={recording} />
        </div>
      ))}
    </div>
  );
}
