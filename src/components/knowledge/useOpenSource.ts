import { useCallback } from "react";
import { toast } from "sonner";
import { useFileOperations } from "@/hooks/useFileOperations";
import { t } from "@/lib/i18n";
import { quoteHint } from "@/lib/knowledge/locate-quote";
import { log } from "@/lib/logger";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import type { SourceRef } from "@/lib/knowledge/types";

/** Opens a source, at a quote when there is one. `page` is the page the
 *  quote is on, for a source that has pages. */
export type OpenSource = (source: SourceRef, quote?: string, page?: number | null) => void;

/**
 * Open a source where a quote is. The quote rides along as the text to scroll
 * to, which both the editor and the HTML viewer honour.
 *
 * Through `openFile` directly rather than the `notesage:open-file` event,
 * because that event's listener drops a failure on the floor — and a source
 * that cannot be read (evicted by iCloud, removed a moment ago) is the one
 * failure this screen has to be honest about.
 */
export function useOpenSource(): OpenSource {
  const { openFile } = useFileOperations();
  return useCallback(
    (source, quote, page) => {
      const path = source.path;
      if (!path) return;
      const fileName = path.slice(path.lastIndexOf("/") + 1);
      // The page rides along with the quote: a scan has no text to find the
      // quote in, and opens at the page instead.
      const hint = quote === undefined ? undefined : quoteHint(quote, page);
      openFile(path, fileName, undefined, hint).catch((error: unknown) => {
        log.warn("knowledge", "Could not open a source", { path, error });
        toast.error(t("knowledge.openFailed", { title: source.title }));
        // Where it is now, or that it is gone, is worth asking again.
        useKnowledgeStore.getState().refresh().catch(() => {});
      });
    },
    [openFile],
  );
}
