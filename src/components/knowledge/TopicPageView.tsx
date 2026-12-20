import { useCallback } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ArrowLeft, ExternalLink, FileText } from "lucide-react";
import { toast } from "sonner";
import { useFileOperations } from "@/hooks/useFileOperations";
import { log } from "@/lib/logger";
import { t, type MessageKey } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { quoteLink, siteName, webUrl } from "@/lib/knowledge/quote-link";
import type { ClaimView, ContradictionView, SourceRef, TopicCheck, TopicKind, TopicPage } from "@/lib/knowledge/types";
import { TopicMenu } from "./TopicMenu";
import { runTopicCheck } from "./topicActions";

export function kindLabel(kind: TopicKind): string {
  return t(`knowledge.kind.${kind}` as MessageKey);
}

/** Opens a source, at a quote when there is one. */
type OpenSource = (source: SourceRef, quote?: string) => void;

/**
 * Open a source where a quote is. The quote rides along as the text to scroll
 * to, which both the editor and the HTML viewer honour.
 *
 * Through `openFile` directly rather than the `notesage:open-file` event,
 * because that event's listener drops a failure on the floor — and a source
 * that cannot be read (evicted by iCloud, removed a moment ago) is the one
 * failure this screen has to be honest about.
 */
function useOpenSource(): OpenSource {
  const { openFile } = useFileOperations();
  return useCallback(
    (source, quote) => {
      const path = source.path;
      if (!path) return;
      const fileName = path.slice(path.lastIndexOf("/") + 1);
      openFile(path, fileName, undefined, quote).catch((error: unknown) => {
        log.warn("knowledge", "Could not open a source", { path, error });
        toast.error(t("knowledge.openFailed", { title: source.title }));
        // Where it is now, or that it is gone, is worth asking again.
        useKnowledgeStore.getState().refresh().catch(() => {});
      });
    },
    [openFile],
  );
}

/** Open a page in the browser. `url` is one `webUrl` or `quoteLink` made. */
function openOriginal(url: string, title: string): void {
  openUrl(url).catch((error: unknown) => {
    log.warn("knowledge", "Could not open the original page", { error });
    toast.error(t("knowledge.openFailed", { title }));
  });
}

function readDate(iso: string): string | null {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleDateString(undefined, { dateStyle: "medium" });
}

interface SourceGroup {
  source: SourceRef;
  claims: ClaimView[];
}

/** Claims under the document they came from, documents in the page's order. */
function groupBySource(page: TopicPage): SourceGroup[] {
  const groups = new Map<string, SourceGroup>();
  for (const claim of page.claims) {
    const group = groups.get(claim.source.id) ?? { source: claim.source, claims: [] };
    group.claims.push(claim);
    groups.set(claim.source.id, group);
  }
  // A document can be about the topic without a single claim surviving
  // verification; it is still a place to read about it.
  for (const source of page.sources) {
    if (!groups.has(source.id)) groups.set(source.id, { source, claims: [] });
  }
  return [...groups.values()];
}

function SourceHeading({ source, onOpen }: { source: SourceRef; onOpen: OpenSource }) {
  const original = webUrl(source.url);
  const site = siteName(source.url);
  const read = readDate(source.digestedAt);
  const note = source.missing ? t("knowledge.sourceMissing") : source.stale ? t("knowledge.sourceStale") : null;
  return (
    <div className="flex items-start gap-2">
      <FileText className="mt-[3px] h-3.5 w-3.5 shrink-0 text-muted-foreground/70" strokeWidth={1.5} aria-hidden="true" />
      <div className="min-w-0">
        <button
          type="button"
          disabled={!source.path}
          onClick={() => onOpen(source)}
          aria-label={t("knowledge.openDocument", { title: source.title })}
          className={cn(
            "max-w-full truncate text-left font-serif text-[15px] font-semibold leading-tight text-foreground",
            "rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)]",
            source.path ? "hover:underline" : "text-muted-foreground",
          )}
          data-testid="knowledge-source"
        >
          {source.title}
        </button>
        {(site || read || note) && (
          <p className="flex flex-wrap items-center gap-x-1.5 text-[12px] text-muted-foreground">
            {original && site && (
              // The page the capture was made from. Still there when the
              // capture itself has been deleted from the library.
              <button
                type="button"
                onClick={() => openOriginal(original, source.title)}
                aria-label={t("knowledge.openOriginal", { site })}
                className="inline-flex items-center gap-1 rounded-sm transition-colors underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)]"
                data-testid="knowledge-source-original"
              >
                {site}
                <ExternalLink className="h-3 w-3" strokeWidth={1.5} aria-hidden="true" />
              </button>
            )}
            {[read, note]
              .filter((part): part is string => Boolean(part))
              .map((part, index) => (
                <span key={part}>
                  {(index > 0 || (original !== null && site !== null)) && <span aria-hidden="true">· </span>}
                  {part}
                </span>
              ))}
          </p>
        )}
      </div>
    </div>
  );
}

