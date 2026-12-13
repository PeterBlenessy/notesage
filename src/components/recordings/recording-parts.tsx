import { useEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  AlertTriangle,
  AudioLines,
  Captions,
  Check,
  ChevronDown,
  CloudDownload,
  FileAudio,
  FilePlus2,
  FileText,
  FolderInput,
  FolderOpen,
  Loader2,
  Mic,
  MonitorSpeaker,
  MoreHorizontal,
  Pencil,
  Sparkles,
  Trash2,
  Users,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { RerunTranscriptionMenu, type RerunChoice } from "@/components/activity/cards/RerunTranscriptionMenu";
import { useActivityStore, type AgentTask } from "@/stores/activity-store";
import { useSpeakersStore } from "@/stores/speakers-store";
import type { RecordingBundle } from "@/stores/recordings-store";
import { getFormatLocale, t } from "@/lib/i18n";
import { basename } from "@/lib/transcription/bundle";
import { describeTranscriptionError } from "@/lib/transcription/errors";
import { formatBytes } from "@/lib/transcription/format";
import { isQueuedJob, jobStatusText, jobTimingText } from "@/lib/transcription/job-status";
import { speechLanguageLabel } from "@/lib/transcription/languages";
import { formatRecordingLength } from "@/lib/transcription/segments";
import { useNow } from "./useNow";

/**
 * What a recording's card and a recording's page have in common: the honest
 * state of the recording, the line that says it, the buttons that act on it
 * and the menu of everything else. Two places show a recording; neither may
 * disagree with the other about what state it is in.
 */

export type RowDialog = "rename" | "delete" | "speakers" | "identify" | "teams";

/** Everything a person can do to a recording, as the view implements it. */
export interface RecordingHandlers {
  projects: ReadonlyArray<{ path: string }>;
  /** Open the transcript note in the editor. */
  onOpen: (bundle: RecordingBundle) => void;
  /** Open the recording's own page. */
  onOpenPage: (bundle: RecordingBundle) => void;
  /** Copy the transcript out as a document; `null` is the library itself. */
  onSaveAsDocument: (bundle: RecordingBundle, projectPath: string | null) => void;
  onTranscribe: (bundle: RecordingBundle, choice: Partial<RerunChoice>) => void;
  onCancel: (taskId: string) => void;
  onMove: (bundle: RecordingBundle, projectPath: string) => void;
  onReveal: (bundle: RecordingBundle) => void;
  onDialog: (kind: RowDialog, bundle: RecordingBundle) => void;
}

/** What this Mac's own job for the recording is doing, as primitives. */
interface LiveJob {
  id: string | null;
  state: "none" | "queued" | "running" | "interrupted" | "failed";
  progress: number;
  stage: AgentTask["transcriptionStage"];
  runStartedAt: number | undefined;
  anchorAt: number | undefined;
  anchorPercent: number | undefined;
  error: string | undefined;
}

const NO_JOB: LiveJob = {
  id: null,
  state: "none",
  progress: 0,
  stage: undefined,
  runStartedAt: undefined,
  anchorAt: undefined,
  anchorPercent: undefined,
  error: undefined,
};

function sourceLabel(bundle: RecordingBundle): string | null {
  switch (bundle.source) {
    case "microphone":
      return t("recordings.sourceMicrophone");
    case "system":
      return t("recordings.sourceSystem");
    case "both":
      return t("recordings.sourceBoth");
    case "import":
      return bundle.originalName
        ? t("recordings.sourceImportedFrom", { name: bundle.originalName })
        : t("recordings.sourceImported");
    default:
      return null;
  }
}

export function SourceIcon({ bundle }: { bundle: RecordingBundle }) {
  const Icon = bundle.source === "import" ? FileAudio : bundle.source === "system" ? MonitorSpeaker : Mic;
  return (
    <Icon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground/70" strokeWidth={1.5} aria-hidden="true" />
  );
}

export type RecordingStatusKind =
  | "queued"
  | "running"
  | "elsewhere"
  | "done"
  | "failed"
  | "downloading"
  | "not-transcribed";

/**
 * The state of one recording.
 *
 * A job running on this Mac is read live from the activity store through a
 * selector of primitives, so a progress tick re-renders the one card or page
 * showing it and nothing else. `onAnnounce` is called with a sentence when
 * the state CHANGES, for a live region; never with the ticking percent.
 */
export function useRecordingState(bundle: RecordingBundle, onAnnounce?: (message: string) => void) {
  const audioPath = bundle.audioPath;
  const job = useActivityStore(
    useShallow((s): LiveJob => {
      if (!audioPath) return NO_JOB;
      const task = s.tasks.find((x) => x.kind === "transcription" && x.audioPath === audioPath);
      if (!task) return NO_JOB;
      if (task.status === "running") {
        return {
          id: task.id,
          state: isQueuedJob(task, s.tasks) ? "queued" : "running",
          progress: task.progress ?? 0,
          stage: task.transcriptionStage,
          runStartedAt: task.runStartedAt,
          anchorAt: task.progressAnchorAt,
          anchorPercent: task.progressAnchorPercent,
          error: undefined,
        };
      }
      if (task.status === "error") {
        return { ...NO_JOB, id: task.id, state: task.interrupted ? "interrupted" : "failed", error: task.errorMessage };
      }
      return { ...NO_JOB, id: task.id };
    }),
  );
  const busy = job.state === "queued" || job.state === "running";
  const now = useNow(job.state === "running");

  const locale = getFormatLocale();
  const title = bundle.title;
  const started = bundle.startedAt ? new Date(bundle.startedAt) : null;
  const when =
    started && !Number.isNaN(started.getTime())
      ? started.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })
      : null;
  const named = (action: string) => t("recordings.actionNamed", { action, title });

  // The honest status, in this order: what this Mac is doing right now wins
  // over what the folder said when it was last listed.
  const status: "queued" | "running" | "elsewhere" | "done" | "failed" | "downloading" | "not-transcribed" = busy
    ? (job.state as "queued" | "running")
    : bundle.status === "done"
      ? "done"
      : bundle.status === "downloading"
        ? "downloading"
        : bundle.status === "running"
          ? "elsewhere"
          : bundle.status === "failed" || job.state === "failed" || job.state === "interrupted"
            ? "failed"
            : "not-transcribed";
  const failure =
    status === "failed"
      ? describeTranscriptionError(job.state === "interrupted" ? "interrupted" : (job.error ?? bundle.error))
      : null;

  const statusText =
    status === "queued" || status === "running"
      ? jobStatusText({ queued: status === "queued", stage: job.stage, progress: job.progress })
      : status === "elsewhere"
        ? t("recordings.statusElsewhere", { device: bundle.transcribedOn ?? "" })
        : status === "done"
          ? t("recordings.statusDone")
          : status === "downloading"
            ? t("recordings.statusDownloading")
            : status === "failed"
              ? t("recordings.statusFailed")
              : t("recordings.statusNotTranscribed");
  // What a screen reader is told when the state changes: the state, never the
  // ticking percent.
  const spoken =
    status === "running" ? t("activity.transcribing") : status === "failed" && failure ? `${statusText}: ${failure}` : statusText;
  const lastSpoken = useRef(spoken);
  useEffect(() => {
    if (lastSpoken.current === spoken) return;
    lastSpoken.current = spoken;
    onAnnounce?.(`${title}: ${spoken}`);
  }, [spoken, title, onAnnounce]);

  const timing = status === "running" ? jobTimingText({ ...job, progressAnchorAt: job.anchorAt, progressAnchorPercent: job.anchorPercent, now }) : null;
  const length = formatRecordingLength(bundle.durationSecs);
  const size = formatBytes(bundle.sizeBytes, locale);
  const source = sourceLabel(bundle);
  const facts = [
    when,
    length,
    size,
    source,
    bundle.language ? speechLanguageLabel(bundle.language) : null,
    bundle.device ? t("activity.fromDevice", { device: bundle.device }) : null,
  ].filter((x): x is string => Boolean(x));

  const canTranscribe = Boolean(bundle.audioPath) && !busy && status !== "downloading" && status !== "elsewhere";
  const transcribeLabel =
    status === "failed"
      ? t("recordings.retry")
      : status === "done"
        ? t("recordings.transcribeAgain")
        : t("recordings.transcribe");

  return {
    job,
    busy,
    status,
    statusText,
    failure,
    timing,
    facts,
    canTranscribe,
    transcribeLabel,
    named,
    title,
  };
}

