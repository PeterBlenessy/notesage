import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { t } from "@/lib/i18n";
import { log } from "@/lib/logger";
import { libraryRootOfInbox } from "@/lib/notes-root";
import { tauriApi } from "@/lib/tauri";
import { useInboxStore } from "@/stores/inbox-store";
import { excludeProblem, isInsideFolder, useKnowledgeDigestStore } from "@/stores/knowledge-digest-store";
import { useKnowledgeStore } from "@/stores/knowledge-store";

/** A folder as the list names it: its place in the library, not on the disk. */
export function folderLabel(folder: string, inbox: string | null): string {
  const root = inbox ? libraryRootOfInbox(inbox) : null;
  if (root && isInsideFolder(folder, root) && folder.length > root.length) {
    return folder.slice(root.replace(/\/+$/, "").length + 1);
  }
  return folder;
}

/** A folder that was just left out and holds documents that were read. */
interface Pending {
  folder: string;
  label: string;
  documents: number;
}

/**
 * The folders that are never read.
 *
 * The switches above say how much of the library is read; this is the other
 * half — the diary, the client folder, the drafts — named one folder at a
 * time. Leaving a folder out stops the reading at its door. What was already
 * learned from it is a separate question, asked once, at the moment the
 * folder is added: forgetting is not undone by reading the folder again
 * without a model call per document.
 *
 * A folder is listed by its path. The app carries the entry along when it
 * renames or moves the folder itself, and when it hears of a rename; a folder
 * renamed or moved behind its back leaves an entry that matches nothing, and
 * the folder is read under its new name. The list cannot know where it went,
 * so it says that the folder was not found and keeps the entry — dropping it
 * would be one more silent change.
 */
export function ExcludedFolders() {
  const folders = useKnowledgeDigestStore((s) => s.excludedFolders);
  const inbox = useInboxStore((s) => s.dir);
  const [pending, setPending] = useState<Pending | null>(null);
  // Kept while the dialog fades out, so its words do not change under it.
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  /** Listed folders that are not on the disk (any more). */
  const [missing, setMissing] = useState<readonly string[]>([]);

  // Looked at when the list changes and whenever the window comes back to the
  // front: a folder goes missing in Finder, not here.
  useEffect(() => {
    let cancelled = false;
    const check = () => {
      Promise.all(folders.map(async (folder) => ((await tauriApi.pathExists(folder)) ? null : folder)))
        .then((gone) => {
          if (!cancelled) setMissing(gone.filter((folder): folder is string => folder !== null));
        })
        .catch((error: unknown) => log.warn("knowledge", "Could not check the folders that are left out", error));
    };
    check();
    window.addEventListener("focus", check);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", check);
    };
  }, [folders]);

  const add = async () => {
    if (!inbox || busy) return;
    setBusy(true);
    try {
      const folder = await tauriApi.openFolderDialog();
      if (!folder) return;
      const store = useKnowledgeDigestStore.getState();
      // Asked before the folder is listed, so a refusal changes nothing.
      const problem = excludeProblem(folder, inbox, store.excludedFolders);
      if (problem) {
        toast.info(t(`knowledge.exclude.${problem}`));
        return;
      }
      store.excludeFolder(folder);
      const label = folderLabel(folder.replace(/\/+$/, ""), inbox);
      let documents = 0;
      try {
        documents = await tauriApi.knowledgeFolderSources(folder);
      } catch (error) {
        // The folder is left out either way; only the offer to forget is lost.
        log.warn("knowledge", "Could not count what was read in a folder", error);
      }
      if (documents > 0) {
        setPending({ folder, label, documents });
        setAsking(true);
      } else {
        toast.success(t("knowledge.exclude.added", { folder: label }));
      }
    } catch (error) {
      log.warn("knowledge", "Could not choose a folder to leave out", error);
      toast.error(t("knowledge.exclude.failed"));
    } finally {
      setBusy(false);
    }
  };

  const forget = async (entry: Pending) => {
    try {
      const forgotten = await tauriApi.knowledgeForgetFolder(entry.folder);
      toast.success(t("knowledge.exclude.forgotten", { count: forgotten }));
    } catch (error) {
      log.warn("knowledge", "Could not forget what was read in a folder", error);
      toast.error(t("knowledge.exclude.forgetFailed", { folder: entry.label }));
    }
    await useKnowledgeStore.getState().refresh();
  };

  return (
    <div className="flex flex-col gap-2" data-testid="knowledge-excluded">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="flex min-w-0 flex-1 basis-64 flex-col">
          <span className="text-foreground">{t("knowledge.exclude.title")}</span>
          <span>{t("knowledge.exclude.hint")}</span>
        </span>
        <Button
          variant="outline"
          size="sm"
          className="h-7 shrink-0 text-xs"
          disabled={!inbox || busy}
          onClick={() => void add()}
          data-testid="knowledge-exclude-add"
        >
          {t("knowledge.exclude.add")}
        </Button>
      </div>

      {folders.length > 0 && (
        <ul className="flex flex-col" aria-label={t("knowledge.exclude.title")}>
          {folders.map((folder) => {
            const label = folderLabel(folder, inbox);
            const notFound = missing.includes(folder);
            return (
              <li key={folder} className="flex items-center gap-3 py-0.5" data-testid="knowledge-excluded-folder">
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-foreground" title={folder}>
                    {label}
                  </span>
                  {notFound && <span data-testid="knowledge-excluded-missing">{t("knowledge.exclude.missing")}</span>}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 shrink-0 px-2 text-xs text-muted-foreground"
                  aria-label={t("knowledge.exclude.removeLabel", { folder: label })}
                  onClick={() => useKnowledgeDigestStore.getState().includeFolder(folder)}
                >
                  {t("knowledge.exclude.remove")}
                </Button>
              </li>
            );
          })}
        </ul>
      )}

      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("knowledge.exclude.forgetTitle", { folder: pending?.label ?? "" })}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("knowledge.exclude.forgetBody", { count: pending?.documents ?? 0 })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("knowledge.exclude.keep")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (pending) void forget(pending);
              }}
              data-testid="knowledge-exclude-forget"
            >
              {t("knowledge.exclude.forget")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
