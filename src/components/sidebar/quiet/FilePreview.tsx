import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  isAnyContextMenuOpen,
  subscribeToOpenContextMenus,
} from "@/lib/sidebar-context-menu-state";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { CornerDownRight, CornerUpLeft } from "lucide-react";
import { toast } from "sonner";
import { useReducedMotion } from "@/hooks/useReducedMotion";
import { useDocumentRelations } from "@/hooks/useDocumentRelations";
import { useEditorStore } from "@/stores/editor-store";
import { useSettingsStore } from "@/stores/settings-store";
import { tauriApi } from "@/lib/tauri";
import { tryOpenFile } from "@/lib/link-utils";
import { cn } from "@/lib/utils";
import DOMPurify from "dompurify";

import { MarkdownContent } from "@/components/MarkdownContent";
import { t } from "@/lib/i18n";

/**
 * FilePreview — hover popover that shows the first N lines of a file.
 *
 * Wraps any trigger element (typically a file row) and, after a hover delay
 * (default 500 ms), opens a Radix Popover with the file's first ~10 lines of
 * text. YAML frontmatter is stripped before line-counting so markdown previews
 * are actually useful. Non-text extensions render a muted "No preview
 * available" message instead of fetching.
 *
 * Markdown files additionally get a compact relations footer ("Linked from" /
 * "Links to" as clickable name lists, capped per direction) from the link
 * graph — the sidebar-glance counterpart to the document-scoped
 * RelationsPanel. See `PreviewRelations` below.
 *
 * Caching: previews are memoized per-path for the component's lifetime via a
 * ref-held `Map`. In-flight fetches set a stale flag so that a second hover
 * before the first request resolves still benefits from the cached result.
 *
 * Accessibility: `role="tooltip"` on the popover content — hover previews are
 * semantically tooltips. Keyboard users don't see this at all; they use the
 * tree overlay or right-arrow expansion pattern. `aria-label` includes the
 * basename for screen readers that do surface hovered content.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** File extensions whose contents we'll attempt to read and display. */
const PREVIEWABLE_EXTENSIONS = new Set([
  "md",
  "markdown",
  "txt",
  "log",
  "yaml",
  "yml",
  "json",
  "toml",
  "js",
  "ts",
  "tsx",
  "jsx",
  "py",
  "rs",
  "go",
  "html",
  "css",
]);

/** Default hover delay in milliseconds. Bumped from 500 → 800 on 2026-05-05
 *  user feedback that the popover felt too eager on documents during the
 *  large-file load testing — the popover was firing readFile calls during
 *  drive-by hovers while the user was trying to click. */
const DEFAULT_DELAY_MS = 800;

/** Default number of lines to show in the preview body. */
const DEFAULT_LINE_COUNT = 10;

/** Grace period (ms) before closing after mouse leaves; prevents flicker. */
const CLOSE_GRACE_MS = 150;

/**
 * Hard ceiling on visible duration. Even if no mouseLeave event fires
 * (main-thread freeze during large-file hydration, portal event-tree
 * weirdness, browser hover-tracking bug, etc.), the popover auto-dismisses
 * after this. User feedback 2026-05-06: hover popover got stuck visible
 * after the cursor moved away. The grace-timer alone wasn't enough; this
 * is the belt-and-braces.
 */
