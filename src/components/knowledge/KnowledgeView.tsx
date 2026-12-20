import { useEffect, useRef } from "react";
import { Search } from "lucide-react";
import { t } from "@/lib/i18n";
import { useLocale } from "@/lib/useLocale";
import { cn } from "@/lib/utils";
import { useKnowledgeStore, type KnowledgeListView } from "@/stores/knowledge-store";
import { useKnowledgeDigestStore } from "@/stores/knowledge-digest-store";
import type { TopicSummary } from "@/lib/knowledge/types";
import { DigestStatus } from "./DigestStatus";
import { FoundStatements } from "./FoundStatements";
import { ReviewView } from "./ReviewView";
import { TopicMapView } from "./TopicMapView";
import { kindLabel, TopicPageView } from "./TopicPageView";

function ViewSwitch({ view }: { view: KnowledgeListView }) {
  const entries: { id: KnowledgeListView; label: string }[] = [
    { id: "topics", label: t("knowledge.view.topics") },
    { id: "map", label: t("knowledge.view.map") },
    { id: "review", label: t("knowledge.view.review") },
  ];
  return (
    <div className="mt-4 flex gap-1" role="group" aria-label={t("knowledge.view.label")}>
      {entries.map((entry) => (
        <button
          key={entry.id}
          type="button"
          aria-pressed={view === entry.id}
          onClick={() => useKnowledgeStore.getState().showView(entry.id)}
          className={cn(
            "h-7 rounded-md px-2.5 text-xs transition-colors",
            "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)]",
            view === entry.id ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
          )}
          data-testid={`knowledge-view-${entry.id}`}
        >
          {entry.label}
        </button>
      ))}
    </div>
  );
}

function TopicRow({ topic, onOpen }: { topic: TopicSummary; onOpen: (name: string) => void }) {
  return (
    <li>
      <button
        type="button"
        onClick={() => onOpen(topic.name)}
        className="flex w-full items-baseline gap-3 rounded-md px-3 py-2 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)]"
        data-testid="knowledge-topic-row"
      >
        <span className="min-w-0 flex-1 truncate font-serif text-[15px] font-semibold text-foreground">{topic.name}</span>
        <span className="shrink-0 text-[12px] text-muted-foreground tabular-nums">
          {[
            kindLabel(topic.kind),
            t("knowledge.sourceCount", { count: topic.sourceCount }),
            t("knowledge.claimCount", { count: topic.claimCount }),
          ].join(" · ")}
        </span>
      </button>
    </li>
  );
}

/**
 * The Knowledge screen — a mode of the document column, like the Inbox.
 *
 * Two levels and no more: a list (the topics, or what needs looking at), and
 * one topic. Escape goes back up a level and then out, so it is never a place
 * you cannot leave.
 */
