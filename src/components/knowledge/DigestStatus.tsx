import { useEffect, useId, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { t } from "@/lib/i18n";
import { OCR_MAX_PAGES } from "@/lib/knowledge/pdf-ocr";
import {
  digestRoute,
  MAX_DAILY_LIMIT,
  PENDING_COUNT_CAP,
  useKnowledgeDigestStore,
  type DigestScope,
  type DigestStatus as Status,
} from "@/stores/knowledge-digest-store";
import { ExcludedFolders } from "./ExcludedFolders";
import { MeaningSearch } from "./MeaningSearch";

interface LineState {
  current: string | null;
  pending: number;
  autoProcess: boolean;
  lastError: string | null;
  /** More than the Inbox is read. */
  wide: boolean;
}

/** The one sentence that says what the background reading is doing. */
function statusLine(status: Status, { current, pending, autoProcess, lastError, wide }: LineState): string {
  switch (status) {
    case "running":
      if (current) return t("knowledge.status.running", { title: current });
      return wide ? t("knowledge.status.startingWide") : t("knowledge.status.starting");
    case "limit":
      return t("knowledge.status.limit");
    case "no-connection":
      return t("knowledge.status.noConnection");
    case "unsupported-connection":
      return t("knowledge.status.unsupported");
    case "failing":
      return t("knowledge.status.failing", { error: lastError ?? "" });
    case "idle":
      if (pending === 0) return wide ? t("knowledge.status.upToDateWide") : t("knowledge.status.upToDate");
      if (!autoProcess) return t("knowledge.status.off");
      if (pending >= PENDING_COUNT_CAP) {
        return wide
          ? t("knowledge.status.waitingManyWide", { count: PENDING_COUNT_CAP })
          : t("knowledge.status.waitingMany", { count: PENDING_COUNT_CAP });
      }
      return wide ? t("knowledge.status.waitingWide", { count: pending }) : t("knowledge.status.waiting", { count: pending });
  }
}

function ScopeSwitch({
  checked,
  onChange,
  label,
  hint,
  testId,
}: {
  checked: boolean;
  onChange: (on: boolean) => void;
  label: string;
  hint: string;
  testId: string;
}) {
  const id = useId();
  return (
    <span className="flex min-w-0 items-start gap-2">
      <Switch id={id} checked={checked} onCheckedChange={onChange} className="mt-0.5" data-testid={testId} />
      <label htmlFor={id} className="flex min-w-0 flex-col">
        <span className="text-foreground">{label}</span>
        <span>{hint}</span>
      </label>
    </span>
  );
}

/**
 * What is read besides the Inbox.
 *
 * The Inbox is things the user sent here to be read. Everything else is their
 * own writing and their own conversations, so each wider circle is a switch
 * that is off until they turn it on — and the widest one, the whole library,
 * is confirmed with the name of the connection the text will go to.
 */
function ScopeSwitches() {
  const includeTranscripts = useKnowledgeDigestStore((s) => s.includeTranscripts);
  const includeLibrary = useKnowledgeDigestStore((s) => s.includeLibrary);
  const includePdfs = useKnowledgeDigestStore((s) => s.includePdfs);
  const includeScans = useKnowledgeDigestStore((s) => s.includeScans);
  // Only where the system can recognise text: elsewhere there is nothing
  // for the switch to switch.
  const ocrAvailable = useKnowledgeDigestStore((s) => s.ocrAvailable);
  useEffect(() => {
    void useKnowledgeDigestStore.getState().checkOcr();
  }, []);
  // Which switch is being confirmed, and whether the question is up. Two
  // pieces of state so the words do not change while the dialog fades out.
  const [confirming, setConfirming] = useState<keyof DigestScope>("includeLibrary");
  const [asking, setAsking] = useState(false);
  const ask = (scope: keyof DigestScope) => {
    setConfirming(scope);
    setAsking(true);
  };

  const apply = (scope: Partial<DigestScope>) => {
    const store = useKnowledgeDigestStore.getState();
    store.setScope(scope);
    // Widening is a reason to look; narrowing never starts anything.
    if (Object.values(scope).some(Boolean)) void store.run();
  };
  const connection = digestRoute()?.connection.label ?? null;

  return (
    <div
      className="mt-3 flex flex-col gap-y-3 border-t border-border pt-3"
      role="group"
      aria-label={t("knowledge.scope.label")}
      data-testid="knowledge-scope"
    >
      <ScopeSwitch
        checked={includeTranscripts}
        onChange={(on) => (on ? ask("includeTranscripts") : apply({ includeTranscripts: false }))}
        label={t("knowledge.scope.transcripts")}
        hint={t("knowledge.scope.transcriptsHint")}
        testId="knowledge-scope-transcripts"
      />
      <ScopeSwitch
        checked={includeLibrary}
        onChange={(on) => (on ? ask("includeLibrary") : apply({ includeLibrary: false }))}
        label={t("knowledge.scope.library")}
        hint={t("knowledge.scope.libraryHint")}
        testId="knowledge-scope-library"
      />
      <ScopeSwitch
        checked={includePdfs}
        onChange={(on) => apply({ includePdfs: on })}
        label={t("knowledge.scope.pdfs")}
        hint={t("knowledge.scope.pdfsHint")}
        testId="knowledge-scope-pdfs"
      />
      {ocrAvailable && includePdfs && (
        <ScopeSwitch
          checked={includeScans}
          onChange={(on) => apply({ includeScans: on })}
          label={t("knowledge.scope.scans")}
          hint={t("knowledge.scope.scansHint", { pages: OCR_MAX_PAGES })}
          testId="knowledge-scope-scans"
        />
      )}
      <ExcludedFolders />

      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirming === "includeLibrary" ? t("knowledge.scope.libraryConfirmTitle") : t("knowledge.scope.transcriptsConfirmTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirming === "includeLibrary" ? t("knowledge.scope.libraryConfirmBody") : t("knowledge.scope.transcriptsConfirmBody")}{" "}
              {connection ? t("knowledge.scope.sentTo", { connection }) : t("knowledge.scope.sentToNone")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("knowledge.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => apply({ [confirming]: true })}
              data-testid="knowledge-scope-confirm"
            >
              {t("knowledge.scope.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/**
 * What the background reading is doing, and what a person can decide about
 * it: whether it runs on its own, how many documents a day, "now", and how
 * much of the library it reads.
 *
 * It lives on the Knowledge screen rather than in Settings because this is
 * where the question comes up — "why is my article not here yet?" — and the
 * answer and the remedy belong in the same place.
 */
export function DigestStatus() {
  const status = useKnowledgeDigestStore((s) => s.status);
  const current = useKnowledgeDigestStore((s) => s.current);
  const pending = useKnowledgeDigestStore((s) => s.pending);
  const lastError = useKnowledgeDigestStore((s) => s.lastError);
  const autoProcess = useKnowledgeDigestStore((s) => s.autoProcess);
  const dailyLimit = useKnowledgeDigestStore((s) => s.dailyLimit);
  const gaveUp = useKnowledgeDigestStore((s) => s.gaveUp);
  const wide = useKnowledgeDigestStore((s) => s.includeTranscripts || s.includeLibrary);
  // Subscribed to `usage` so the count repaints; read through the day check.
  useKnowledgeDigestStore((s) => s.usage);
  const used = useKnowledgeDigestStore.getState().usedToday();
  const autoId = useId();
  const limitId = useId();

  const running = status === "running";
  // Whenever there is something to read and a call left — also while the
  // status says there is no connection that can do it: a pass looks at the
  // route again, so pressing this is the way out once that has been put right.
  const canRead = !running && pending > 0 && used < dailyLimit;

  return (
    <section
      aria-label={t("knowledge.auto")}
      className="mt-4 rounded-md border border-border px-4 py-3 text-xs text-muted-foreground"
      data-testid="knowledge-digest-status"
      data-status={status}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <p className="min-w-0 flex-1 basis-64" role="status" aria-live="polite" data-testid="knowledge-status-line">
          {statusLine(status, { current, pending, autoProcess, lastError, wide })}
          {gaveUp > 0 && !running && (
            <span className="block" data-testid="knowledge-gave-up">
              {t("knowledge.status.gaveUp", { count: gaveUp })}
            </span>
          )}
        </p>
        <span className="shrink-0 tabular-nums" data-testid="knowledge-used-today">
          {t("knowledge.usedToday", { used, limit: dailyLimit })}
        </span>
        {running ? (
          <Button
            variant="outline"
            size="sm"
            className="h-7 shrink-0 text-xs"
            onClick={() => useKnowledgeDigestStore.getState().stop()}
          >
            {t("knowledge.stop")}
          </Button>
        ) : (
          <Button
            variant="outline"
            size="sm"
            className="h-7 shrink-0 text-xs"
            disabled={!canRead}
            onClick={() => void useKnowledgeDigestStore.getState().run({ manual: true })}
            data-testid="knowledge-read-now"
          >
            {t("knowledge.readNow")}
          </Button>
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-border pt-3">
        <span className="flex min-w-0 flex-1 basis-64 items-center gap-2">
          <Switch
            id={autoId}
            checked={autoProcess}
            onCheckedChange={(on) => {
              useKnowledgeDigestStore.getState().setAutoProcess(on);
              if (on) void useKnowledgeDigestStore.getState().run();
            }}
            data-testid="knowledge-auto"
          />
          <label htmlFor={autoId} className="flex min-w-0 flex-col">
            <span className="text-foreground">{t("knowledge.auto")}</span>
            <span>{t("knowledge.autoHint")}</span>
          </label>
        </span>
        <span className="flex shrink-0 items-center gap-2">
          <label htmlFor={limitId}>{t("knowledge.dailyLimit")}</label>
          <input
            id={limitId}
            type="number"
            min={1}
            max={MAX_DAILY_LIMIT}
            value={dailyLimit}
            onChange={(event) => {
              const value = Number(event.target.value);
              if (Number.isFinite(value) && value >= 1) useKnowledgeDigestStore.getState().setDailyLimit(value);
            }}
            className="h-7 w-16 rounded-md border border-border bg-transparent px-2 text-xs tabular-nums text-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)]"
            data-testid="knowledge-daily-limit"
          />
        </span>
      </div>

      <ScopeSwitches />
      <MeaningSearch />
    </section>
  );
}