function Claim({ claim, onOpen }: { claim: ClaimView; onOpen: OpenSource }) {
  const openable = claim.source.path !== null;
  const passage = quoteLink(claim.source.url, claim.quote);
  return (
    <li className="group/claim relative">
      <button
        type="button"
        disabled={!openable}
        onClick={() => onOpen(claim.source, claim.quote)}
        aria-label={`${claim.text} — ${t("knowledge.openSource", { title: claim.source.title })}`}
        className={cn(
          "w-full rounded-md py-2 pl-3 text-left",
          passage ? "pr-9" : "pr-3",
          "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)]",
          openable && "transition-colors hover:bg-muted/50",
        )}
        data-testid="knowledge-claim"
      >
        <span className="block text-[14px] leading-snug text-foreground">{claim.text}</span>
        <span className="mt-1 block border-l-2 border-border pl-2 text-[12.5px] italic leading-snug text-muted-foreground">
          {claim.quote}
        </span>
      </button>
      {passage && (
        // Beside the row, not inside it: a button cannot hold a button. The
        // same passage on the live page — the way back that survives the
        // capture being deleted.
        <button
          type="button"
          onClick={() => openOriginal(passage, claim.source.title)}
          aria-label={t("knowledge.openPassageOnWeb")}
          title={t("knowledge.openPassageOnWeb")}
          className="absolute right-1.5 top-2 flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)] group-hover/claim:opacity-100"
          data-testid="knowledge-claim-original"
        >
          <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
        </button>
      )}
    </li>
  );
}

/** One side of a disagreement: the claim, and whose it is. */
function Side({ claim, onOpen }: { claim: ClaimView; onOpen: OpenSource }) {
  const openable = claim.source.path !== null;
  return (
    <button
      type="button"
      disabled={!openable}
      onClick={() => onOpen(claim.source, claim.quote)}
      aria-label={`${claim.text} — ${t("knowledge.openSource", { title: claim.source.title })}`}
      className={cn(
        "w-full rounded-md px-2 py-1.5 text-left",
        "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)]",
        openable && "transition-colors hover:bg-background/60",
      )}
      data-testid="knowledge-disagreement-side"
    >
      <span className="block text-[14px] leading-snug text-foreground">{claim.text}</span>
      <span className="mt-0.5 block text-[12px] text-muted-foreground">{claim.source.title}</span>
    </button>
  );
}

function Disagreement({ pair, onOpen }: { pair: ContradictionView; onOpen: OpenSource }) {
  return (
    <li className="rounded-md bg-muted/50 p-1.5" data-testid="knowledge-disagreement">
      <Side claim={pair.a} onOpen={onOpen} />
      <Side claim={pair.b} onOpen={onOpen} />
      {pair.why && <p className="px-2 pb-1 pt-1.5 text-[12.5px] leading-snug text-muted-foreground">{pair.why}</p>}
    </li>
  );
}

/**
 * Where the topic's documents disagree, as a model read them.
 *
 * Above the documents because it is the one thing on the page that is ABOUT
 * the page. Worded as a reading, not a finding: both claims are quoted from
 * their documents and may both be right about different things, and the only
 * way to know is to open the two passages — which each side does.
 */
function Disagreements({ check, onOpen }: { check: TopicCheck; onOpen: OpenSource }) {
  const checking = useKnowledgeStore((s) => s.checking !== null);
  const date = readDate(check.checkedAt) ?? "";
  const checked = t("knowledge.check.checked", { date, model: check.model });
  if (check.contradictions.length === 0 && !check.outdated) {
    return (
      <p className="mt-4 text-[12px] text-muted-foreground" data-testid="knowledge-check-none">
        {t("knowledge.check.none")} {checked}
      </p>
    );
  }
  return (
    <section className="mt-6" aria-labelledby="knowledge-disagreements-title" data-testid="knowledge-disagreements">
      {check.contradictions.length > 0 && (
        <>
          <h2 id="knowledge-disagreements-title" className="font-serif text-[15px] font-semibold text-foreground">
            {t("knowledge.check.title")}
          </h2>
          <p className="mt-0.5 text-[12px] text-muted-foreground">
            {t("knowledge.check.note")} {checked}
          </p>
          <ul className="mt-2 flex flex-col gap-2">
            {check.contradictions.map((pair, index) => (
              <Disagreement key={`${pair.a.source.id}:${pair.a.start}:${pair.b.source.id}:${pair.b.start}:${index}`} pair={pair} onOpen={onOpen} />
            ))}
          </ul>
        </>
      )}
      {check.outdated && (
        <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-muted-foreground" data-testid="knowledge-check-outdated">
          <span id={check.contradictions.length === 0 ? "knowledge-disagreements-title" : undefined}>
            {t("knowledge.check.outdated")}
          </span>
          <button
            type="button"
            disabled={checking}
            onClick={() => void runTopicCheck()}
            className="rounded-sm transition-colors text-foreground underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)] disabled:text-muted-foreground"
            data-testid="knowledge-check-again"
          >
            {t("knowledge.check.again")}
          </button>
        </p>
      )}
    </section>
  );
}