const MAX_OPEN_MS = 5000;

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface FilePreviewProps {
  /** Absolute path to the file whose preview should be shown on hover. */
  filePath: string;
  /** The trigger element (row). */
  children: ReactNode;
  /** Optional hover delay override; defaults to 500ms. */
  delayMs?: number;
  /** Optional preview line count override; defaults to 10. */
  lineCount?: number;
  /** Optional placement override; defaults to "right". */
  side?: "top" | "right" | "bottom" | "left";
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Return the final path segment (filename). */
function basename(path: string): string {
  return path.split("/").pop() ?? path;
}

/** Extract lowercase extension without the leading dot, or null when none. */
function getExtension(path: string): string | null {
  const name = basename(path);
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return null;
  return name.slice(idx + 1).toLowerCase();
}

/** Whether the file extension is in the text-like allowlist. */
export function isPreviewable(path: string): boolean {
  const ext = getExtension(path);
  if (!ext) return false;
  return PREVIEWABLE_EXTENSIONS.has(ext);
}

/**
 * Short file-type label for the preview header. Live-test feedback
 * 2026-04-24: the previous "Markdown" label felt techy; the filename
 * already ends in `.md` so the label just needs to be a compact badge
 * ("md", "txt", etc.) that lets the user scan at a glance.
 */
function formatTypeLabel(path: string): string {
  const ext = getExtension(path);
  if (!ext) return "file";
  return ext;
}

/**
 * Whether the file should be rendered (vs. raw monospace) in the preview body.
 *
 * Markdown and HTML both get the rendered view — a saved article previewed as
 * raw `<!DOCTYPE html><html>…` told you nothing about the article, which is
 * the one thing the preview is for. Other text formats (json, yaml, code) stay
 * in the monospace `<pre>`: their structure IS the whitespace.
 */
function shouldRenderRich(path: string): boolean {
  const ext = getExtension(path);
  return ext === "md" || ext === "markdown" || ext === "html" || ext === "htm";
}

/**
 * How much of an article the hover card shows, measured in rendered text.
 *
 * The markdown branch is bounded by `lineCount`, which is meaningless here: a
 * saved capture is effectively ONE line — tags and a base64 hero and all —
 * so line-slicing keeps the entire document. This is the HTML equivalent of
 * the same limit, counted in characters a reader would actually see.
 */
const HTML_PREVIEW_CHAR_BUDGET = 700;

/**
 * Sanitise a saved article and cut it down to a glance.
 *
 * Sanitising is the same treatment `lib/external-diff.ts` already gives
 * untrusted HTML. `FORBID_TAGS` goes past DOMPurify's defaults on purpose:
 * everything executable is gone by default, so this is about containment —
 * `style` and `link` would let a document restyle the card it is previewed
 * in, and every preview has to look like every other preview.
 *
 * Then the budget. Block elements are taken whole until the text they carry
 * passes the budget, so the cut always lands between elements and never
 * inside a tag or mid-word.
 */
export function sanitizePreviewHtml(html: string): string {
  const clean = DOMPurify.sanitize(html, {
    FORBID_TAGS: ["style", "link", "iframe", "object", "embed", "form", "script"],
    FORBID_ATTR: ["style", "class", "srcset", "id"],
  });
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(clean, "text/html");
  } catch {
    return clean;
  }
  const out: string[] = [];
  let budget = HTML_PREVIEW_CHAR_BUDGET;
  for (const child of Array.from(doc.body.children)) {
    out.push(child.outerHTML);
    // An image carries no text but is most of what makes an article
    // recognisable, so it costs nothing against the budget — one is plenty.
    budget -= (child.textContent ?? "").trim().length;
    if (budget <= 0) break;
  }
  // No block children (a bare text node, or a fragment) — fall back to the
  // sanitised string rather than rendering nothing.
  return out.length > 0 ? out.join("") : clean;
}

/** Markdown proper — the link graph and its relations footer are its alone. */
function isMarkdownDocument(path: string): boolean {
  const ext = getExtension(path);
  return ext === "md" || ext === "markdown";
}

/** Is this file HTML rather than markdown? Decides which renderer runs. */
function isHtmlDocument(path: string): boolean {
  const ext = getExtension(path);
  return ext === "html" || ext === "htm";
}

/**
 * Strip leading YAML frontmatter (a `---`-delimited block at the very top of
 * the file). Returns the raw frontmatter block (without fences) AND the
 * remaining body. When no frontmatter is present or it is unterminated, the
 * original content is returned as the body and the frontmatter is empty.
 */
export function splitFrontmatter(content: string): { frontmatter: string; body: string } {
  if (!content.startsWith("---\n") && !content.startsWith("---\r\n")) {
    return { frontmatter: "", body: content };
  }
  const lines = content.split(/\r?\n/);
  if (lines[0] !== "---") return { frontmatter: "", body: content };
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === "---") {
      return {
        frontmatter: lines.slice(1, i).join("\n"),
        body: lines.slice(i + 1).join("\n"),
      };
    }
  }
  return { frontmatter: "", body: content };
}

