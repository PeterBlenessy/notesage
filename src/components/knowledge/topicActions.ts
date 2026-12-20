import { toast } from "sonner";
import { getFormatLocale, getLocale, t, type MessageKey } from "@/lib/i18n";
import { log } from "@/lib/logger";
import { MAX_CHECK_CLAIMS } from "@/lib/knowledge/contradictions";
import { exportFileName, topicToHtml, type ExportLabels } from "@/lib/knowledge/topic-export";
import type { TopicPage } from "@/lib/knowledge/types";
import { libraryRootOfInbox } from "@/lib/notes-root";
import { tauriApi } from "@/lib/tauri";
import { useInboxStore } from "@/stores/inbox-store";
import { useKnowledgeStore } from "@/stores/knowledge-store";

/**
 * What a person can do with a topic that is not a click on the page itself:
 * ask where its documents disagree, and take it out of the app as a file.
 * Plain functions, so a menu item and a button can share them.
 */

function failure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Ask a model where the open topic's documents disagree, and say how it went. */
export async function runTopicCheck(): Promise<void> {
  const store = useKnowledgeStore.getState();
  const claims = store.page?.claims.length ?? 0;
  const outcome = await store.checkTopic();
  switch (outcome.status) {
    case "done":
      if (outcome.found === 0) toast.success(t("knowledge.check.none"));
      else toast.success(t("knowledge.check.found", { count: outcome.found }));
      if (claims > MAX_CHECK_CLAIMS) toast.info(t("knowledge.check.partial", { count: MAX_CHECK_CLAIMS }));
      return;
    case "busy":
      return;
    case "too-few":
      toast.info(t("knowledge.check.tooFew"));
      return;
    case "no-connection":
      toast.error(t("knowledge.check.noConnection"));
      return;
    case "unsupported-connection":
      toast.error(t("knowledge.status.unsupported"));
      return;
    case "locked":
      toast.error(t("knowledge.check.locked", { count: outcome.documents }));
      return;
    case "unreadable":
      toast.error(t("knowledge.check.unreadable"));
      return;
    case "changed":
      toast.info(t("knowledge.check.changed"));
      return;
    case "failed":
      toast.error(t("knowledge.check.failed", { error: outcome.error }));
      return;
  }
}

/** The export's words, in the language the app is shown in. */
export function exportLabels(page: TopicPage): ExportLabels {
  return {
    lang: getFormatLocale() ?? getLocale(),
    kind: t(`knowledge.kind.${page.kind}` as MessageKey),
    sourceCount: t("knowledge.sourceCount", { count: page.sources.length }),
    claimCount: t("knowledge.claimCount", { count: page.claims.length }),
    exported: t("knowledge.export.exported"),
    related: t("knowledge.related"),
    alsoKnownAs: t("knowledge.merged.label"),
    inLibrary: t("knowledge.export.inLibrary"),
    original: t("knowledge.export.original"),
    read: (date) => t("knowledge.export.read", { date }),
    noClaims: t("knowledge.export.noClaims"),
    disagreements: t("knowledge.check.title"),
    disagreementsNote: t("knowledge.check.note"),
    checked: (date, model) => t("knowledge.check.checked", { date, model }),
    checkOutdated: t("knowledge.check.outdated"),
    footer: t("knowledge.export.footer"),
    openPassage: t("knowledge.export.openPassage"),
  };
}

/** Save the topic as one HTML file, where the user says. */
export async function exportTopic(page: TopicPage): Promise<void> {
  try {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const path = await save({
      defaultPath: exportFileName(page.name),
      filters: [{ name: t("knowledge.export.fileType"), extensions: ["html"] }],
    });
    if (!path) return;
    const inbox = useInboxStore.getState().dir;
    const html = topicToHtml(page, {
      labels: exportLabels(page),
      now: new Date(),
      libraryRoot: inbox ? libraryRootOfInbox(inbox) : null,
    });
    await tauriApi.writeFile(path, html);
    toast.success(t("knowledge.export.done", { name: path.slice(path.lastIndexOf("/") + 1) }), {
      action: {
        label: t("knowledge.export.reveal"),
        onClick: () => {
          tauriApi.revealInFinder(path).catch((error: unknown) => {
            log.warn("knowledge", "Could not reveal the exported topic", error);
          });
        },
      },
    });
  } catch (error) {
    log.warn("knowledge", "Could not export the topic", error);
    toast.error(t("knowledge.export.failed", { error: failure(error) }));
  }
}
