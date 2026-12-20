import { useEffect } from "react";
import { Button } from "@/components/ui/button";
import { getFormatLocale, t } from "@/lib/i18n";
import { formatBytes } from "@/lib/transcription/format";
import { useKnowledgeMeaningStore } from "@/stores/knowledge-meaning-store";
import type { MeaningDownloadProgress, MeaningStatus } from "@/lib/knowledge/types";

/** The one sentence that says where search by meaning stands. */
function meaningLine(status: MeaningStatus, download: MeaningDownloadProgress | null): string {
  const locale = getFormatLocale();
  if (download) {
    return t("knowledge.meaning.downloading", {
      done: formatBytes(download.downloaded, locale) ?? "0",
      total: formatBytes(download.total || status.model.sizeBytes, locale) ?? "",
    });
  }
  if (!status.installed) {
    return t("knowledge.meaning.offer", {
      name: status.model.name,
      size: formatBytes(status.model.sizeBytes, locale) ?? "",
      licence: status.model.licence,
    });
  }
  if (status.preparing || status.prepared < status.total) {
    return t("knowledge.meaning.preparing", { prepared: status.prepared, total: status.total });
  }
  if (status.total === 0) return t("knowledge.meaning.readyNone");
  return t("knowledge.meaning.ready", { count: status.total });
}

/**
 * Search by meaning: the offer to download its model, how the download and
 * the preparing of claims are going, and the way to remove it again.
 *
 * It sits with the background reading because it is the same kind of thing —
 * work done on the user's documents while they do something else — and
 * because the decision is theirs: the model is a large download that most
 * people will not want, so nothing is fetched until they ask.
 */
export function MeaningSearch() {
  const status = useKnowledgeMeaningStore((s) => s.status);
  const download = useKnowledgeMeaningStore((s) => s.download);
  const error = useKnowledgeMeaningStore((s) => s.error);
  const removing = useKnowledgeMeaningStore((s) => s.removing);
  useEffect(() => {
    void useKnowledgeMeaningStore.getState().refresh();
  }, []);

  // Not asked yet, or not on this system: nothing to offer.
  if (!status) return null;
  const downloading = download !== null || status.downloading;
  const store = useKnowledgeMeaningStore.getState();

  return (
    <div
      className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border pt-3"
      role="group"
      aria-label={t("knowledge.meaning.title")}
      data-testid="knowledge-meaning"
      data-installed={status.installed}
    >
      <span className="flex min-w-0 flex-1 basis-64 flex-col">
        <span className="text-foreground">{t("knowledge.meaning.title")}</span>
        <span>{t("knowledge.meaning.hint")}</span>
        {/* Numbers that change several times a second are not read out one
            by one: the line speaks when it comes to rest. */}
        <span
          className="tabular-nums"
          role="status"
          aria-live={downloading || status.preparing ? "off" : "polite"}
          data-testid="knowledge-meaning-line"
        >
          {meaningLine(status, downloading ? (download ?? { downloaded: 0, total: status.model.sizeBytes }) : null)}
        </span>
        {error && (
          <span role="alert" className="text-destructive" data-testid="knowledge-meaning-error">
            {t("knowledge.meaning.failed", { error })}
          </span>
        )}
      </span>
      {downloading ? (
        <Button
          variant="outline"
          size="sm"
          className="h-7 shrink-0 text-xs"
          onClick={() => void store.cancelDownload()}
          data-testid="knowledge-meaning-cancel"
        >
          {t("knowledge.cancel")}
        </Button>
      ) : status.installed ? (
        <Button
          variant="outline"
          size="sm"
          className="h-7 shrink-0 text-xs"
          disabled={removing}
          onClick={() => void store.remove()}
          aria-label={t("knowledge.meaning.removeLabel")}
          data-testid="knowledge-meaning-remove"
        >
          {t("knowledge.meaning.remove")}
        </Button>
      ) : (
        <Button
          variant="outline"
          size="sm"
          className="h-7 shrink-0 text-xs"
          onClick={() => void store.startDownload()}
          aria-label={t("knowledge.meaning.downloadLabel")}
          data-testid="knowledge-meaning-download"
        >
          {t("knowledge.meaning.download")}
        </Button>
      )}
    </div>
  );
}