/** Backward-compatible wrapper used by tests / call-sites that only want body. */
export function stripFrontmatter(content: string): string {
  return splitFrontmatter(content).body;
}

/**
 * Pull a `title:` value out of a YAML frontmatter block. Handles bare values,
 * single-quoted, and double-quoted strings. Returns `null` when no title
 * field is present. We're intentionally permissive — the preview is a
 * tooltip, not a parser, so an unrecognised title gracefully degrades to
 * "no subline".
 */
export function extractFrontmatterTitle(frontmatter: string): string | null {
  if (!frontmatter) return null;
  for (const line of frontmatter.split(/\r?\n/)) {
    const match = /^\s*title\s*:\s*(.+?)\s*$/i.exec(line);
    if (!match) continue;
    let value = match[1];
    // Strip a single layer of surrounding quotes.
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    return value || null;
  }
  return null;
}

/**
 * Live-test 2026-04-25 — the preview popover used to render a leading
 * `# Heading` (the document's own title) as a big bold heading at the
 * top of the body. That made every preview start with an oversized
 * title that duplicated the filename in the popover header. We now
 * lift that heading out — either from frontmatter `title:` or from
 * the first body line if it's an H1 — and return it separately so
 * the caller can render it as a small grey subline next to the
 * filename instead of inside the markdown body.
 */
export function extractPreviewParts(
  content: string,
  lineCount: number,
): { title: string | null; body: string } {
  const { frontmatter, body: rawBody } = splitFrontmatter(content);
  const fmTitle = extractFrontmatterTitle(frontmatter);

  let body = rawBody;
  let title: string | null = fmTitle;

  // If frontmatter didn't provide a title, look for a leading `# H1`.
  // Only the FIRST non-empty line is considered — any heading deeper
  // in the file is real content and should stay in the body.
  if (!title) {
    const lines = rawBody.split(/\r?\n/);
    let firstNonEmpty = 0;
    while (firstNonEmpty < lines.length && lines[firstNonEmpty].trim() === "") {
      firstNonEmpty += 1;
    }
    if (firstNonEmpty < lines.length) {
      const headingMatch = /^#\s+(.+?)\s*$/.exec(lines[firstNonEmpty]);
      if (headingMatch) {
        title = headingMatch[1];
        // Drop the heading line + any blank line that immediately follows
        // so the body picks up at the first paragraph.
        let drop = firstNonEmpty + 1;
        while (drop < lines.length && lines[drop].trim() === "") drop += 1;
        body = lines.slice(drop).join("\n");
      }
    }
  }

  const trimmedBody = body.split(/\r?\n/).slice(0, lineCount).join("\n");
  return { title, body: trimmedBody };
}

/** Extract the first N lines of `content`, stripping any leading frontmatter. */
export function extractPreviewLines(content: string, lineCount: number): string {
  return splitFrontmatter(content).body.split(/\r?\n/).slice(0, lineCount).join("\n");
}

// ---------------------------------------------------------------------------
// PreviewRelations — compact link-graph footer inside the hover popover
// ---------------------------------------------------------------------------

/**
 * Max related-document names listed per direction. The hover preview is a
 * glance, not the panel — the full list (with occurrence context) lives in the
 * RelationsPanel once the document is open.
 */
const RELATIONS_MAX_PER_SECTION = 3;

interface RelationEntry {
  path: string;
  label: string;
  /** Dangling internal target (ADR 0007) — shown muted, not clickable. */
  unresolved: boolean;
}

/** Display label for a relation: prefer frontmatter title, else basename. */
function relationEntryLabel(title: string | null, path: string): string {
  return title && title.trim().length > 0 ? title : basename(path);
}