export function KnowledgeView() {
  // `t()` reads module state — subscribe so a language change repaints this.
  useLocale();
  const topic = useKnowledgeStore((s) => s.topic);
  const page = useKnowledgeStore((s) => s.page);
  const topics = useKnowledgeStore((s) => s.topics);
  const overview = useKnowledgeStore((s) => s.overview);
  const filter = useKnowledgeStore((s) => s.filter);
  const view = useKnowledgeStore((s) => s.view);
  const error = useKnowledgeStore((s) => s.error);
  const loading = useKnowledgeStore((s) => s.loading);
  const setFilter = useKnowledgeStore((s) => s.setFilter);
  const showTopic = useKnowledgeStore((s) => s.showTopic);

  // Opening the screen is the moment to notice records another Mac wrote and
  // to recount what is waiting — both cheap, both stale otherwise.
  useEffect(() => {
    void useKnowledgeStore.getState().sync();
    void useKnowledgeDigestStore.getState().refreshPending();
  }, []);

  // Escape goes up a level, then out — the Recordings screen's rule, with its
  // exceptions: not when something on top (a dialog, a menu, a filter with
  // text in it) has a better claim to the key, and not when the key was
  // pressed somewhere else entirely (the command bar).
  const rootRef = useRef<HTMLDivElement>(null);
  // Opened from the sidebar row, focus would stay on that row — outside this
  // screen, where Escape is not ours to take. Bring it in.
  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target instanceof Node ? event.target : null;
      const inView = target === document.body || (target !== null && rootRef.current?.contains(target) === true);
      if (!inView) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]')) return;
      const store = useKnowledgeStore.getState();
      if (target instanceof HTMLInputElement && target.type === "search" && target.value !== "") {
        store.setFilter("");
        return;
      }
      event.preventDefault();
      if (store.topic !== null) store.showTopic(null);
      else if (store.view !== "topics") store.showView("topics");
      else store.closeKnowledge();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const empty = overview.sources === 0;

  return (
    <div ref={rootRef} tabIndex={-1} className="relative flex h-full flex-col outline-none" data-testid="knowledge-view">
      <div className="relative flex-1 overflow-y-auto">
        {/* The bottom padding keeps the last row clear of the floating command
            bar and the orb, which sit over this column. */}
        <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col px-6 pb-36 pt-6">
          {topic !== null && page ? (
            <TopicPageView page={page} />
          ) : (
            <>
              <header>
                <div className="flex items-baseline gap-3">
                  <h1 className="font-serif text-[22px] font-semibold text-foreground">{t("knowledge.title")}</h1>
                  {!empty && (
                    <span className="text-[12.5px] text-muted-foreground tabular-nums" data-testid="knowledge-counts">
                      {[
                        t("knowledge.topicCount", { count: overview.topics }),
                        t("knowledge.sourceCount", { count: overview.sources }),
                        t("knowledge.claimCount", { count: overview.claims }),
                      ].join(" · ")}
                    </span>
                  )}
                </div>
                <p className="mt-1 max-w-xl text-xs text-muted-foreground">{t("knowledge.subtitle")}</p>
              </header>

              {/* Also with nothing learned yet: documents that were set aside
                  are listed under Review, and that is where "why is nothing
                  here?" is answered. */}
              <ViewSwitch view={view} />

              {view === "topics" && <DigestStatus />}

              {error && (
                <p role="alert" className="mt-4 text-xs text-destructive" data-testid="knowledge-error">
                  {t("knowledge.loadFailed", { error })}
                </p>
              )}

              {view === "review" ? (
                <ReviewView />
              ) : view === "map" ? (
                <TopicMapView />
              ) : empty && !loading && !error ? (
                <div className="mt-16 text-center" data-testid="knowledge-empty">
                  <p className="font-serif text-[17px] text-foreground">{t("knowledge.empty")}</p>
                  <p className="mx-auto mt-1 max-w-sm text-xs text-muted-foreground">{t("knowledge.emptyHint")}</p>
                </div>
              ) : (
                !empty && (
                  <>
                    <label className="mt-4 flex h-8 max-w-xs items-center gap-2 rounded-md border border-border px-2.5 text-xs text-muted-foreground focus-within:border-foreground/40">
                      <Search className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                      <input
                        type="search"
                        value={filter}
                        onChange={(event) => setFilter(event.target.value)}
                        placeholder={t("knowledge.filter")}
                        aria-label={t("knowledge.filter")}
                        className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
                        data-testid="knowledge-filter"
                      />
                    </label>
                    {topics.length === 0 && filter.trim() !== "" ? (
                      <p className="mt-6 text-xs text-muted-foreground" data-testid="knowledge-no-match">
                        {t("knowledge.noMatch", { query: filter.trim() })}
                      </p>
                    ) : (
                      <ul className="mt-3 flex flex-col" aria-label={t("knowledge.title")} data-testid="knowledge-topics">
                        {topics.map((entry) => (
                          <TopicRow key={entry.name} topic={entry} onOpen={showTopic} />
                        ))}
                      </ul>
                    )}
                    <FoundStatements query={filter} />
                  </>
                )
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