/** Names that were merged into this topic, each with the way back out. */
function MergedNames({ names }: { names: string[] }) {
  const separate = (name: string) => {
    useKnowledgeStore
      .getState()
      .unmergeTopic(name)
      .then(() => toast.success(t("knowledge.merged.separated", { name })))
      .catch((error: unknown) => {
        log.warn("knowledge", "Could not separate the topic", error);
        toast.error(t("knowledge.merged.separateFailed", { name }));
      });
  };
  return (
    <p className="mt-2 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] text-muted-foreground" data-testid="knowledge-merged">
      <span>{t("knowledge.merged.label")}:</span>
      {names.map((name) => (
        <span key={name} className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-border py-0.5 pl-2.5 pr-1">
          <span className="min-w-0 break-words text-foreground">{name}</span>
          <button
            type="button"
            onClick={() => separate(name)}
            aria-label={t("knowledge.merged.separateAria", { name })}
            className="shrink-0 rounded-full transition-colors px-2 py-1 text-xs hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)]"
            data-testid="knowledge-unmerge"
          >
            {t("knowledge.merged.separate")}
          </button>
        </span>
      ))}
    </p>
  );
}

/**
 * One topic: everything the library says about it, under the document each
 * statement came from.
 *
 * Grouped by document, not blended into prose, on purpose. The complaint this
 * screen answers is "I can read the wiki but cannot get back to the source":
 * here the source is the heading, and each line under it opens that document
 * at the passage quoted beneath it.
 */
export function TopicPageView({ page }: { page: TopicPage }) {
  const showTopic = useKnowledgeStore((s) => s.showTopic);
  const view = useKnowledgeStore((s) => s.view);
  const checking = useKnowledgeStore((s) => s.checking === page.name);
  const groups = groupBySource(page);
  const openSource = useOpenSource();

  return (
    <article data-testid="knowledge-topic" aria-labelledby="knowledge-topic-title">
      <button
        type="button"
        onClick={() => showTopic(null)}
        className="flex items-center gap-1.5 rounded-sm text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)]"
        data-testid="knowledge-back"
      >
        <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
        {view === "review" ? t("knowledge.backToReview") : t("knowledge.back")}
      </button>

      <header className="mt-4">
        <div className="flex items-start gap-2">
          <h1
            id="knowledge-topic-title"
            className="min-w-0 flex-1 break-words font-serif text-[26px] font-semibold leading-tight text-foreground"
          >
            {page.name}
          </h1>
          <TopicMenu page={page} />
        </div>
        <p className="mt-1 text-[12.5px] text-muted-foreground tabular-nums">
          {[
            kindLabel(page.kind),
            t("knowledge.sourceCount", { count: page.sources.length }),
            t("knowledge.claimCount", { count: page.claims.length }),
          ].join(" · ")}
        </p>
        {page.merged.length > 0 && <MergedNames names={page.merged} />}
      </header>

      {checking && (
        <p className="mt-4 text-[12px] text-muted-foreground" role="status" aria-live="polite" data-testid="knowledge-checking">
          {t("knowledge.check.running")}
        </p>
      )}
      {page.check && !checking && <Disagreements check={page.check} onOpen={openSource} />}

      {page.related.length > 0 && (
        <nav aria-label={t("knowledge.related")} className="mt-4 flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-[12px] text-muted-foreground" aria-hidden="true">
            {t("knowledge.related")}
          </span>
          {page.related.map((related) => (
            <button
              key={related.name}
              type="button"
              onClick={() => showTopic(related.name)}
              className="h-6 rounded-full border border-border px-2.5 text-[12px] text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)]"
              data-testid="knowledge-related"
            >
              {related.name}
            </button>
          ))}
        </nav>
      )}

      <div className="mt-6 flex flex-col gap-6">
        {groups.map((group) => (
          <section key={group.source.id} data-testid="knowledge-source-group">
            <SourceHeading source={group.source} onOpen={openSource} />
            {group.claims.length > 0 && (
              <ul className="mt-1.5 flex flex-col">
                {group.claims.map((claim, index) => (
                  <Claim key={`${claim.start}:${index}`} claim={claim} onOpen={openSource} />
                ))}
              </ul>
            )}
          </section>
        ))}
      </div>
    </article>
  );
}