function RelationNameList({
  icon,
  label,
  entries,
  onNavigate,
}: {
  icon: ReactNode;
  label: string;
  entries: RelationEntry[];
  onNavigate: (path: string) => void;
}) {
  const shown = entries.slice(0, RELATIONS_MAX_PER_SECTION);
  const more = entries.length - shown.length;
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-center gap-1 text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
        {icon}
        <span>{label}</span>
        <span className="text-muted-foreground tabular-nums">
          {entries.length}
        </span>
      </div>
      {shown.map((entry) =>
        entry.unresolved ? (
          <span
            key={entry.path}
            className="truncate text-xs italic text-muted-foreground"
          >
            {entry.label}
          </span>
        ) : (
          <button
            key={entry.path}
            type="button"
            onClick={() => onNavigate(entry.path)}
            className="truncate text-left text-xs text-foreground hover:text-[var(--color-accent-primary)] transition-colors focus-visible:outline-none focus-visible:underline"
          >
            {entry.label}
          </button>
        ),
      )}
      {more > 0 ? (
        <span className="text-[11px] text-muted-foreground">
          +{more} more
        </span>
      ) : null}
    </div>
  );
}

/**
 * Relations footer for the hover preview: "Linked from" / "Links to" as
 * compact name lists (no occurrence context — that's the RelationsPanel's
 * job). Mounted ONLY inside the open PopoverContent so the `links.db` query
 * fires per hover-open, never per sidebar row render. Self-hides when the
 * document has no relations, while loading, and on error — a hover glance
 * must never grow states of its own.
 *
 * External-URL outlinks are omitted: they aren't navigable from a sidebar
 * glance and the names are usually raw URLs (noise at tooltip scale).
 */
