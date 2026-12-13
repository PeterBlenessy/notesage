import { useEffect, useState } from "react";
import { AudioLines, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { t } from "@/lib/i18n";
import { resolveNotesRoot } from "@/lib/notes-root";
import { recordingForDocument, RECORDING_REF_KEY } from "@/lib/transcription/transcript-document";
import { useEditorStore } from "@/stores/editor-store";
import { useRecordingPlayerStore, type PlayableRecording } from "@/stores/recording-player-store";
import { useRecordingsStore } from "@/stores/recordings-store";
import { useSettingsStore } from "@/stores/settings-store";
import { PlayToggle, PlayerScrubber } from "./RecordingPlayer";

/**
 * The player, over a document.
 *
 * Shown in two cases. The open document BELONGS to a recording — it is the
 * recording's transcript, or a copy saved from one (`recording:` in its
 * frontmatter): the bar is how the text and its sound stay together outside
 * the Recordings list, and its name is the way back to the recording. Or a
 * recording is loaded in the player while some other document is open: sound
 * that keeps playing after its controls scrolled away is sound that cannot be
 * stopped, so the controls follow.
 */

function libraryRoot(): string | null {
  const settings = useSettingsStore.getState();
  return settings.icloudNotesagePath ?? resolveNotesRoot(settings.notesRootPath, settings.homeDir);
}

/** The recording the active document belongs to, resolved off the render path. */
function useDocumentRecording(): PlayableRecording | null {
  const filePath = useEditorStore((s) => s.openDocuments.find((d) => d.id === s.activeTabId)?.filePath ?? null);
  // Primitives, so typing in the document does not re-run the lookup.
  const ref = useEditorStore((s) => {
    const raw = s.openDocuments.find((d) => d.id === s.activeTabId)?.frontmatter?.[RECORDING_REF_KEY];
    return typeof raw === "string" ? raw : null;
  });
  const type = useEditorStore((s) => {
    const raw = s.openDocuments.find((d) => d.id === s.activeTabId)?.frontmatter?.type;
    return typeof raw === "string" ? raw : null;
  });
  const [found, setFound] = useState<{ filePath: string; recording: PlayableRecording | null } | null>(null);

  useEffect(() => {
    if (!filePath || (!ref && !type)) return;
    let cancelled = false;
    const frontmatter = { ...(ref ? { [RECORDING_REF_KEY]: ref } : {}), ...(type ? { type } : {}) };
    void recordingForDocument(filePath, frontmatter, libraryRoot())
      .then((recording) => {
        if (!cancelled) setFound({ filePath, recording });
      })
      .catch(() => {
        if (!cancelled) setFound({ filePath, recording: null });
      });
    return () => {
      cancelled = true;
    };
  }, [filePath, ref, type]);

  if (!filePath || (!ref && !type) || found?.filePath !== filePath) return null;
  return found.recording;
}

export function RecordingDocumentBar() {
  const own = useDocumentRecording();
  const loaded = useRecordingPlayerStore((s) => s.current);
  const rate = useRecordingPlayerStore((s) => s.rate);
  const recordingsDir = useRecordingsStore((s) => s.dir);
  // The document's own recording wins; otherwise whatever is in the player.
  const recording = own ?? loaded;
  if (!recording) return null;

  const title = recording.title;
  // The recording's page lists what is in the Recordings folder. Before the
  // list has ever been read its folder is unknown, and the page finds out.
  const inList = recordingsDir === null || recording.dir.startsWith(`${recordingsDir}/`);

  return (
    <div
      className="flex shrink-0 items-center gap-3 border-b border-border bg-background px-4 py-1.5"
      role="region"
      aria-label={t("recordings.nowPlaying", { title })}
      data-testid="recording-document-bar"
    >
      <PlayToggle recording={recording} />
      {inList ? (
        <button
          type="button"
          className="flex min-w-0 max-w-[40%] items-center gap-1.5 rounded-sm text-xs text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={t("recordings.showRecording", { title })}
          data-testid="recording-document-bar-open"
          onClick={() => useRecordingsStore.getState().openRecording(recording.dir)}
        >
          <AudioLines className="h-3.5 w-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} aria-hidden="true" />
          <span className="truncate">{title}</span>
        </button>
      ) : (
        <span className="flex min-w-0 max-w-[40%] items-center gap-1.5 text-xs text-foreground">
          <AudioLines className="h-3.5 w-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} aria-hidden="true" />
          <span className="truncate">{title}</span>
        </span>
      )}
      <PlayerScrubber recording={recording} className="flex-1" />
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 w-12 shrink-0 px-0 text-xs tabular-nums"
        aria-label={t("recordings.speed", { rate: String(rate) })}
        onClick={() => useRecordingPlayerStore.getState().cycleRate()}
      >
        {`${rate}×`}
      </Button>
      {/* The document's own bar has nothing to close: it is part of the document. */}
      {!own && (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="h-7 w-7 shrink-0"
          aria-label={t("recordings.stopPlayback")}
          data-testid="recording-document-bar-close"
          onClick={() => useRecordingPlayerStore.getState().stop()}
        >
          <X className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}
