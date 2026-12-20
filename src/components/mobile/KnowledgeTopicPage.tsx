import { useEffect, useMemo } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { t } from "@/lib/i18n";
import type { PhoneSource } from "@/lib/knowledge/phone-knowledge";
import { useFormatLocale, useLocale } from "@/lib/useLocale";
import { useMobileStore } from "@/stores/mobile-store";
import { usePhoneKnowledgeStore } from "@/stores/phone-knowledge-store";
import { ChromeButton, CONTENT_INSETS, Island } from "./Chrome";
import { BrowserError, BrowserSkeleton } from "./BrowserStates";
import { libraryKeyOf } from "./KnowledgeTopics";
import { a11yRootProps, useA11yPrefs, useNativeChrome } from "./useNativeChrome";

const SECTION_TITLE =
  "px-4 pb-1 pt-5 text-[length:calc(0.8125rem*var(--ns-a11y-scale,1))] font-medium text-muted-foreground";

function fileName(relPath: string): string {
  return relPath.split("/").pop() ?? relPath;
}

function titleOf(source: PhoneSource): string {
  return source.title || (source.relPath ? fileName(source.relPath) : t("knowledge.phone.untitled"));
}

/**
 * Knowledge on the phone: one topic. What the documents say about it, each
 * claim with the passage it rests on and the document it came from; the
 * documents; and the topics found in the same documents.
 *
 * A document opens in the reader, from its beginning: the phone's reader
 * cannot be sent to a passage, so the passage is shown here instead.
 */
