import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { t } from "@/lib/i18n";
import { topicKey } from "@/lib/knowledge/phone-knowledge";
import type { TopicSummary } from "@/lib/knowledge/types";
import { useLocale } from "@/lib/useLocale";
import { useMobileStore } from "@/stores/mobile-store";
import { usePhoneKnowledgeStore } from "@/stores/phone-knowledge-store";
import { ChromeButton, CONTENT_INSETS, Island, SearchIsland } from "./Chrome";
import { BrowserError, BrowserSkeleton } from "./BrowserStates";
import { a11yRootProps, useA11yPrefs, useNativeChrome } from "./useNativeChrome";

/** Identifies the library the records belong to, so another library's are
 *  never shown for this one. */
export function libraryKeyOf(state: { libraryKind: string | null; libraryName: string }): string {
  return `${state.libraryKind ?? ""}:${state.libraryName}`;
}

/** Where the list was scrolled to when a topic was opened, so Back returns
 *  to the same row. Session only, and only for the unfiltered list. */
let rememberedScroll = 0;

/**
 * Knowledge on the phone: the topics.
 *
 * Read-only. The Mac reads the documents and writes what they say into the
 * library; this lists it. Web-rendered with the native back/title chrome,
 * like Edit Home, so there is no Swift in it.
 */