export type RecordingState = ReturnType<typeof useRecordingState>;

/** A voice analysis in progress, or its suggestions waiting to be looked at. */
export function SpeakerHint({ bundle, handlers }: { bundle: RecordingBundle; handlers: RecordingHandlers }) {
  // Both are small objects that keep their identity until they change.
  const speakerJob = useSpeakersStore((s) => s.jobs[bundle.dir]);
  const speakerNames = useSpeakersStore((s) => s.prepared[bundle.dir]);
  const named = (action: string) => t("recordings.actionNamed", { action, title: bundle.title });
  return (
    <>
        {speakerJob ? (
          <p
            className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums"
            data-testid="recording-speaker-job"
            data-phase={speakerJob.phase}
          >
            <Loader2
              className="h-3 w-3 shrink-0 animate-spin motion-reduce:animate-none"
              strokeWidth={1.5}
              aria-hidden="true"
            />
            {speakerJob.phase === "waiting"
              ? t("speakers.rowWaiting")
              : speakerJob.phase === "running"
                ? t("speakers.rowAnalysing", { percent: speakerJob.percent })
                : t("speakers.rowStarting")}
          </p>
        ) : speakerNames ? (
          <p className="mt-0.5 text-xs" data-testid="recording-speaker-suggestions">
            <button
              type="button"
              className="inline-flex items-center gap-1.5 rounded-sm text-foreground underline decoration-dotted underline-offset-2 transition-colors duration-150 hover:text-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
              aria-label={named(
                speakerNames.hasSuggestions
                  ? t("speakers.rowSuggested")
                  : t("speakers.rowVoicesFound", { count: speakerNames.voices }),
              )}
              onClick={() => handlers.onDialog("identify", bundle)}
            >
              <Sparkles className="h-3 w-3 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              {speakerNames.hasSuggestions
                ? t("speakers.rowSuggested")
                : t("speakers.rowVoicesFound", { count: speakerNames.voices })}
            </button>
          </p>
        ) : null}
    </>
  );
}

