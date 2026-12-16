import { useId } from "react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { t } from "@/lib/i18n";
import {
  MAX_DAILY_LIMIT,
  PENDING_COUNT_CAP,
  useKnowledgeDigestStore,
  type DigestStatus as Status,
} from "@/stores/knowledge-digest-store";

/** The one sentence that says what the background reading is doing. */
function statusLine(
  status: Status,
  { current, pending, autoProcess, lastError }: { current: string | null; pending: number; autoProcess: boolean; lastError: string | null },
): string {
  switch (status) {
    case "running":
      return current ? t("knowledge.status.running", { title: current }) : t("knowledge.status.starting");
    case "limit":
      return t("knowledge.status.limit");
    case "no-connection":
      return t("knowledge.status.noConnection");
    case "unsupported-connection":
      return t("knowledge.status.unsupported");
    case "failing":
      return t("knowledge.status.failing", { error: lastError ?? "" });
    case "idle":
      if (pending === 0) return t("knowledge.status.upToDate");
      if (!autoProcess) return t("knowledge.status.off");
      return pending >= PENDING_COUNT_CAP
        ? t("knowledge.status.waitingMany", { count: PENDING_COUNT_CAP })
        : t("knowledge.status.waiting", { count: pending });
  }
}

/**
 * What the background reading is doing, and the three things a person can
 * decide about it: whether it runs on its own, how many documents a day, and
 * "now".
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
  // Subscribed to `usage` so the count repaints; read through the day check.
  useKnowledgeDigestStore((s) => s.usage);
  const used = useKnowledgeDigestStore.getState().usedToday();
  const autoId = useId();
  const limitId = useId();

  const running = status === "running";
  const canRead = !running && pending > 0 && used < dailyLimit && status !== "no-connection" && status !== "unsupported-connection";

  return (
    <section
      aria-label={t("knowledge.auto")}
      className="mt-4 rounded-md border border-border px-4 py-3 text-xs text-muted-foreground"
      data-testid="knowledge-digest-status"
      data-status={status}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <p className="min-w-0 flex-1 basis-64" role="status" aria-live="polite" data-testid="knowledge-status-line">
          {statusLine(status, { current, pending, autoProcess, lastError })}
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
    </section>
  );
}
