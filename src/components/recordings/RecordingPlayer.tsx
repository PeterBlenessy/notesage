import { Pause, Play, RotateCcw, RotateCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { formatPlayhead } from "@/lib/transcription/turns";
import { SKIP_SECS, useRecordingPlayerStore, type PlayableRecording } from "@/stores/recording-player-store";
import type { RecordingBundle } from "@/stores/recordings-store";

/**
 * The controls of the one recording player, in the sizes its three places
 * need: a round button on a card, a scrubber under it, a full transport on
 * the recording's page and over a transcript document.
 *
 * Every piece reads the player through a selector of primitives, so the
 * position ticking four times a second re-renders the scrubber of the
 * recording that is playing and nothing else in a list of hundreds.
 */

/** A recording the player can open, or `null` while its audio is not on this disk. */
export function toPlayable(bundle: RecordingBundle): PlayableRecording | null {
  if (!bundle.audioPath || bundle.status === "downloading") return null;
  return { dir: bundle.dir, audioPath: bundle.audioPath, title: bundle.title, durationSecs: bundle.durationSecs };
}

function named(action: string, title: string): string {
  return t("recordings.actionNamed", { action, title });
}

export function PlayToggle({
  recording,
  size = "md",
  className,
}: {
  recording: PlayableRecording;
  size?: "md" | "lg";
  className?: string;
}) {
  const playing = useRecordingPlayerStore((s) => s.playing && s.current?.dir === recording.dir);
  const label = playing ? t("recordings.pause") : t("recordings.play");
  const Icon = playing ? Pause : Play;
  return (
    <Button
      type="button"
      variant="outline"
      size="icon-sm"
      className={cn("shrink-0 rounded-full", size === "lg" ? "h-10 w-10" : "h-8 w-8", className)}
      aria-label={named(label, recording.title)}
      aria-pressed={playing}
      data-testid="recording-play"
      data-playing={playing ? "true" : "false"}
      onClick={() => useRecordingPlayerStore.getState().toggle(recording)}
    >
      <Icon
        className={cn("fill-current", size === "lg" ? "h-4 w-4" : "h-3.5 w-3.5", !playing && "translate-x-px")}
        strokeWidth={1.5}
        aria-hidden="true"
      />
    </Button>
  );
}

/** Position, a slider over the whole recording, and its length. */
export function PlayerScrubber({ recording, className }: { recording: PlayableRecording; className?: string }) {
  const position = useRecordingPlayerStore((s) => (s.current?.dir === recording.dir ? s.position : 0));
  const duration = useRecordingPlayerStore((s) =>
    s.current?.dir === recording.dir && s.duration > 0 ? s.duration : (recording.durationSecs ?? 0),
  );
  const max = Math.max(duration, position, 1);
  return (
    <div className={cn("flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground tabular-nums", className)}>
      <span className="shrink-0" data-testid="recording-position">
        {formatPlayhead(position)}
      </span>
      <Slider
        value={[Math.min(position, max)]}
        min={0}
        max={max}
        step={1}
        className="min-w-16 flex-1"
        aria-label={named(t("recordings.position"), recording.title)}
        aria-valuetext={t("recordings.positionOf", {
          position: formatPlayhead(position),
          duration: formatPlayhead(duration),
        })}
        data-testid="recording-scrubber"
        onValueChange={([value]) => {
          const player = useRecordingPlayerStore.getState();
          if (player.current?.dir === recording.dir) player.seek(value);
          else player.playFrom(recording, value);
        }}
      />
      <span className="shrink-0">{duration > 0 ? formatPlayhead(duration) : "–:––"}</span>
    </div>
  );
}

/** Play, back and forward 15 seconds, the scrubber, and the speed. */
export function PlayerTransport({ recording, className }: { recording: PlayableRecording; className?: string }) {
  const rate = useRecordingPlayerStore((s) => s.rate);
  const skip = (delta: number) => {
    const player = useRecordingPlayerStore.getState();
    if (player.current?.dir !== recording.dir) player.playFrom(recording, Math.max(0, delta));
    else player.skip(delta);
  };
  return (
    <div className={cn("flex min-w-0 items-center gap-2", className)} data-testid="recording-transport">
      <PlayToggle recording={recording} size="lg" />
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="h-8 w-8 shrink-0"
        aria-label={t("recordings.back15")}
        onClick={() => skip(-SKIP_SECS)}
      >
        <RotateCcw className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="h-8 w-8 shrink-0"
        aria-label={t("recordings.forward15")}
        onClick={() => skip(SKIP_SECS)}
      >
        <RotateCw className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
      </Button>
      <PlayerScrubber recording={recording} className="flex-1" />
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 w-12 shrink-0 px-0 text-xs tabular-nums"
        aria-label={t("recordings.speed", { rate: String(rate) })}
        data-testid="recording-rate"
        onClick={() => useRecordingPlayerStore.getState().cycleRate()}
      >
        {`${rate}×`}
      </Button>
    </div>
  );
}