/** The line that says what state the recording is in. */
export function RecordingStatus({ state }: { state: RecordingState }) {
  const { status, statusText, job, timing, failure, title } = state;
  return (
      <div className="min-w-0 flex-1 basis-56 text-xs" data-testid="recording-status">
        {(status === "queued" || status === "running") && (
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-muted-foreground">
              {status === "running" && job.progress === 0 && (
                <Loader2
                  className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                  strokeWidth={1.5}
                  aria-hidden="true"
                />
              )}
              <span className="shrink-0 tabular-nums">{statusText}</span>
              {status === "running" && job.progress > 0 && (
                <Progress
                  value={job.progress}
                  className="h-1.5 max-w-48 flex-1"
                  aria-label={t("transcription.progressLabel", { title })}
                />
              )}
            </div>
            {timing && <p className="text-[11px] text-muted-foreground tabular-nums">{timing}</p>}
          </div>
        )}
        {status === "elsewhere" && (
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <Loader2
              className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
              strokeWidth={1.5}
              aria-hidden="true"
            />
            {statusText}
          </span>
        )}
        {status === "done" && (
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <Check className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
            {statusText}
          </span>
        )}
        {status === "downloading" && (
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <CloudDownload className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
            {statusText}
          </span>
        )}
        {status === "not-transcribed" && <span className="text-muted-foreground">{statusText}</span>}
        {status === "failed" && (
          <span className="inline-flex items-start gap-1.5 text-destructive">
            <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
            <span className="break-words">
              {statusText}
              {failure ? `: ${failure}` : ""}
            </span>
          </span>
        )}
      </div>

  );
}

