import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { t } from "@/lib/i18n";
import { log } from "@/lib/logger";
import { cn } from "@/lib/utils";
import type { TopicSummary } from "@/lib/knowledge/types";
import { tauriApi } from "@/lib/tauri";
import { useKnowledgeStore } from "@/stores/knowledge-store";

/** Topics offered at once; the field narrows them. */
const OFFERED = 40;
/** Typing settles before the backend is asked. */
const SEARCH_DELAY_MS = 150;

function sameName(a: string, b: string): boolean {
  const key = (name: string) => name.replace(/\s+/g, " ").trim().toLowerCase();
  return key(a) === key(b);
}

interface MergeTopicDialogProps {
  /** The topic that becomes part of another. */
  topic: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Make one topic part of another: two names for one thing.
 *
 * The list is asked of the backend, not taken from the topic list on screen,
 * which is whatever the user last filtered it to. Nothing is lost by a merge
 * and it can be taken back — said in the dialog, because "merge" otherwise
 * reads as something you cannot undo.
 */
export function MergeTopicDialog({ topic, open, onOpenChange }: MergeTopicDialogProps) {
  const [query, setQuery] = useState("");
  // `null` until the first answer: an empty list would read as "no other
  // topic matches" while the question is still out.
  const [topics, setTopics] = useState<TopicSummary[] | null>(null);
  const [listFailed, setListFailed] = useState(false);
  const [target, setTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setTopics(null);
    setListFailed(false);
    setTarget(null);
    setBusy(false);
    setError(null);
  }, [open, topic]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const wanted = query.trim();
    const timer = window.setTimeout(
      () => {
        tauriApi
          .knowledgeTopics(wanted === "" ? null : wanted, OFFERED + 1)
          .then((found) => {
            if (cancelled) return;
            setTopics(found.filter((entry) => !sameName(entry.name, topic)).slice(0, OFFERED));
            setListFailed(false);
          })
          .catch((err: unknown) => {
            log.warn("knowledge", "Could not list topics to merge into", err);
            if (cancelled) return;
            setTopics([]);
            setListFailed(true);
          });
      },
      wanted === "" ? 0 : SEARCH_DELAY_MS,
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query, topic]);

  const merge = async () => {
    if (target === null) return;
    setBusy(true);
    setError(null);
    try {
      await useKnowledgeStore.getState().mergeTopics(topic, target);
      onOpenChange(false);
    } catch (err) {
      // The backend's own words are for the log; the dialog speaks the
      // app's language.
      log.warn("knowledge", "Could not merge the topics", err);
      setError(t("knowledge.merge.failed", { name: topic }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-testid="knowledge-merge-dialog">
        <DialogHeader>
          <DialogTitle>{t("knowledge.merge.title", { name: topic })}</DialogTitle>
          <DialogDescription>{t("knowledge.merge.description")}</DialogDescription>
        </DialogHeader>
        <Input
          type="search"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setTarget(null);
          }}
          placeholder={t("knowledge.filter")}
          aria-label={t("knowledge.filter")}
          autoFocus
          data-testid="knowledge-merge-filter"
        />
        {/* A list of toggle buttons, one pressed at most. Not a listbox: that
            role promises arrow-key movement and owns its options directly. */}
        <ul
          className="-mx-1 flex max-h-56 min-h-9 flex-col overflow-y-auto"
          aria-label={t("knowledge.merge.choose")}
          aria-busy={topics === null}
          data-testid="knowledge-merge-list"
        >
          {topics === null ? null : listFailed ? (
            <li className="px-3 py-2 text-xs text-destructive" role="alert" data-testid="knowledge-merge-list-failed">
              {t("knowledge.merge.listFailed")}
            </li>
          ) : topics.length === 0 ? (
            <li className="px-3 py-2 text-xs text-muted-foreground">{t("knowledge.merge.noTopics")}</li>
          ) : (
            topics.map((entry) => (
              <li key={entry.name}>
                <button
                  type="button"
                  aria-pressed={target === entry.name}
                  onClick={() => setTarget(entry.name)}
                  className={cn(
                    "flex w-full items-baseline gap-3 rounded-md px-3 py-1.5 text-left text-sm transition-colors",
                    "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)]",
                    target === entry.name ? "bg-muted text-foreground" : "text-foreground hover:bg-muted/50",
                  )}
                  data-testid="knowledge-merge-option"
                >
                  <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {t("knowledge.claimCount", { count: entry.claimCount })}
                  </span>
                </button>
              </li>
            ))
          )}
        </ul>
        {/* Always in the tree, so a screen reader announces the text when it
            appears; an element inserted together with its text often is not. */}
        <p className="min-h-4 text-xs text-muted-foreground" role="status" data-testid="knowledge-merge-summary">
          {target !== null ? t("knowledge.merge.summary", { from: topic, into: target }) : ""}
        </p>
        {error && (
          <p className="text-xs text-destructive" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t("knowledge.cancel")}
          </Button>
          <Button type="button" disabled={busy || target === null} onClick={() => void merge()} data-testid="knowledge-merge-confirm">
            {t("knowledge.merge.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
