import { useCallback } from "react";
import { ArrowLeft, FileText } from "lucide-react";
import { toast } from "sonner";
import { useFileOperations } from "@/hooks/useFileOperations";
import { log } from "@/lib/logger";
import { t, type MessageKey } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import type { ClaimView, SourceRef, TopicKind, TopicPage } from "@/lib/knowledge/types";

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

function host(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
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
  const sub = [host(source.url), readDate(source.digestedAt)].filter(Boolean).join(" · ");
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
        {(sub || note) && (
          <p className="text-[12px] text-muted-foreground">
            {sub}
            {sub && note ? " · " : ""}
            {note}
          </p>
        )}
      </div>
    </div>
  );
}

function Claim({ claim, onOpen }: { claim: ClaimView; onOpen: OpenSource }) {
  const openable = claim.source.path !== null;
  return (
    <li>
      <button
        type="button"
        disabled={!openable}
        onClick={() => onOpen(claim.source, claim.quote)}
        aria-label={`${claim.text} — ${t("knowledge.openSource", { title: claim.source.title })}`}
        className={cn(
          "group/claim w-full rounded-md px-3 py-2 text-left",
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
    </li>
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
        {t("knowledge.back")}
      </button>

      <header className="mt-4">
        <h1 id="knowledge-topic-title" className="font-serif text-[26px] font-semibold leading-tight text-foreground">
          {page.name}
        </h1>
        <p className="mt-1 text-[12.5px] text-muted-foreground tabular-nums">
          {[
            kindLabel(page.kind),
            t("knowledge.sourceCount", { count: page.sources.length }),
            t("knowledge.claimCount", { count: page.claims.length }),
          ].join(" · ")}
        </p>
      </header>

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
