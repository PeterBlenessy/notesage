import { useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { useEditorStore } from "@/stores/editor-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useKnowledgeDigestStore } from "@/stores/knowledge-digest-store";
import { useFileOperations } from "@/hooks/useFileOperations";
import { isSelfRename, consumeSelfRename } from "@/lib/self-rename-filter";
import { toastExternalRename } from "@/lib/notifications";
import { log } from "@/lib/logger";
import { toast } from "sonner";
import { t } from "@/lib/i18n";
import { commentSidecarPath, parseSidecar } from "@/lib/comment-storage";
import { executeRenameTransaction, type SidecarMigrationInput } from "@/lib/rename-transaction";
import { tauriApi } from "@/lib/tauri";

/** Matches the create/delete debounce in `useFileWatcher.ts`. */
const RENAME_REFRESH_DEBOUNCE_MS = 300;

interface FileRenamedPayload {
  old_path: string;
  new_path: string;
  is_directory: boolean;
}

/**
 * Reverse-lookup pass for closed-tab non-project files on folder rename.
 *
 * Lists all path-keyed sidecars in the comments directory and collects
 * migration inputs for any whose `originalPath` falls inside the renamed
 * folder. Returns the inputs so the caller can run them through
 * `executeRenameTransaction` as part of a single crash-safe transaction.
 *
 * Sidecars already migrated by the open-tab pass (new hash path exists) are
 * skipped.
 */
async function collectClosedTabMigrationInputs(
  oldFolderPath: string,
  newFolderPath: string,
  notesRootPath: string,
  projectRoots: string[],
): Promise<SidecarMigrationInput[]> {
  const commentsDir = `${notesRootPath}/.notesage/comments`;
  let entries: Awaited<ReturnType<typeof tauriApi.listDirectory>>;
  try {
    entries = await tauriApi.listDirectory(commentsDir);
  } catch (err) {
    // Only a missing directory means "no comments to move". One that is
    // there and cannot be listed is a failure the caller reports.
    if (await tauriApi.pathExists(commentsDir).catch(() => true)) throw err;
    return []; // comments directory does not exist yet
  }

  const inputs: SidecarMigrationInput[] = [];

  for (const entry of entries) {
    if (entry.is_directory || !entry.name.endsWith(".json") || !entry.name.startsWith("path-")) {
      continue;
    }
    let raw: string;
    try {
      raw = await tauriApi.readFile(entry.path);
    } catch {
      continue;
    }
    let data: ReturnType<typeof parseSidecar>;
    try {
      data = parseSidecar(raw);
    } catch {
      continue;
    }
    if (!data.originalPath) continue;
    if (!data.originalPath.startsWith(oldFolderPath + "/")) continue;

    const isProjectFile = projectRoots.some((p) => data.originalPath!.startsWith(p + "/"));
    if (isProjectFile) continue;

    const newFilePath = newFolderPath + data.originalPath.slice(oldFolderPath.length);
    const newSidecar = commentSidecarPath(notesRootPath, newFilePath);

    // Skip if open-tab migration already created the new sidecar
    try {
      const alreadyMigrated = await tauriApi.pathExists(newSidecar);
      if (alreadyMigrated) continue;
    } catch {
      // proceed
    }

    inputs.push({ oldSidecar: entry.path, newSidecar, newFilePath });
  }

  return inputs;
}

/**
 * A comment sidecar that did not follow its renamed file leaves the document
 * with no comments (they are keyed by the path), which looks like data loss.
 * The comments themselves are still on disk under the old key — so say so
 * rather than fail silently.
 */
function reportSidecarMoveFailure(newPath: string, err: unknown): void {
  log.warn("useFileRenameSync", `comment sidecars not moved for ${newPath}: ${err}`);
  const name = newPath.split("/").pop() || newPath;
  toast.warning(t("toast.commentsMoveFailed", { name }), { id: `comments-move-failed:${newPath}` });
}

/**
 * Move comment sidecars and REPORT a move that did not happen.
 *
 * `executeRenameTransaction` logs its own failures and resolves either way
 * (an unreadable sidecar, a staging or destination write that fails), so a
 * `.catch` on it sees almost nothing. The outcome is checked instead: a
 * sidecar still at its old path with nothing at the new one did not move.
 */
async function moveSidecars(
  notesRootPath: string,
  inputs: SidecarMigrationInput[],
  renamedPath: string,
): Promise<void> {
  try {
    await executeRenameTransaction(notesRootPath, inputs);
    for (const input of inputs) {
      if (!(await tauriApi.pathExists(input.oldSidecar))) continue;
      if (await tauriApi.pathExists(input.newSidecar)) continue;
      throw new Error(`comment sidecar is still at ${input.oldSidecar}`);
    }
  } catch (err) {
    reportSidecarMoveFailure(renamedPath, err);
  }
}

/**
 * Listens for `file-renamed` events emitted by the Rust watcher and keeps
 * all in-memory state (open documents, recent files, workspace projects,
 * pinned files) consistent with the rename that happened on disk.
 */
export function useFileRenameSync(): void {
  const { refreshFileTree, saveFile } = useFileOperations();
  /**
   * Per-directory debounce for the tree refresh (code review).
   *
   * `file-renamed` events arrive ONE AT A TIME — unlike `file-changed-batch`,
   * which the Rust watcher coalesces — so a bulk rename (a Finder multi-select,
   * a branch switch, an agent renaming a set of files) fired one immediate
   * `list_directory` per event, per parent. That is the same IPC call
   * `useFileWatcher` debounces at 300 ms precisely because it costs ~2 s on an
   * iCloud path. Unawaited and unordered, a slow earlier response could also
   * land after a fresher one and overwrite it.
   */
  const refreshTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  // Drop any pending refresh if the hook unmounts mid-debounce.
  useEffect(
    () => () => {
      for (const timer of Object.values(refreshTimers.current)) clearTimeout(timer);
      refreshTimers.current = {};
    },
    [],
  );

  useEffect(() => {
    const unlisten = listen<FileRenamedPayload>("file-renamed", (event) => {
      const { old_path, new_path, is_directory } = event.payload;

      if (isSelfRename(old_path, new_path)) {
        consumeSelfRename(old_path, new_path);
        return;
      }

      log.info("useFileRenameSync", `rename detected: ${old_path} → ${new_path} (dir=${is_directory})`);

      // --- Editor store: update open documents and recent files ---
      const editorStore = useEditorStore.getState();
      editorStore.renameOpenDocument(old_path, new_path);

      // --- Knowledge: a folder left out of the reading keeps being left out ---
      // It is listed by its path; renamed in Finder, the entry would match
      // nothing and the folder would be read. (A file's rename matches no
      // entry, so this is not asked of `is_directory`.)
      useKnowledgeDigestStore.getState().renameExcludedPath(old_path, new_path);

      // --- Toast notification ---
      // Find any open tab matching the old path (or a descendant for folders).
      const openDocs = useEditorStore.getState().openDocuments;
      const affectedTab = openDocs.find((tab) =>
        is_directory
          ? tab.filePath.startsWith(new_path + "/") || tab.filePath === new_path
          : tab.filePath === new_path
      );

      if (affectedTab) {
        toastExternalRename({
          oldPath: old_path,
          newPath: new_path,
          onSave: affectedTab.isDirty
            ? async () => {
                await saveFile(affectedTab.filePath, affectedTab.content ?? "", affectedTab.id);
              }
            : undefined,
        });
      } else {
        // No open tab — still show the info toast if there was a recent file.
        const wasRecent = useEditorStore.getState().recentFiles.some(
          (rf) => rf.path === new_path || rf.path.startsWith(new_path + "/")
        );
        if (wasRecent) {
          toastExternalRename({ oldPath: old_path, newPath: new_path });
        }
      }

      // --- Sidecar migration for non-project files ---
      const { notesRootPath } = useSettingsStore.getState();
      const { projects } = useWorkspaceStore.getState();

      const isValidNotesRoot =
        notesRootPath != null &&
        notesRootPath.length > 0 &&
        !notesRootPath.startsWith("~");

      if (isValidNotesRoot) {
        if (!is_directory) {
          // Single file rename: migrate sidecar if not inside a project.
          const isProjectFile = projects.some((p) => old_path.startsWith(p.path + "/"));
          if (!isProjectFile) {
            const oldSidecar = commentSidecarPath(notesRootPath!, old_path);
            const newSidecar = commentSidecarPath(notesRootPath!, new_path);
            void moveSidecars(notesRootPath!, [{ oldSidecar, newSidecar, newFilePath: new_path }], new_path);
          }
        } else {
          // Folder rename: collect all migration inputs (open-tab fast path +
          // closed-tab reverse-lookup pass), then run them through a single
          // crash-safe transaction.
          const descendantTabs = openDocs.filter((tab) =>
            tab.filePath.startsWith(new_path + "/")
          );
          const openTabInputs: SidecarMigrationInput[] = [];
          for (const tab of descendantTabs) {
            const isProjectFile = projects.some((p) => tab.filePath.startsWith(p.path + "/"));
            if (!isProjectFile) {
              const oldFilePath = old_path + tab.filePath.slice(new_path.length);
              openTabInputs.push({
                oldSidecar: commentSidecarPath(notesRootPath!, oldFilePath),
                newSidecar: commentSidecarPath(notesRootPath!, tab.filePath),
                newFilePath: tab.filePath,
              });
            }
          }

          // Run open-tab migrations first in their own transaction so they are
          // available to the closed-tab dedup check (alreadyMigrated check uses
          // pathExists on the new sidecar path).
          if (openTabInputs.length > 0) {
            void moveSidecars(notesRootPath!, openTabInputs, new_path);
          }

          // Reverse-lookup: migrate sidecars for closed-tab files whose
          // originalPath was inside the renamed folder.
          void collectClosedTabMigrationInputs(
            old_path,
            new_path,
            notesRootPath!,
            projects.map((p) => p.path),
          ).then((closedInputs) => {
            if (closedInputs.length > 0) {
              return moveSidecars(notesRootPath!, closedInputs, new_path);
            }
          }).catch((err: unknown) => reportSidecarMoveFailure(new_path, err));
        }
      }

      // --- Workspace store: update projects and pinned files ---
      const workspaceStore = useWorkspaceStore.getState();

      if (is_directory) {
        // Check if a project root was renamed.
        const renamedProject = workspaceStore.projects.find(
          (p) => p.path === old_path
        );
        if (renamedProject) {
          workspaceStore.updateProjectPath(old_path, new_path, []);
        } else {
          // Non-root folder rename: refresh the file tree so the sidebar updates.
          void Promise.resolve(refreshFileTree()).catch((err) => {
            log.warn("useFileRenameSync", `refreshFileTree failed: ${err}`);
          });
        }

        // Update any pinned files under the renamed folder.
        workspaceStore.updateFilePaths(old_path, new_path);
      } else {
        // Single file rename: update pinned files if needed.
        workspaceStore.updateFilePaths(old_path, new_path);

        // …and refresh the tree, exactly as the folder branch above does.
        //
        // Without this a CAPTURE never appears until a manual refresh (#788).
        // The share extensions write through `NSFileCoordinator` with
        // `.forReplacing`, which is atomic — it stages the bytes and RENAMES
        // them into place. `notify` reports that as `Modify(Name(Both))`, and
        // `process_watcher_events` routes rename-both events to `file-renamed`
        // and deliberately excludes them from `file-changed-batch`. So the
        // create-driven refresh in `useFileWatcher` never runs for a shared
        // article: as far as the tree is concerned, nothing happened.
        //
        // The same gap applies to any externally renamed file, capture or not
        // — a rename changes what the directory contains, which is precisely
        // what the tree renders. Folder renames were refreshed and file
        // renames were not, which was an asymmetry rather than a decision.
        //
        // BOTH parents, because a move changes two listings: the directory the
        // file left and the one it arrived in. They collapse to one entry for
        // a rename in place, which is the common case.
        // `substring`, NOT `slice` (code review). `slice` treats a negative
        // index as an offset from the END, so a path with no "/" — where
        // `lastIndexOf` returns -1 — came back as the path MINUS ITS LAST
        // CHARACTER ("note.md" -> "note.m") rather than "", sailed past the
        // emptiness guard below, and was handed to `refreshFileTree` as a real
        // directory. `substring` clamps a negative argument to 0, which is why
        // the equivalent line in `useFileWatcher.ts` uses it.
        const parentOf = (p: string) => p.substring(0, p.lastIndexOf("/"));
        for (const dir of new Set([parentOf(old_path), parentOf(new_path)])) {
          if (!dir) continue;
          // Targeted: `refreshFileTree(dir)` refreshes only the section that
          // contains `dir` — explorer folder, project, or the notes/iCloud
          // root. A bare refresh re-lists every section, which is ~2 s on
          // iCloud paths and would make every rename feel like a stall.
          clearTimeout(refreshTimers.current[dir]);
          refreshTimers.current[dir] = setTimeout(() => {
            delete refreshTimers.current[dir];
            void Promise.resolve(refreshFileTree(dir)).catch((err) => {
              log.warn("useFileRenameSync", `refreshFileTree(${dir}) failed: ${err}`);
            });
          }, RENAME_REFRESH_DEBOUNCE_MS);
        }
      }
    });

    return () => {
      unlisten.then((fn) => fn());
    };
  }, [refreshFileTree, saveFile]);
}
