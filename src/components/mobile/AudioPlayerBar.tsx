import { Loader2, Pause, Play, RotateCcw, RotateCw, X } from "lucide-react";
import {
  AUDIO_SKIP_SECS,
  audioPositionText,
  cycleAudioRate,
  formatAudioRate,
  pauseAudio,
  resumeAudio,
  seekAudio,
  skipAudio,
  stopAudio,
} from "@/lib/audio-controller";
import { t } from "@/lib/i18n";
import { formatElapsed } from "@/lib/recording-controller";
import { useLocale } from "@/lib/useLocale";
import { useMobileStore } from "@/stores/mobile-store";
import { Island } from "./Chrome";

/**
 * The audio transport's web fallback (desktop dev, tests, builds without the
 * native layer): a scrubber with the elapsed and total time over back 15 s,
 * play/pause, forward 15 s, speed and close. Native builds draw the same
 * thing as a glass island over the web view (`GlassAudioPlayer`), which is
 * the only form that stays visible over a native folder screen.
 *
 * Mounted by both the browser and the Reader, like `RecordingBar`: playback
 * belongs to the app, not to the screen it was started from.
 */
export function AudioPlayerBar() {
  useLocale();
  const session = useMobileStore((s) => s.audio);
  if (!session) return null;

  const loading = session.status !== "ready";
  const duration = session.durationSecs;
  const position = Math.min(session.positionSecs, duration || session.positionSecs);

  return (
    <Island corner="bottom-center" className="w-[calc(100vw-1.5rem)] max-w-96 flex-col !items-stretch gap-0 px-3 py-1.5">
      <div role="group" aria-label={t("audio.player")} className="flex flex-col">
        {loading ? (
          <p
            className="py-1.5 text-center text-[length:calc(0.8125rem*var(--ns-a11y-scale,1))] text-muted-foreground"
            role="status"
          >
            {t(session.status === "downloading" ? "audio.downloading" : "audio.loading")}
          </p>
        ) : (
          <div className="flex items-center gap-2">
            <span className="min-w-[2.75rem] text-[length:calc(0.75rem*var(--ns-a11y-scale,1))] tabular-nums text-muted-foreground" aria-hidden>
              {formatElapsed(position)}
            </span>
            <input
              type="range"
              className="h-11 min-w-0 flex-1 accent-foreground"
              min={0}
              max={Math.max(1, Math.floor(duration))}
              step={1}
              value={Math.floor(position)}
              aria-label={t("audio.position")}
              aria-valuetext={audioPositionText(position, duration)}
              onChange={(event) => seekAudio(Number(event.target.value))}
            />
            <span className="min-w-[2.75rem] text-right text-[length:calc(0.75rem*var(--ns-a11y-scale,1))] tabular-nums text-muted-foreground" aria-hidden>
              {formatElapsed(duration)}
            </span>
          </div>
        )}
        <div className="flex items-center justify-between">
          <BarButton
            label={t("audio.back", { seconds: AUDIO_SKIP_SECS })}
            disabled={loading}
            onClick={() => skipAudio(-AUDIO_SKIP_SECS)}
          >
            <RotateCcw strokeWidth={1.5} className="h-5 w-5" />
          </BarButton>
          {loading ? (
            <span className="flex h-11 w-12 items-center justify-center" aria-hidden>
              <Loader2 strokeWidth={1.5} className="h-5 w-5 animate-spin text-muted-foreground" />
            </span>
          ) : (
            <BarButton
              label={session.playing ? t("audio.pause") : t("audio.play")}
              wide
              onClick={() => (session.playing ? pauseAudio() : resumeAudio())}
            >
              {session.playing ? (
                <Pause strokeWidth={1.5} className="h-6 w-6" fill="currentColor" />
              ) : (
                <Play strokeWidth={1.5} className="h-6 w-6" fill="currentColor" />
              )}
            </BarButton>
          )}
          <BarButton
            label={t("audio.forward", { seconds: AUDIO_SKIP_SECS })}
            disabled={loading}
            onClick={() => skipAudio(AUDIO_SKIP_SECS)}
          >
            <RotateCw strokeWidth={1.5} className="h-5 w-5" />
          </BarButton>
          <BarButton label={`${t("audio.speed")}, ${formatAudioRate(session.rate)}`} onClick={cycleAudioRate}>
            <span className="text-[length:calc(0.75rem*var(--ns-a11y-scale,1))] font-medium tabular-nums">
              {formatAudioRate(session.rate)}
            </span>
          </BarButton>
          <BarButton label={t("audio.close")} onClick={stopAudio}>
            <X strokeWidth={1.5} className="h-5 w-5" />
          </BarButton>
        </div>
      </div>
    </Island>
  );
}

function BarButton({
  label,
  onClick,
  wide,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  wide?: boolean;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      // 44pt minimum touch target, as on the read-aloud transport.
      className={`ios-press-row flex min-h-11 items-center justify-center rounded-full text-foreground disabled:opacity-40 ${
        wide ? "min-w-12" : "min-w-11"
      }`}
    >
      {children}
    </button>
  );
}