function PreviewRelations({
  filePath,
  onNavigated,
}: {
  filePath: string;
  /** Called after a relation click successfully opened a document. */
  onNavigated: () => void;
}) {
  const { backlinks, outlinks, loading, error } = useDocumentRelations(filePath);
  const openTab = useEditorStore((s) => s.openTab);

  const navigate = useCallback(
    (targetPath: string) => {
      void (async () => {
        if (await tryOpenFile(targetPath, openTab)) {
          onNavigated();
          return;
        }
        // Unlike the hover fetch (silent by design), a click is an explicit
        // action and deserves feedback.
        toast.error(`Could not open: ${basename(targetPath)}`);
      })();
    },
    [openTab, onNavigated],
  );

  const linkedFrom: RelationEntry[] = backlinks.map((group) => ({
    path: group.source_path,
    label: relationEntryLabel(group.source_title, group.source_path),
    unresolved: false,
  }));
  const linksTo: RelationEntry[] = outlinks
    .filter((row) => row.is_internal)
    .map((row) => ({
      path: row.target_path,
      label: relationEntryLabel(row.target_title, row.target_path),
      unresolved: !row.resolved,
    }));

  if (loading || error || (linkedFrom.length === 0 && linksTo.length === 0)) {
    return null;
  }

  return (
    <div
      data-testid="preview-relations"
      className="flex flex-col gap-1.5 border-t border-border/60 px-3 py-2"
    >
      {linkedFrom.length > 0 ? (
        <RelationNameList
          icon={
            <CornerUpLeft className="h-2.5 w-2.5" strokeWidth={1.5} aria-hidden="true" />
          }
          label={t("sidebar.linkedFrom")}
          entries={linkedFrom}
          onNavigate={navigate}
        />
      ) : null}
      {linksTo.length > 0 ? (
        <RelationNameList
          icon={
            <CornerDownRight className="h-2.5 w-2.5" strokeWidth={1.5} aria-hidden="true" />
          }
          label={t("sidebar.linksTo")}
          entries={linksTo}
          onNavigate={navigate}
        />
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

type LoadState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; body: string; title: string | null }
  | { status: "error" }
  | { status: "unsupported" };

export function FilePreview({
  filePath,
  children,
  delayMs = DEFAULT_DELAY_MS,
  lineCount = DEFAULT_LINE_COUNT,
  side = "right",
}: FilePreviewProps) {
  // User preference — when disabled, the popover is bypassed entirely;
  // we just render the wrapped row and skip mouse-tracking + fetch.
  // The folder-hover popover (FolderPeek) is a separate component and
  // is unaffected by this setting.
  const enabled = useSettingsStore((s) => s.sidebarFilePreviewEnabled);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<LoadState>({ status: "idle" });

  const reducedMotion = useReducedMotion();

  // Timer handles for open-delay, close-grace, and the hard max-visible
  // ceiling that auto-dismisses if no mouseLeave fires (see MAX_OPEN_MS).
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const maxOpenTimerRef = useRef<number | null>(null);

  // Per-mount cache: previously fetched previews keyed by absolute path.
  const cacheRef = useRef<Map<string, { body: string; title: string | null }>>(
    new Map(),
  );

  // DOM refs for the trigger wrapper + popover content — the max-open failsafe
  // consults live `:hover` state on these before force-closing (see below).
  const triggerWrapRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  // Tracks whether the last scheduled open is still valid — set to false when
  // the pointer leaves before the fetch resolves so we don't open a stale
  // popover. Keyed per path so a second hover on the same row still wins.
  const activePathRef = useRef<string | null>(null);

  // Track unmount so async fetches don't touch state after teardown.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (openTimerRef.current !== null) {
        window.clearTimeout(openTimerRef.current);
      }
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
      if (maxOpenTimerRef.current !== null) {
        window.clearTimeout(maxOpenTimerRef.current);
      }
    };
  }, []);

  // Hard ceiling — when the popover opens, schedule a force-close after
  // MAX_OPEN_MS. The user may have moved the cursor away during a
  // main-thread freeze that swallowed the mouseLeave event; this fail-safe
  // dismisses the popover regardless. Cleared on close.
  //
  // Relations amendment (2026-07-21): the popover now carries clickable
  // relation entries, so a user genuinely reading it must not be cut off at
  // 5s. At fire time we consult the LIVE `:hover` state of the trigger + the
  // popover content (`matches(":hover")` reflects the real pointer position,
  // so it stays correct even when the mouseLeave event — and thus
  // `cursorInsideRef` — was swallowed by a freeze) and re-arm instead of
  // closing while the cursor is verifiably inside. The failsafe still fires
  // for its original target: a popover left visible after the cursor moved
  // away.
  useEffect(() => {
    if (!open) return;
    const isStillHovered = (): boolean => {
      try {
        return Boolean(
          contentRef.current?.matches(":hover") ||
            triggerWrapRef.current?.matches(":hover"),
        );
      } catch {
        return false;
      }
    };
    const tick = () => {
      if (isStillHovered()) {
        maxOpenTimerRef.current = window.setTimeout(tick, MAX_OPEN_MS);
        return;
      }
      maxOpenTimerRef.current = null;
      activePathRef.current = null;
      setOpen(false);
      setState({ status: "idle" });
    };
    if (maxOpenTimerRef.current !== null) {
      window.clearTimeout(maxOpenTimerRef.current);
    }
    maxOpenTimerRef.current = window.setTimeout(tick, MAX_OPEN_MS);
    return () => {
      if (maxOpenTimerRef.current !== null) {
        window.clearTimeout(maxOpenTimerRef.current);
        maxOpenTimerRef.current = null;
      }
    };
  }, [open]);

  // Immediate close shared by interact-outside, Escape, and relation-click
  // navigation: cancel the grace timer and reset to idle in one step.
  const closeNow = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    activePathRef.current = null;
    setOpen(false);
    setState({ status: "idle" });
  }, []);

  const loadPreview = useCallback(
    async (path: string) => {
      if (!isPreviewable(path)) {
        if (mountedRef.current && activePathRef.current === path) {
          setState({ status: "unsupported" });
        }
        return;
      }

      const cached = cacheRef.current.get(path);
      if (cached !== undefined) {
        if (mountedRef.current && activePathRef.current === path) {
          setState({ status: "ready", body: cached.body, title: cached.title });
        }
        return;
      }

      setState({ status: "loading" });

      try {
        const content = await tauriApi.readFile(path);
        // Live-test 2026-04-25 — `extractPreviewParts` lifts the
        // document's title (frontmatter `title:` or leading H1) out of
        // the rendered body so it can render as a small grey subline
        // beneath the popover header instead of as a big heading
        // duplicated against the filename.
        const { title, body } = extractPreviewParts(content, lineCount);
        cacheRef.current.set(path, { body, title });
        if (mountedRef.current && activePathRef.current === path) {
          setState({ status: "ready", body, title });
        }
      } catch (error) {
        // Log for debugging but do NOT show a toast — hover previews are
        // too noisy for user-facing error notifications.
        // eslint-disable-next-line no-console
        console.debug("[FilePreview] read_file failed:", path, error);
        if (mountedRef.current && activePathRef.current === path) {
          setState({ status: "error" });
        }
      }
    },
    [lineCount],
  );

  // Track whether the cursor is currently inside the trigger row OR the
  // open popover content. Read by the open-context-menu subscriber so it
  // can re-evaluate close logic the moment a context menu dismisses —
  // without forcing the user to wiggle the mouse to retrigger mouseleave.
  const cursorInsideRef = useRef(false);

  const handleMouseEnter = useCallback(() => {
    cursorInsideRef.current = true;
    // Cancel any pending close.
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }

    if (open) return;

    // Live-test 2026-04-25 — don't open the preview while a sidebar
    // context menu is up. React's portal-traversing synthetic events
    // bubble `mouseenter` from the menu portal back through this
    // trigger's React ancestors, which would otherwise schedule a
    // spontaneous open that pops over the menu.
    if (isAnyContextMenuOpen()) return;

    // Schedule open after the hover delay.
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
    }
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      // Re-check at fire time — a menu may have opened during the delay.
      if (isAnyContextMenuOpen()) return;
      activePathRef.current = filePath;
      setOpen(true);
      void loadPreview(filePath);
    }, delayMs);
  }, [delayMs, filePath, loadPreview, open]);

  const handleMouseLeave = useCallback(() => {
    cursorInsideRef.current = false;
    // Cancel a pending open — the user didn't hover long enough.
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }

    if (!open) return;

    // Live-test 2026-04-25 — while a context menu is open inside (or
    // adjacent to) the preview, don't schedule the close. Otherwise
    // closing the preview would unmount the Radix Root that lives
    // inside the preview's portal, which would dismiss the menu too.
    if (isAnyContextMenuOpen()) return;

    // Grace period before closing to smooth out tiny gaps between the row
    // and the popover content.
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
    }
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      activePathRef.current = null;
      setOpen(false);
      setState({ status: "idle" });
    }, CLOSE_GRACE_MS);
  }, [open]);

  // When all context menus close, re-evaluate: if the cursor has since
  // moved out of the trigger / popover, schedule the deferred close.
  // The cursorInsideRef tracks live hover state so this check matches
  // what mouseleave would have done if the menu hadn't blocked it.
  useEffect(() => {
    return subscribeToOpenContextMenus(() => {
      if (isAnyContextMenuOpen()) return;
      // Menu just closed.
      if (!open) return;
      if (cursorInsideRef.current) return;
      // Cursor is outside — replicate the mouseLeave close path.
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null;
        activePathRef.current = null;
        setOpen(false);
        setState({ status: "idle" });
      }, CLOSE_GRACE_MS);
    });
  }, [open]);

  // Live-test 2026-04-25 (#128 — final). See FolderPeek.tsx for the
  // full design history. Short version: every attempt to React-state-
  // close this preview during a right-click event raced with Radix's
  // ContextMenu mount and either dismissed the menu or visibly
  // overlapped it. Final design: don't close the preview from
  // contextmenu at all — just cancel pending hover-open timers so a
  // delayed open doesn't fire while the menu is up. The preview
  // closes naturally via the existing mouseleave grace timer when
  // the user moves the cursor toward the menu items. Z-stacking is
  // handled by `[data-slot="context-menu-content"] { z-index: 60; }`
  // in globals.css so the menu always sits on top during the brief
  // overlap.
  const handleContextMenu = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  // Disabled by user preference — render children straight through, no
  // popover wrapper, no mouse listeners, no fetch.
  if (!enabled) return <>{children}</>;

  const name = basename(filePath);
  const typeLabel = formatTypeLabel(filePath);

  return (
    <Popover open={open}>
      <PopoverTrigger asChild>
        <div
          ref={triggerWrapRef}
          onMouseEnter={handleMouseEnter}
          onMouseLeave={handleMouseLeave}
          onContextMenu={handleContextMenu}
          // Reset the anchor — div isn't focusable; we don't interfere with
          // the child row's own focus semantics.
        >
          {children}
        </div>
      </PopoverTrigger>
      <PopoverContent
        ref={contentRef}
        role="tooltip"
        aria-label={`File preview — ${name}`}
        side={side}
        align="start"
        // Live-test 2026-04-25 — `sideOffset={8}` so the popover's left
        // edge sits at the MIDDLE of the sidebar's 16 px right gutter
        // (`px-4` on the nav). With the new strong right border, the
        // sidebar's border line passes THROUGH the popover at
        // `popover-left + 8 px`, making the preview feel like it
        // hangs off the sidebar's edge — same affordance the
        // mockup-l interactions show.
        sideOffset={8}
        // Let a pointer that enters the preview count as "still hovering" so
        // users can inspect the content without it immediately closing.
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        // Radix by default moves focus into the popover on open — for a
        // hover tooltip this would steal focus from the list row. Prevent it.
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        // Belt-and-braces close paths (live-test 2026-05-06): pointerDown or
        // Escape anywhere outside the popover dismisses it, even if the
        // grace-timer mouseLeave path got swallowed (e.g. by a main-thread
        // freeze during large-file hydration). Radix fires onInteractOutside
        // BEFORE the click reaches the underlying element so this doesn't
        // interfere with row-click-to-open.
        onInteractOutside={closeNow}
        onEscapeKeyDown={closeNow}
        // Honor prefers-reduced-motion. Expose a data attribute so the
        // render-time JS hook can be observed in tests / inspector; the
        // actual animation suppression is handled by Tailwind's
        // `motion-reduce:` variants which map to the OS-level media query
        // (more robust than chasing inline-style shadowing through Radix).
        data-reduced-motion={reducedMotion ? "true" : undefined}
        className={cn(
          // 300px + 14px inner padding matches the mockup-L peek
          // dimensions exactly. Slightly tighter than our prior 360px
          // so the preview feels more like a tooltip than a panel.
          "w-[300px] p-0 overflow-hidden",
          // Live-test 2026-04-25 #153 — match FolderPeek's surface
          // treatment so the two popovers feel like siblings:
          // 10 px radius (mockup-d's `border-radius: 10px`) and a
          // stronger `shadow-lg` than the shadcn default `shadow-md`
          // so the preview reads as a floating card against the
          // sidebar's `bg-muted/30` surface.
          "rounded-[10px] shadow-lg",
          "motion-reduce:!animate-none motion-reduce:!duration-0",
        )}
      >
        {/* Header — filename + (optional) document title subline + type
            badge. Mockup-L (mockup-l-sidebar-interactions.html) puts
            the filename in bold with a subtle meta line underneath;
            we follow the same structure. Live-test 2026-04-25: the
            document's own title (from frontmatter or a leading H1) is
            rendered HERE as a small grey subline rather than as a
            heading inside the body — so the popover never starts with
            an oversized title that duplicates the filename. */}
        <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-border/60">
          <div className="min-w-0 flex-1 flex flex-col leading-tight">
            <TooltipProvider delayDuration={300}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="text-sm font-medium truncate">{name}</span>
                </TooltipTrigger>
                <TooltipContent side="top">
                  {name}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
            {state.status === "ready" && state.title ? (
              <span
                className="text-[11px] text-muted-foreground truncate"
                title={state.title}
              >
                {state.title}
              </span>
            ) : null}
          </div>
          <span className="text-[10px] font-medium tracking-wide text-muted-foreground shrink-0 rounded-sm bg-muted/50 px-1.5 py-0.5">
            {typeLabel}
          </span>
        </div>
        <div className="px-3 py-2 max-h-72 overflow-y-auto overflow-x-hidden">
          {state.status === "loading" && (
            <div className="flex flex-col gap-1.5" aria-hidden="true">
              {[0.9, 0.75, 0.85, 0.6, 0.7].map((width, i) => (
                <div
                  key={i}
                  className="h-2 rounded-sm bg-muted animate-pulse"
                  style={{ width: `${width * 100}%` }}
                />
              ))}
            </div>
          )}
          {state.status === "unsupported" && (
            <p className="text-xs text-muted-foreground">
              No preview available
            </p>
          )}
          {state.status === "error" && (
            <p className="text-xs text-muted-foreground">
              Preview unavailable
            </p>
          )}
          {state.status === "ready" && (
            state.body ? (
              isHtmlDocument(filePath) ? (
                // Saved articles are HTML, and showing their source in a
                // hover card told the reader nothing about the article.
                // Sanitised with DOMPurify — the same treatment
                // `lib/external-diff.ts` already gives untrusted HTML — and
                // styled like the markdown branch rather than with the
                // document's own CSS: this is a 300px card, not the reader,
                // and an article's stylesheet would fight it.
                <div
                  className="font-serif text-xs leading-[1.55] text-muted-foreground [&_h1]:text-sm [&_h1]:font-semibold [&_h1]:text-foreground [&_h1]:mb-1 [&_h2]:text-xs [&_h2]:font-semibold [&_h2]:text-foreground [&_h2]:mb-1 [&_h3]:text-xs [&_h3]:font-medium [&_h3]:text-foreground [&_p]:mb-2 [&_ul]:pl-4 [&_ol]:pl-4 [&_code]:font-mono [&_code]:text-[11px] [&_pre]:font-mono [&_img]:max-w-full [&_img]:h-auto [&_img]:rounded [&_a]:text-foreground"
                  // Sanitised immediately above; DOMPurify strips script,
                  // event handlers and every other execution path, which is
                  // what makes this safe to set.
                  dangerouslySetInnerHTML={{ __html: sanitizePreviewHtml(state.body) }}
                />
              ) : shouldRenderRich(filePath) ? (
                // Rendered markdown — honors headings, bold, italic,
                // lists, links, etc. Live-test feedback 2026-04-24:
                // raw markdown in a `<pre>` felt like a dev tool;
                // moving to rendered output matches the writing-surface
                // aesthetic the rest of the Quiet Composer already has.
                //
                // `font-serif` + muted foreground matches mockup-L's
                // reading aesthetic (the mockup uses `var(--serif)` at
                // 12.5px/1.55 with muted colour). Code blocks flip
                // back to monospace via the `[&_code]` selector.
                <MarkdownContent
                  content={state.body}
                  // A document of the user's own, not model output: it shows
                  // its images here as it does in the editor.
                  remoteImages="load"
                  className="font-serif text-xs leading-[1.55] text-muted-foreground [&_h1]:text-sm [&_h1]:font-semibold [&_h1]:text-foreground [&_h1]:mb-1 [&_h2]:text-xs [&_h2]:font-semibold [&_h2]:text-foreground [&_h2]:mb-1 [&_h3]:text-xs [&_h3]:font-medium [&_h3]:text-foreground [&_p]:mb-2 [&_ul]:pl-4 [&_ol]:pl-4 [&_code]:font-mono [&_code]:text-[11px] [&_pre]:font-mono"
                />
              ) : (
                <pre className="text-xs font-mono text-muted-foreground whitespace-pre-wrap break-words m-0">
                  {state.body}
                </pre>
              )
            ) : (
              <p className="text-xs italic text-muted-foreground">{t("sidebar.emptyFile")}</p>
            )
          )}
        </div>
        {/* Relations footer — compact "Linked from" / "Links to" name lists
            from the link graph (OKF wiki-navigation). Markdown files only
            (relations only exist for those). Mounted here — inside the open
            PopoverContent — so the links.db query fires per hover-open, never
            per sidebar row. Self-hides when the doc has no relations. */}
        {isMarkdownDocument(filePath) ? (
          <PreviewRelations filePath={filePath} onNavigated={closeNow} />
        ) : null}
        {/* No bottom bar — mockup-L had a "Click to open · ⌘click for new
            tab" hint, but live-test feedback 2026-04-24 said it's
            noise. Click + ⌘-click are the expected verbs for any file
            row and don't need an inline legend. */}
      </PopoverContent>
    </Popover>
  );
}
