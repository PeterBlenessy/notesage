import { useState, type ReactNode } from "react";
import { toast } from "sonner";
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
import { useFileOperations } from "@/hooks/useFileOperations";
import { t, type MessageKey } from "@/lib/i18n";
import { log } from "@/lib/logger";
import { SKIP_REASONS, type SkipReason } from "@/lib/knowledge/digest-runner";
import type { DuplicatePair, HealthReport, HealthSource, SkippedSource } from "@/lib/knowledge/types";
import { pairKey, useKnowledgeReviewStore } from "@/stores/knowledge-review-store";
import { useKnowledgeStore } from "@/stores/knowledge-store";

/** Why a document was set aside, in words. An unknown reason (a record from
 *  a newer build) is shown as it was stored rather than hidden. */
function skipReason(reason: string): string {
  return (SKIP_REASONS as readonly string[]).includes(reason)
    ? t(`knowledge.skip.${reason as SkipReason}` as MessageKey)
    : reason;
}

function Section({
  title,
  hint,
  count,
  shown,
  action,
  testId,
  children,
}: {
  title: string;
  hint: string;
  /** How many there are in all. */
  count: number;
  /** How many of them are listed. */
  shown: number;
  action?: ReactNode;
  testId: string;
  children: ReactNode;
}) {
  if (count === 0) return null;
  return (
    <section className="mt-8" data-testid={testId}>
      <div className="flex items-baseline gap-3">
        <h2 className="min-w-0 flex-1 font-serif text-[15px] font-semibold text-foreground">
          {title} <span className="font-sans text-xs font-normal text-muted-foreground tabular-nums">{count}</span>
        </h2>
        {action}
      </div>
      <p className="mt-0.5 max-w-xl text-xs text-muted-foreground">{hint}</p>
      <ul className="mt-2 flex flex-col">{children}</ul>
      {count > shown && <p className="mt-1 px-3 text-xs text-muted-foreground">{t("knowledge.review.more", { count: count - shown })}</p>}
    </section>
  );
}

/**
 * One thing to look at. The row wraps: this screen is one column of three and
 * can be a few hundred points wide, where a title, a reason and a button do
 * not fit on a line — the title keeps a readable width and the rest moves
 * under it, instead of the title shrinking to an ellipsis.
 */
function Row({ children }: { children: ReactNode }) {
  return <li className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-3 py-2 text-sm">{children}</li>;
}

/** What a row's main text gets: the rest of the line, and never less than a
 *  few words. */
const ROW_MAIN = "min-w-40 flex-1 truncate";

/** `ariaLabel` begins with `label`, so "click Read again" finds the button. */
function RowAction({ label, ariaLabel, onClick, testId }: { label: string; ariaLabel: string; onClick: () => void; testId: string }) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={onClick}
      aria-label={ariaLabel}
      title={label}
      className="h-7 max-w-full shrink-0 text-xs"
      data-testid={testId}
    >
      <span className="truncate">{label}</span>
    </Button>
  );
}