export function KnowledgeTopics() {
  const a11y = useA11yPrefs();
  useLocale();
  const library = useMobileStore(libraryKeyOf);
  const closeKnowledge = useMobileStore((s) => s.closeKnowledge);
  const openKnowledgeTopic = useMobileStore((s) => s.openKnowledgeTopic);
  const status = usePhoneKnowledgeStore((s) => s.status);
  const knowledge = usePhoneKnowledgeStore((s) => s.knowledge);
  const error = usePhoneKnowledgeStore((s) => s.error);
  const done = usePhoneKnowledgeStore((s) => s.done);
  const total = usePhoneKnowledgeStore((s) => s.total);
  const waiting = usePhoneKnowledgeStore((s) => s.waiting);
  const leftOut = usePhoneKnowledgeStore((s) => s.leftOut);
  const load = usePhoneKnowledgeStore((s) => s.load);
  const [query, setQuery] = useState("");
  const scroller = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    void load(library);
  }, [library, load]);

  const topics = useMemo(() => knowledge?.topics ?? [], [knowledge]);
  const shown = useMemo(() => {
    const needle = topicKey(query);
    return needle === "" ? topics : topics.filter((topic) => topicKey(topic.name).includes(needle));
  }, [topics, query]);

  const ready = status === "ready" && knowledge !== null;
  useLayoutEffect(() => {
    if (ready && scroller.current) scroller.current.scrollTop = rememberedScroll;
    // Once, when the list first has rows to scroll to.
  }, [ready]);

  const open = (topic: TopicSummary) => {
    rememberedScroll = query === "" ? (scroller.current?.scrollTop ?? 0) : 0;
    openKnowledgeTopic(topic.name);
  };
  const back = () => {
    rememberedScroll = 0;
    closeKnowledge();
  };

  const count = t("knowledge.topicCount", { count: shown.length });
  const nativeChrome = useNativeChrome(
    {
      topLeft: { id: "back", icon: "chevron.backward" },
      topCenter: { title: t("knowledge.title") },
      ...(ready && topics.length > 0 ? { search: { placeholder: t("knowledge.filter"), status: count } } : {}),
    },
    {
      back,
      "search-query": (value?: string) => setQuery(value ?? ""),
      "search-close": () => setQuery(""),
    },
  );

  return (
    <div className="relative h-full w-full bg-background" data-testid="phone-knowledge" {...a11yRootProps(a11y)}>
      <div ref={scroller} className="absolute inset-0 overflow-y-auto" style={CONTENT_INSETS}>
        {!nativeChrome && (
          <div className="px-4 pb-1 pt-2">
            <h1 className="truncate text-[length:calc(1.5rem*var(--ns-a11y-scale,1))] font-bold text-foreground">
              {t("knowledge.title")}
            </h1>
          </div>
        )}
        {status === "loading" && (
          <>
            <p
              className="px-4 py-2 text-[length:calc(0.8125rem*var(--ns-a11y-scale,1))] tabular-nums text-muted-foreground"
              role="status"
            >
              {total > 0 ? t("knowledge.phone.reading", { done, total }) : t("knowledge.phone.looking")}
            </p>
            <BrowserSkeleton />
          </>
        )}
        {status === "error" && <BrowserError message={error ?? ""} onRetry={() => void load(library)} />}
        {ready && (
          <>
            {topics.length > 0 && (
              <p className="px-4 pb-2 pt-1 text-[length:calc(0.8125rem*var(--ns-a11y-scale,1))] text-muted-foreground">
                {t("knowledge.phone.from", { documents: t("knowledge.sourceCount", { count: knowledge.sources }) })}
              </p>
            )}
            {(waiting > 0 || leftOut > 0) && (
              <p
                className="px-4 pb-2 text-[length:calc(0.8125rem*var(--ns-a11y-scale,1))] text-muted-foreground"
                data-testid="phone-knowledge-partial"
              >
                {[
                  waiting > 0 ? t("knowledge.phone.waiting", { count: waiting }) : null,
                  leftOut > 0 ? t("knowledge.phone.leftOut", { count: leftOut }) : null,
                ]
                  .filter(Boolean)
                  .join(" ")}
              </p>
            )}
            {topics.length === 0 ? (
              <div className="px-8 py-16 text-center">
                <p
                  className="text-[length:calc(0.9375rem*var(--ns-a11y-scale,1))] text-foreground"
                  style={{ fontWeight: "max(500, var(--ns-a11y-weight, 400))" }}
                >
                  {t("knowledge.empty")}
                </p>
                <p className="mx-auto mt-1 max-w-xs text-[length:calc(0.8125rem*var(--ns-a11y-scale,1))] text-muted-foreground">
                  {t("knowledge.phone.emptyHint")}
                </p>
              </div>
            ) : shown.length === 0 ? (
              <p className="px-4 py-8 text-center text-[length:calc(0.875rem*var(--ns-a11y-scale,1))] text-muted-foreground">
                {t("knowledge.noMatch", { query: query.trim() })}
              </p>
            ) : (
              <ul aria-label={t("knowledge.title")}>
                {shown.map((topic) => (
                  <li key={topic.name} className="border-b border-border">
                    <button
                      type="button"
                      onClick={() => open(topic)}
                      className="ios-press-row flex min-h-11 w-full items-center gap-3 px-4 py-2.5 text-left"
                      data-testid="phone-knowledge-topic"
                    >
                      <span className="min-w-0 flex-1">
                        <span
                          className="block truncate text-[length:calc(1.0625rem*var(--ns-a11y-scale,1))] text-foreground"
                          style={{ fontWeight: "var(--ns-a11y-weight, 400)" }}
                        >
                          {topic.name}
                        </span>
                        <span className="block truncate text-[length:calc(0.8125rem*var(--ns-a11y-scale,1))] tabular-nums text-muted-foreground">
                          {[
                            t(`knowledge.kind.${topic.kind}`),
                            t("knowledge.sourceCount", { count: topic.sourceCount }),
                            topic.claimCount > 0 ? t("knowledge.claimCount", { count: topic.claimCount }) : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      </span>
                      <ChevronRight strokeWidth={1.5} className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
      {!nativeChrome && (
        <Island corner="top-left">
          <ChromeButton label={t("reader.back")} onClick={back}>
            <ChevronLeft strokeWidth={1.5} className="h-4 w-4" />
          </ChromeButton>
        </Island>
      )}
      {!nativeChrome && ready && topics.length > 0 && (
        <SearchIsland query={query} onQueryChange={setQuery} placeholder={t("knowledge.filter")} status={count} />
      )}
    </div>
  );
}
