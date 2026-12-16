import { memo, useEffect, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from "react";
import { Pin, Trash2 } from "lucide-react";
import { FileIcon } from "@/components/sidebar/FileIcon";
import { useInboxStore, type InboxItem } from "@/stores/inbox-store";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { getDesktopThumbnail, type DesktopThumbnail, type ThumbnailSlot } from "@/lib/desktop-thumbnails";
import { isFinished, isUnread, type ReadingProgressEntry } from "@/lib/reading-progress-file";
import { readingLine } from "@/components/mobile/reading-progress";
import { beginFileDrag, FILE_DRAG_PATHS_MIME } from "@/components/sidebar/quiet/file-drag";
import type { InboxCardMeta } from "@/lib/tauri";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export interface InboxRowProps {
  item: InboxItem;
  meta: InboxCardMeta | null | undefined;
  entry: ReadingProgressEntry | undefined;
  selected: boolean;
  cursor: boolean;
  condensed: boolean;
  pinned: boolean;
  destinationName: string | null;
  /** 1-based position among the visible items, and their count. The list
   *  is windowed, so the DOM alone no longer tells a screen reader either. */
  posInSet: number;
  setSize: number;
  onOpen: (item: InboxItem) => void;
  onSelect: (item: InboxItem, modifiers: { shift: boolean; meta: boolean }) => void;
  onFileToLast: (paths: string[]) => void;
  onTogglePin: (paths: string[]) => void;
  onTrash: (paths: string[]) => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  registerRef: (path: string, el: HTMLElement | null) => void;
}

/** Topics shown on a row; the rest are on the topic pages. */
const ROW_TOPICS = 4;

function formatSize(item: InboxItem): string | null {
  return item.kind === "html" || item.kind === "markdown" ? null : item.kind.toUpperCase();
}

/**
 * The thumbnail slot: 56pt (40pt condensed), picture or type icon.
 *
 * Runs only for rows that are mounted, and the list mounts only the rows on
 * screen — so this is also where "thumbnails for visible rows only" is
 * decided. `slot` says how large the picture is shown; it is cached at
 * that size.
 */
export function useInboxThumbnail(item: InboxItem, slot: ThumbnailSlot = "row"): DesktopThumbnail | null {
  const [thumb, setThumb] = useState<DesktopThumbnail | null>(null);
  useEffect(() => {
    let cancelled = false;
    void getDesktopThumbnail(
      { name: item.name, path: item.path, is_directory: false, hidden: false, modified: item.modified },
      slot,
    ).then((result) => {
      if (!cancelled) setThumb(result);
    });
    return () => {
      cancelled = true;
    };
  }, [item.path, item.name, item.modified, slot]);
  return thumb;
}

/** Ask for the article header of an item that is on screen. `load()` does
 *  not: a header is a whole-file read of the capture. */
export function useInboxMeta(item: InboxItem): void {
  useEffect(() => {
    useInboxStore.getState().ensureMeta(item);
  }, [item]);
}

/**
 * A read-later row (the phone's article row, thumbnail on the left):
 * unread dot · thumbnail · title · `site · 2 of 4 min left` with a progress
 * bar · two-line excerpt. Documents show their type instead of a reading
 * time. Hover reveals the triage actions; the whole row is a drag source
 * for filing into a project.
 */
function InboxRowImpl({
  item, meta, entry, selected, cursor, condensed, pinned, destinationName, posInSet, setSize,
  onOpen, onSelect, onFileToLast, onTogglePin, onTrash, onKeyDown, registerRef,
}: InboxRowProps) {
  const thumb = useInboxThumbnail(item);
  useInboxMeta(item);
  const title = meta?.title ?? item.name.replace(/\.html?$/i, "");
  const unread = isUnread(entry);
  const finished = isFinished(entry);
  const fraction = entry?.fraction ?? 0;
  const line = meta ? readingLine(meta.minutes, fraction) : null;
  const type = formatSize(item);
  const sub = [meta?.site, line].filter(Boolean);
  // What was learned from it, once it has been read: says more than the
  // page's own opening lines, and its topics are a way into Knowledge.
  const brief = useKnowledgeStore((s) => s.briefs[item.path]);
  const summary = brief?.summary || meta?.excerpt;
  const topics = brief?.topics.slice(0, ROW_TOPICS) ?? [];

  const onClick = (event: MouseEvent<HTMLElement>) => {
    if (event.detail === 2) {
      onOpen(item);
      return;
    }
    onSelect(item, { shift: event.shiftKey, meta: event.metaKey || event.ctrlKey });
    // The row is only tabbable while it is the cursor, so a click on any
    // other row lands focus nowhere and the next key goes to the body.
    // Take focus explicitly; `.focus()` works on tabIndex -1.
    event.currentTarget.focus();
  };

  const onDragStart = (event: DragEvent<HTMLElement>) => {
    // Drag the selection when the row is part of it, else just this row.
    const store = useInboxStore.getState();
    const paths = store.selection.includes(item.path) ? store.selection : [item.path];
    beginFileDrag(event, item.path);
    event.dataTransfer.setData(FILE_DRAG_PATHS_MIME, JSON.stringify(paths));
  };

  // The context menu is ONE menu on the list (`InboxItemMenu`), which finds
  // the row under the pointer by `data-path` — not a menu per row.
  return (
      <div
        ref={(el) => registerRef(item.path, el)}
        role="option"
        aria-selected={selected}
        aria-posinset={posInSet}
        aria-setsize={setSize}
        aria-current={cursor ? "true" : undefined}
        tabIndex={cursor ? 0 : -1}
        draggable
        data-testid="inbox-row"
        data-path={item.path}
        data-unread={unread ? "true" : undefined}
        onClick={onClick}
        onKeyDown={onKeyDown}
        onDragStart={onDragStart}
        onFocus={() => useInboxStore.getState().setCursor(item.path)}
        className={cn(
          "group/inbox-row relative grid items-center gap-x-3 rounded-lg px-3",
          condensed ? "grid-cols-[14px_40px_minmax(0,1fr)_auto] py-1.5" : "grid-cols-[14px_56px_minmax(0,1fr)_auto] py-2",
          "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)]",
          selected ? "bg-muted" : "hover:bg-muted/50",
          cursor && !selected && "ring-1 ring-border",
        )}
      >
        <span className="flex justify-center">
          {unread && <span className="h-[7px] w-[7px] rounded-full bg-[var(--color-accent-primary)]" aria-label={t("inbox.unreadOne")} />}
        </span>
        <span
          className={cn(
            "overflow-hidden rounded-md bg-muted flex items-center justify-center",
            condensed ? "h-10 w-10" : "h-14 w-14",
          )}
        >
          {thumb?.kind === "picture" ? (
            <img src={thumb.url} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover" draggable={false} />
          ) : (
            <FileIcon fileName={item.name} className="h-5 w-5 text-muted-foreground" />
          )}
        </span>
        <span className="min-w-0 flex flex-col gap-0.5">
          <span
            className={cn(
              "truncate font-serif text-[15px] font-semibold leading-tight",
              finished && "text-muted-foreground",
            )}
          >
            {title}
          </span>
          <span className="flex items-center gap-2 text-[12px] text-muted-foreground tabular-nums">
            {sub.length > 0 && <span className="truncate">{sub.join(" · ")}</span>}
            {type && (
              <span className="rounded bg-muted px-1.5 font-mono text-[10.5px] text-muted-foreground">{type}</span>
            )}
            {!unread && !finished && fraction > 0 && (
              <span className="relative block h-[3px] w-16 shrink-0 rounded-full bg-border" aria-hidden="true">
                <span className="absolute inset-y-0 left-0 rounded-full bg-foreground/70" style={{ width: `${Math.round(fraction * 100)}%` }} />
              </span>
            )}
          </span>
          {!condensed && summary && (
            <span className="line-clamp-2 text-[12.5px] leading-snug text-muted-foreground" data-testid="inbox-row-summary">
              {summary}
            </span>
          )}
          {!condensed && topics.length > 0 && (
            <span
              className="mt-0.5 flex flex-wrap items-center gap-1"
              aria-label={t("knowledge.rowTopics", { topics: topics.join(", ") })}
              data-testid="inbox-row-topics"
            >
              {topics.map((topic) => (
                <button
                  key={topic}
                  type="button"
                  tabIndex={-1}
                  className="h-5 max-w-[14rem] truncate rounded-full border border-border px-2 text-[11px] text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
                  onClick={(e) => {
                    e.stopPropagation();
                    useKnowledgeStore.getState().openKnowledge(topic);
                  }}
                >
                  {topic}
                </button>
              ))}
            </span>
          )}
        </span>
        <span
          className={cn(
            "flex items-center gap-1 opacity-0 transition-opacity duration-150 motion-reduce:transition-none",
            "group-hover/inbox-row:opacity-100 focus-within:opacity-100",
            (selected || cursor) && "opacity-100",
          )}
        >
          {destinationName && (
            <button
              type="button"
              className="h-6 rounded-md border border-border bg-background px-2 text-[11.5px] text-muted-foreground hover:text-foreground"
              onClick={(e) => {
                e.stopPropagation();
                onFileToLast([item.path]);
              }}
            >
              {t("inbox.fileTo", { project: destinationName })}
            </button>
          )}
          <button
            type="button"
            className={cn(
              "inline-grid h-6 w-6 place-items-center rounded-md border border-border bg-background text-muted-foreground hover:text-foreground",
              pinned && "text-[var(--color-accent-primary)]",
            )}
            aria-label={pinned ? t("inbox.unpin") : t("inbox.pin")}
            title={pinned ? t("inbox.unpin") : t("inbox.pin")}
            onClick={(e) => {
              e.stopPropagation();
              onTogglePin([item.path]);
            }}
          >
            <Pin className="h-3.5 w-3.5" strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="inline-grid h-6 w-6 place-items-center rounded-md border border-border bg-background text-muted-foreground hover:text-destructive"
            aria-label={t("inbox.delete")}
            title={t("inbox.delete")}
            onClick={(e) => {
              e.stopPropagation();
              onTrash([item.path]);
            }}
          >
            <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
          </button>
        </span>
      </div>
  );
}

export const InboxRow = memo(InboxRowImpl);
