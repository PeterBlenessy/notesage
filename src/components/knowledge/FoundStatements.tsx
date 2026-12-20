import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { log } from "@/lib/logger";
import { tauriApi } from "@/lib/tauri";
import { cn } from "@/lib/utils";
import { addByMeaning, findByWords, findQuery, type FoundStatement } from "@/lib/knowledge/find-statements";
import { useKnowledgeMeaningStore } from "@/stores/knowledge-meaning-store";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { useOpenSource, type OpenSource } from "./useOpenSource";

/** How long the box is left alone before the claims are searched: a search
 *  by meaning runs a model, and a letter at a time is not a question. */
export const FIND_DEBOUNCE_MS = 300;

function FoundRow({ found, onOpen }: { found: FoundStatement; onOpen: OpenSource }) {
  const { hit, byMeaning } = found;
  const openable = hit.source.path !== null;
  // A label replaces what is inside the button for a screen reader, so it
  // has to say what the row shows: the claim, where it is from, and that it
  // was found by meaning and not by its words.
  const label = [
    hit.text,
    t("knowledge.openSource", { title: hit.source.title }),
    hit.page ? t("knowledge.page", { page: hit.page }) : null,
    byMeaning ? t("knowledge.found.byMeaning") : null,
  ]
    .filter((part): part is string => part !== null)
    .join(" — ");
  return (
    <li>
      <button
        type="button"
        disabled={!openable}
        onClick={() => onOpen(hit.source, hit.quote, hit.page)}
        aria-label={label}
        className={cn(
          "w-full rounded-md px-3 py-2 text-left",
          "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)]",
          openable && "transition-colors hover:bg-muted/50",
        )}
        data-testid="knowledge-found"
        data-by-meaning={byMeaning}
      >
        <span className="block text-[14px] leading-snug text-foreground">{hit.text}</span>
        <span className="mt-1 block border-l-2 border-border pl-2 text-[12.5px] italic leading-snug text-muted-foreground">
          {hit.quote}
        </span>
        <span className="mt-1 block text-[12px] text-muted-foreground">
          {hit.source.title}
          {hit.page ? ` · ${t("knowledge.page", { page: hit.page })}` : null}
          {byMeaning ? (
            <span data-testid="knowledge-found-by-meaning">
              {" · "}
              {t("knowledge.found.byMeaning")}
            </span>
          ) : null}
        </span>
      </button>
    </li>
  );
}

/**
 * The claims the search box finds, under the topics it finds.
 *
 * By their words at once; and, when the user has the model for it, by what
 * they mean a moment later — those are added below, marked, and never move
 * what is already listed.
 */
export function FoundStatements({ query }: { query: string }) {
  const byMeaning = useKnowledgeMeaningStore((s) => s.status?.installed === true);
  // New claims are a reason to look again.
  const claims = useKnowledgeStore((s) => s.overview.claims);
  const [found, setFound] = useState<FoundStatement[]>([]);
  const [pending, setPending] = useState(false);
  const openSource = useOpenSource();

  useEffect(() => {
    const wanted = findQuery(query);
    setPending(false);
    if (wanted === null) {
      setFound([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        let words: FoundStatement[] = [];
        try {
          words = await findByWords(tauriApi, wanted, byMeaning);
        } catch (error) {
          log.warn("knowledge", "Could not search the claims", error);
        }
        if (cancelled) return;
        setFound(words);
        if (!byMeaning) return;
        setPending(true);
        try {
          const all = await addByMeaning(tauriApi, wanted, words);
          if (!cancelled) setFound(all);
        } catch (error) {
          // The words' results stand.
          log.warn("knowledge", "Could not search the claims by meaning", error);
        } finally {
          if (!cancelled) setPending(false);
        }
      })();
    }, FIND_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, byMeaning, claims]);

  if (found.length === 0 && !pending) return null;

  return (
    <section className="mt-6" aria-label={t("knowledge.found.title")} data-testid="knowledge-found-list">
      <h2 className="px-3 text-[12px] font-medium uppercase tracking-wide text-muted-foreground">
        {t("knowledge.found.title")}
      </h2>
      {found.length > 0 && (
        <ul className="mt-1 flex flex-col">
          {found.map((entry, index) => (
            <FoundRow key={`${entry.hit.source.id}:${entry.hit.start}:${index}`} found={entry} onOpen={openSource} />
          ))}
        </ul>
      )}
      <p className="px-3 pt-1 text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="knowledge-found-pending">
        {pending ? t("knowledge.found.searching") : ""}
      </p>
    </section>
  );
}