/** Cancel a running transcription, or start one. */
export function RecordingJobButtons({
  bundle,
  state,
  handlers,
}: {
  bundle: RecordingBundle;
  state: RecordingState;
  handlers: RecordingHandlers;
}) {
  const { busy, job, canTranscribe, status, transcribeLabel, named } = state;
  return (
    <>
      {busy && job.id && (
        <Button
          variant="outline"
          size="sm"
          className="h-7 text-xs"
          aria-label={named(t("recordings.cancelTranscription"))}
          onClick={() => job.id && handlers.onCancel(job.id)}
        >
          {t("common.cancel")}
        </Button>
      )}
      {canTranscribe && (
        <RerunTranscriptionMenu onPick={(choice) => handlers.onTranscribe(bundle, choice)}>
          <Button
            variant={status === "done" ? "ghost" : "outline"}
            size="sm"
            className="h-7 gap-1 text-xs"
            aria-label={named(transcribeLabel)}
          >
            {transcribeLabel}
            <ChevronDown className="h-3 w-3" strokeWidth={1.5} aria-hidden="true" />
          </Button>
        </RerunTranscriptionMenu>
      )}
    </>
  );
}

/** The "more" menu: everything else that can be done to a recording. */
export function RecordingMenu({
  bundle,
  state,
  handlers,
}: {
  bundle: RecordingBundle;
  state: RecordingState;
  handlers: RecordingHandlers;
}) {
  const { busy, named } = state;
  return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            className="h-7 w-7"
            aria-label={named(t("recordings.moreActions"))}
          >
            <MoreHorizontal className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem disabled={!bundle.hasManifest} onSelect={() => handlers.onDialog("rename", bundle)}>
            <Pencil className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
            {t("recordings.rename")}
          </DropdownMenuItem>
          {bundle.transcriptPath && (
            <DropdownMenuItem disabled={busy} onSelect={() => handlers.onDialog("speakers", bundle)}>
              <Users className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
              {t("recordings.speakers")}
            </DropdownMenuItem>
          )}
          {/* Teams already names the speakers, so there is nothing to find out. */}
          {bundle.transcriptPath && bundle.audioPath && !bundle.hasTeamsTranscript && (
            <DropdownMenuItem disabled={busy} onSelect={() => handlers.onDialog("identify", bundle)}>
              <AudioLines className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
              {t("speakers.identify")}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            disabled={busy || !bundle.hasManifest}
            onSelect={() => handlers.onDialog("teams", bundle)}
          >
            <Captions className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
            {bundle.hasTeamsTranscript ? t("recordings.replaceTeams") : t("recordings.addTeams")}
          </DropdownMenuItem>
          {bundle.transcriptPath && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => handlers.onOpen(bundle)}>
              <FileText className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
              {t("recordings.openAsDocument")}
            </DropdownMenuItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
                {t("recordings.saveAsDocument")}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuItem onSelect={() => handlers.onSaveAsDocument(bundle, null)}>
                  {t("recordings.saveToLibrary")}
                </DropdownMenuItem>
                {handlers.projects.map((project) => (
                  <DropdownMenuItem key={project.path} onSelect={() => handlers.onSaveAsDocument(bundle, project.path)}>
                    {basename(project.path) || project.path}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </>
        )}
        <DropdownMenuSeparator />
          {/* Moving a folder a job is reading from would pull the audio out
              from under it, so the action is not there while one runs. */}
          {!busy && handlers.projects.length > 0 && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <FolderInput className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
                {t("activity.moveToProject")}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                {handlers.projects.map((project) => (
                  <DropdownMenuItem key={project.path} onSelect={() => handlers.onMove(bundle, project.path)}>
                    {basename(project.path) || project.path}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          <DropdownMenuItem onSelect={() => handlers.onReveal(bundle)}>
            <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
            {t("activity.revealInFinder")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            disabled={busy}
            onSelect={() => handlers.onDialog("delete", bundle)}
          >
            <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
            {busy ? t("recordings.deleteDisabledBusy") : t("recordings.delete")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
  );
}