export function KnowledgeTopicPage({ name }: { name: string }) {
  const a11y = useA11yPrefs();
  useLocale();
  const locale = useFormatLocale();
  const library = useMobileStore(libraryKeyOf);
  const closeKnowledgeTopic = useMobileStore((s) => s.closeKnowledgeTopic);
  const openKnowledgeTopic = useMobileStore((s) => s.openKnowledgeTopic);
  const openDocument = useMobileStore((s) => s.openDocument);
  const status = usePhoneKnowledgeStore((s) => s.status);
  const knowledge = usePhoneKnowledgeStore((s) => s.knowledge);
  const error = usePhoneKnowledgeStore((s) => s.error);
  const load = usePhoneKnowledgeStore((s) => s.load);

  // Opened straight at a topic (a restored session), nothing is loaded yet.
  useEffect(() => {
    if (usePhoneKnowledgeStore.getState().knowledge === null) void load(library);
  }, [library, load]);

  const page = useMemo(() => knowledge?.page(name) ?? null, [knowledge, name]);
  const title = page?.name ?? name;

  const nativeChrome = useNativeChrome(
    {
      topLeft: { id: "back", icon: "chevron.backward" },
      topCenter: { title },
    },
    { back: () => closeKnowledgeTopic() },
  );

  const open = (source: PhoneSource) => {
    if (!source.relPath) return;
    openDocument({ relPath: source.relPath, name: fileName(source.relPath), title: source.title || undefined });
  };
  const dateOf = (iso: string): string => {
    const at = new Date(iso);
    return Number.isNaN(at.getTime())
      ? ""
      : at.toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" });
  };

  return (
    <div className="relative h-full w-full bg-background" data-testid="phone-knowledge-page" {...a11yRootProps(a11y)}>
      <div className="absolute inset-0 overflow-y-auto" style={CONTENT_INSETS}>
        {!nativeChrome && (
          <div className="px-4 pb-1 pt-2">
            <h1 className="text-[length:calc(1.5rem*var(--ns-a11y-scale,1))] font-bold text-foreground">{title}</h1>
          </div>
        )}
        {knowledge === null && status === "error" && (
          <BrowserError message={error ?? ""} onRetry={() => void load(library)} />
        )}
        {knowledge === null && status !== "error" && <BrowserSkeleton />}
        {knowledge !== null && page === null && (
          <p
            className="px-8 py-16 text-center text-[length:calc(0.875rem*var(--ns-a11y-scale,1))] text-muted-foreground"
            data-testid="phone-knowledge-gone"
          >
            {t("knowledge.phone.gone")}
          </p>
        )}
        {page && (
          <>
            <p className="px-4 text-[length:calc(0.8125rem*var(--ns-a11y-scale,1))] tabular-nums text-muted-foreground">
              {[
                t(`knowledge.kind.${page.kind}`),
                t("knowledge.sourceCount", { count: page.sources.length }),
                page.claims.length > 0 ? t("knowledge.claimCount", { count: page.claims.length }) : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
            {page.merged.length > 0 && (
              <p className="px-4 pt-1 text-[length:calc(0.8125rem*var(--ns-a11y-scale,1))] text-muted-foreground">
                {t("knowledge.phone.also", { names: page.merged.join(", ") })}
              </p>
            )}

            {page.claims.length === 0 ? (
              <p className="px-4 pt-4 text-[length:calc(0.875rem*var(--ns-a11y-scale,1))] text-muted-foreground">
                {t("knowledge.phone.noClaims")}
              </p>
            ) : (
              <ul className="pt-2" aria-label={t("knowledge.phone.claimsTitle")}>
                {page.claims.map((claim, index) => (
                  <li
                    key={`${claim.source.id}:${index}`}
                    className="border-b border-border px-4 py-3"
                    data-testid="phone-knowledge-claim"
                  >
                    <p
                      className="text-[length:calc(1rem*var(--ns-a11y-scale,1))] leading-snug text-foreground"
                      style={{ fontWeight: "var(--ns-a11y-weight, 400)" }}
                    >
                      {claim.text}
                    </p>
                    <blockquote className="mt-2 border-l-2 border-border pl-3 text-[length:calc(0.875rem*var(--ns-a11y-scale,1))] leading-snug text-muted-foreground">
                      {claim.quote}
                      {claim.page ? (
                        <span className="text-muted-foreground/80" data-testid="phone-knowledge-claim-page">
                          {" · "}
                          {t("knowledge.page", { page: claim.page })}
                        </span>
                      ) : null}
                    </blockquote>
                    {claim.source.relPath ? (
                      <button
                        type="button"
                        onClick={() => open(claim.source)}
                        aria-label={t("knowledge.openDocument", { title: titleOf(claim.source) })}
                        className="ios-press-row -mx-1 mt-1 flex min-h-11 max-w-full items-center gap-1 rounded-md px-1 text-left text-[length:calc(0.8125rem*var(--ns-a11y-scale,1))] text-foreground underline decoration-border underline-offset-4"
                        data-testid="phone-knowledge-claim-source"
                      >
                        <span className="truncate">{titleOf(claim.source)}</span>
                      </button>
                    ) : (
                      <p className="mt-2 truncate text-[length:calc(0.8125rem*var(--ns-a11y-scale,1))] text-muted-foreground">
                        {titleOf(claim.source)}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}

            <h2 className={SECTION_TITLE}>{t("knowledge.phone.documents")}</h2>
            <ul aria-label={t("knowledge.phone.documents")}>
              {page.sources.map((source) => {
                const row = (
                  <>
                    <span className="min-w-0 flex-1">
                      <span
                        className="block truncate text-[length:calc(1rem*var(--ns-a11y-scale,1))] text-foreground"
                        style={{ fontWeight: "var(--ns-a11y-weight, 400)" }}
                      >
                        {titleOf(source)}
                      </span>
                      <span className="block truncate text-[length:calc(0.8125rem*var(--ns-a11y-scale,1))] text-muted-foreground">
                        {[dateOf(source.digestedAt), source.relPath ? null : t("knowledge.phone.notInLibrary")]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </span>
                    {source.relPath && (
                      <ChevronRight strokeWidth={1.5} className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                    )}
                  </>
                );
                return (
                  <li key={source.id} className="border-b border-border" data-testid="phone-knowledge-source">
                    {source.relPath ? (
                      <button
                        type="button"
                        onClick={() => open(source)}
                        className="ios-press-row flex min-h-11 w-full items-center gap-3 px-4 py-2.5 text-left"
                      >
                        {row}
                      </button>
                    ) : (
                      <div className="flex min-h-11 w-full items-center gap-3 px-4 py-2.5">{row}</div>
                    )}
                  </li>
                );
              })}
            </ul>

            {page.related.length > 0 && (
              <>
                <h2 className={SECTION_TITLE}>{t("knowledge.related")}</h2>
                <ul className="flex flex-wrap gap-2 px-4 pb-4 pt-1" aria-label={t("knowledge.related")}>
                  {page.related.map((related) => (
                    <li key={related.name}>
                      <button
                        type="button"
                        onClick={() => openKnowledgeTopic(related.name)}
                        className="ios-press-row flex min-h-11 items-center gap-1.5 rounded-full border border-border px-3 text-[length:calc(0.875rem*var(--ns-a11y-scale,1))] text-foreground"
                        data-testid="phone-knowledge-related"
                      >
                        <span className="max-w-[60vw] truncate">{related.name}</span>
                        <span className="tabular-nums text-muted-foreground">{related.shared}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </div>
      {!nativeChrome && (
        <Island corner="top-left">
          <ChromeButton label={t("knowledge.back")} onClick={() => closeKnowledgeTopic()}>
            <ChevronLeft strokeWidth={1.5} className="h-4 w-4" />
          </ChromeButton>
        </Island>
      )}
    </div>
  );
}