function TitleButton({ title, path }: { title: string; path: string | null }) {
  const { openFile } = useFileOperations();
  if (!path) {
    return (
      <span className={`${ROW_MAIN} text-muted-foreground`} title={title}>
        {title}
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={() => {
        openFile(path, path.slice(path.lastIndexOf("/") + 1)).catch((error: unknown) => {
          log.warn("knowledge", "Could not open a document", { path, error });
          toast.error(t("knowledge.openFailed", { title }));
        });
      }}
      aria-label={t("knowledge.openDocument", { title })}
      title={title}
      className={`${ROW_MAIN} rounded-sm transition-colors text-left text-foreground underline decoration-border underline-offset-4 hover:decoration-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)]`}
      data-testid="knowledge-review-document"
    >
      {title}
    </button>
  );
}

function forget(id: string, title: string): void {
  useKnowledgeStore
    .getState()
    .forgetSource(id)
    .catch((error: unknown) => {
      log.warn("knowledge", "Could not forget a document", error);
      toast.error(t("knowledge.review.forgetFailed", { title }));
    });
}

/**
 * `readAgain`: the document is there, so forgetting what it said is how it
 * gets read once more — nothing is lost for long. `forget`: the document is
 * gone, so what it said goes for good, and that is asked about first
 * (`onForget`).
 */
function SourceRows({
  rows,
  action,
  onForget,
}: {
  rows: HealthSource[];
  action: "forget" | "readAgain";
  onForget?: (source: HealthSource["source"]) => void;
}) {
  return (
    <>
      {rows.map(({ source, claims }) => (
        <Row key={source.id}>
          <TitleButton title={source.title} path={source.path} />
          {claims > 0 && (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {t("knowledge.claimCount", { count: claims })}
            </span>
          )}
          <RowAction
            label={t(`knowledge.review.${action}` as MessageKey)}
            ariaLabel={t(`knowledge.review.${action}Aria` as MessageKey, { title: source.title })}
            onClick={() => (action === "forget" && onForget ? onForget(source) : forget(source.id, source.title))}
            testId={`knowledge-review-${action}`}
          />
        </Row>
      ))}
    </>
  );
}

function Duplicates({ pairs }: { pairs: DuplicatePair[] }) {
  const dismissed = useKnowledgeReviewStore((s) => s.dismissed);
  const open = pairs.filter((pair) => !dismissed.includes(pairKey(pair.keep, pair.merge)));

  const merge = (pair: DuplicatePair) => {
    useKnowledgeStore
      .getState()
      .mergeTopics(pair.merge, pair.keep)
      .then((name) => toast.success(t("knowledge.merge.done", { from: pair.merge, into: name })))
      .catch((error: unknown) => {
        log.warn("knowledge", "Could not merge the topics", error);
        toast.error(t("knowledge.merge.failed", { name: pair.merge }));
      });
  };

  return (
    <Section
      title={t("knowledge.review.duplicates")}
      hint={t("knowledge.review.duplicatesHint")}
      count={open.length}
      shown={open.length}
      testId="knowledge-review-duplicates"
    >
      {open.map((pair) => (
        <Row key={`${pair.keep}\n${pair.merge}`}>
          <span className={ROW_MAIN} title={`${pair.merge} · ${pair.keep}`}>
            <TopicLink name={pair.merge} /> <span className="text-muted-foreground">·</span> <TopicLink name={pair.keep} />
            <span className="ml-2 text-xs text-muted-foreground">{t(`knowledge.review.reason.${pair.reason}` as MessageKey)}</span>
          </span>
          <RowAction
            label={t("knowledge.review.notSame")}
            ariaLabel={t("knowledge.review.notSameAria", { a: pair.merge, b: pair.keep })}
            onClick={() => useKnowledgeReviewStore.getState().dismissPair(pair.keep, pair.merge)}
            testId="knowledge-review-not-same"
          />
          <RowAction
            label={t("knowledge.merge.into", { name: pair.keep })}
            ariaLabel={t("knowledge.review.mergeAria", { from: pair.merge, into: pair.keep })}
            onClick={() => merge(pair)}
            testId="knowledge-review-merge"
          />
        </Row>
      ))}
    </Section>
  );
}

function TopicLink({ name }: { name: string }) {
  return (
    <button
      type="button"
      onClick={() => useKnowledgeStore.getState().showTopic(name)}
      className="rounded-sm transition-colors text-foreground underline decoration-border underline-offset-4 hover:decoration-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)]"
      data-testid="knowledge-review-topic"
    >
      {name}
    </button>
  );
}

function Skipped({ rows, count }: { rows: SkippedSource[]; count: number }) {
  return (
    <Section
      title={t("knowledge.review.skipped")}
      hint={t("knowledge.review.skippedHint")}
      count={count}
      shown={rows.length}
      testId="knowledge-review-skipped"
    >
      {rows.map((row) => (
        <Row key={row.id}>
          <TitleButton title={row.title} path={row.path} />
          <span className="min-w-0 text-xs text-muted-foreground">{skipReason(row.reason)}</span>
          <RowAction
            label={t("knowledge.review.tryAgain")}
            ariaLabel={t("knowledge.review.tryAgainAria", { title: row.title })}
            onClick={() => forget(row.id, row.title)}
            testId="knowledge-review-try-again"
          />
        </Row>
      ))}
    </Section>
  );
}

/** Records this Mac could not use, one sentence each. */
function RecordProblems({ counts }: { counts: HealthReport["counts"] }) {
  const lines: string[] = [];
  if (counts.notDownloaded > 0) lines.push(t("knowledge.review.notDownloaded", { count: counts.notDownloaded }));
  if (counts.newer > 0) lines.push(t("knowledge.review.newer", { count: counts.newer }));
  if (counts.unreadable > 0) lines.push(t("knowledge.review.unreadable", { count: counts.unreadable }));
  if (counts.rejected > 0) lines.push(t("knowledge.review.rejected", { count: counts.rejected }));
  if (lines.length === 0) return null;
  return (
    <section className="mt-8" data-testid="knowledge-review-records">
      <h2 className="font-serif text-[15px] font-semibold text-foreground">{t("knowledge.review.records")}</h2>
      <ul className="mt-1 flex flex-col gap-0.5 text-xs text-muted-foreground">
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </section>
  );
}

/**
 * What in the knowledge needs a person: names that are probably one topic,
 * documents that disagree, documents that changed or went away, documents
 * that were set aside. Every row says what it is and has the one thing to do
 * about it.
 *
 * Nothing here is fixed automatically. Each of these is a judgement — whether
 * two names mean one thing, whether a deleted capture should take what it
 * said with it — and the app's part is to notice and to make the answer one
 * click.
 */
export function ReviewView() {
  const health = useKnowledgeStore((s) => s.health);
  const loading = useKnowledgeStore((s) => s.healthLoading);
  const dismissed = useKnowledgeReviewStore((s) => s.dismissed);
  // What is about to be forgotten for good, while the question is up. Kept
  // apart from `asking` so the words do not change while the dialog fades.
  const [toForget, setToForget] = useState<{ id: string; title: string }[]>([]);
  const [asking, setAsking] = useState(false);

  if (!health) {
    // Loading, or it failed: the screen above says why, this offers another go.
    return (
      <div className="mt-8 flex items-center gap-3" data-testid="knowledge-review-loading">
        <p className="text-xs text-muted-foreground" role="status">
          {loading ? t("knowledge.review.loading") : ""}
        </p>
        {!loading && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            onClick={() => void useKnowledgeStore.getState().loadHealth()}
            data-testid="knowledge-review-retry"
          >
            {t("knowledge.review.tryAgain")}
          </Button>
        )}
      </div>
    );
  }

  const { counts } = health;
  const openDuplicates = health.duplicates.filter((pair) => !dismissed.includes(pairKey(pair.keep, pair.merge))).length;
  const nothing =
    openDuplicates === 0 &&
    health.disagreements.length === 0 &&
    counts.stale === 0 &&
    counts.missing === 0 &&
    counts.withoutClaims === 0 &&
    counts.skipped === 0 &&
    health.merges.length === 0 &&
    counts.notDownloaded + counts.newer + counts.unreadable + counts.rejected === 0;

  const ask = (sources: { id: string; title: string }[]) => {
    setToForget(sources);
    setAsking(true);
  };
  const forgetAsked = () => {
    if (toForget.length === 1) {
      forget(toForget[0].id, toForget[0].title);
      return;
    }
    useKnowledgeStore
      .getState()
      .forgetSources(toForget.map((source) => source.id))
      .then((failed) => {
        if (failed > 0) toast.error(t("knowledge.review.forgetSomeFailed", { count: failed }));
      })
      .catch((error: unknown) => log.warn("knowledge", "Could not forget the missing documents", error));
  };
  // The list holds at most a couple of hundred rows. "All" is only said when
  // every missing document is in it.
  const allMissingListed = counts.missing === health.missing.length;
  const forgetManyLabel = allMissingListed
    ? t("knowledge.review.forgetAll")
    : t("knowledge.review.forgetListed", { count: health.missing.length });

  return (
    <div data-testid="knowledge-review" aria-busy={loading}>
      {nothing && (
        <div className="mt-16 text-center" data-testid="knowledge-review-empty">
          <p className="font-serif text-[17px] text-foreground">{t("knowledge.review.empty")}</p>
          <p className="mx-auto mt-1 max-w-sm text-xs text-muted-foreground">{t("knowledge.review.emptyHint")}</p>
        </div>
      )}

      <Duplicates pairs={health.duplicates} />

      <Section
        title={t("knowledge.review.disagreements")}
        hint={t("knowledge.review.disagreementsHint")}
        count={health.disagreements.length}
        shown={health.disagreements.length}
        testId="knowledge-review-disagreements"
      >
        {health.disagreements.map((entry) => (
          <Row key={entry.topic}>
            <span className={ROW_MAIN} title={entry.topic}>
              <TopicLink name={entry.topic} />
            </span>
            <span className="min-w-0 text-xs text-muted-foreground tabular-nums">
              {[
                entry.count > 0 ? t("knowledge.review.disagreementCount", { count: entry.count }) : null,
                entry.outdated ? t("knowledge.review.checkOutdated") : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </Row>
        ))}
      </Section>

      <Section
        title={t("knowledge.review.stale")}
        hint={t("knowledge.review.staleHint")}
        count={counts.stale}
        shown={health.stale.length}
        testId="knowledge-review-stale"
      >
        <SourceRows rows={health.stale} action="readAgain" />
      </Section>

      <Section
        title={t("knowledge.review.missing")}
        hint={t("knowledge.review.missingHint")}
        count={counts.missing}
        shown={health.missing.length}
        action={
          health.missing.length > 1 ? (
            <RowAction
              label={forgetManyLabel}
              ariaLabel={forgetManyLabel}
              onClick={() => ask(health.missing.map(({ source }) => ({ id: source.id, title: source.title })))}
              testId="knowledge-review-forget-all"
            />
          ) : undefined
        }
        testId="knowledge-review-missing"
      >
        <SourceRows rows={health.missing} action="forget" onForget={(source) => ask([{ id: source.id, title: source.title }])} />
      </Section>

      <Section
        title={t("knowledge.review.withoutClaims")}
        hint={t("knowledge.review.withoutClaimsHint")}
        count={counts.withoutClaims}
        shown={health.withoutClaims.length}
        testId="knowledge-review-without-claims"
      >
        <SourceRows rows={health.withoutClaims} action="readAgain" />
      </Section>

      <Skipped rows={health.skipped} count={counts.skipped} />

      <Section
        title={t("knowledge.review.merges")}
        hint={t("knowledge.review.mergesHint")}
        count={health.merges.length}
        shown={health.merges.length}
        testId="knowledge-review-merges"
      >
        {health.merges.map((merge) => (
          <Row key={merge.name}>
            <span className={ROW_MAIN} title={`${merge.name} → ${merge.into}`}>
              <span className="text-muted-foreground">{merge.name}</span>
              <span className="mx-1.5 text-muted-foreground" aria-hidden="true">
                →
              </span>
              <span className="sr-only">{t("knowledge.review.mergedInto")}</span>
              <TopicLink name={merge.into} />
            </span>
            <RowAction
              label={t("knowledge.merged.separate")}
              ariaLabel={t("knowledge.merged.separateAria", { name: merge.name })}
              onClick={() => {
                useKnowledgeStore
                  .getState()
                  .unmergeTopic(merge.name)
                  .then(() => toast.success(t("knowledge.merged.separated", { name: merge.name })))
                  .catch((error: unknown) => {
                    log.warn("knowledge", "Could not separate the topic", error);
                    toast.error(t("knowledge.merged.separateFailed", { name: merge.name }));
                  });
              }}
              testId="knowledge-review-unmerge"
            />
          </Row>
        ))}
      </Section>

      <RecordProblems counts={counts} />

      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent data-testid="knowledge-review-forget-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {toForget.length === 1
                ? t("knowledge.review.forgetOneTitle", { title: toForget[0].title })
                : t("knowledge.review.forgetAllTitle", { count: toForget.length })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {toForget.length === 1 ? t("knowledge.review.forgetOneBody") : t("knowledge.review.forgetAllBody")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("knowledge.cancel")}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={forgetAsked} data-testid="knowledge-review-forget-all-confirm">
              {t("knowledge.review.forget")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
