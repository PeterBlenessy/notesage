import { useEffect, useRef } from 'react';
import { useWorkspaceStore } from '@/stores/workspace-store';
import {
  useProjectMetadataStore,
  createDefaultMetadata,
  type ProjectMetadata,
} from '@/stores/project-metadata-store';
import { tauriApi } from '@/lib/tauri';
import { log } from '@/lib/logger';
import {
  buildDocumentIndex,
  cancelDocumentIndexJob,
  enqueueDocumentIndexJob,
  forgetDocumentIndexMemo,
  startDocumentIndexQueue,
  type DocumentIndex,
} from '@/lib/document-index';
import { useSettingsStore } from '@/stores/settings-store';
import { toast } from 'sonner';
import { t } from '@/lib/i18n';

const METADATA_DIR = '.notesage';
const METADATA_FILE = 'project.json';

/** In-memory document index cache per project root. */
const documentIndexCache = new Map<string, DocumentIndex>();

/** Get the cached document index for a project, or an empty one. */
export function getDocumentIndex(projectRoot: string): DocumentIndex {
  return documentIndexCache.get(projectRoot) ?? { entries: {} };
}

function getMetadataDir(rootPath: string): string {
  return `${rootPath}/${METADATA_DIR}`;
}

function getMetadataPath(rootPath: string): string {
  return `${rootPath}/${METADATA_DIR}/${METADATA_FILE}`;
}

function folderNameFromPath(path: string): string {
  return path.split('/').filter(Boolean).pop() || 'Untitled';
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Runtime guard for `project.json` read from disk (user-editable, may be
 * half-written or hand-edited). Checks the fields the app actually reads:
 * `name` / `description` strings, the `ai` block, and — when present — the
 * security-relevant `aiLock.connectionId`.
 */
export function isProjectMetadata(v: unknown): v is ProjectMetadata {
  if (!isRecord(v)) return false;
  if (typeof v.name !== 'string' || typeof v.description !== 'string') return false;

  const ai = v.ai;
  if (!isRecord(ai)) return false;
  if (ai.provider !== null && ai.provider !== undefined && typeof ai.provider !== 'string') {
    return false;
  }
  if (ai.agentName !== null && ai.agentName !== undefined && typeof ai.agentName !== 'string') {
    return false;
  }
  if (ai.projectContext !== undefined && typeof ai.projectContext !== 'string') return false;

  // aiLock is enforcement data — if present it must carry a connection id.
  if (v.aiLock !== undefined) {
    if (!isRecord(v.aiLock) || typeof v.aiLock.connectionId !== 'string') return false;
  }

  return true;
}

/**
 * `project.json` exists (or may exist) but could not be read. Fail closed:
 * install the locked stand-in so no send path treats the project as unlocked,
 * leave the file alone, and offer a retry.
 */
function markMetadataUnavailable(
  projectPath: string,
  setMetadata: (path: string, metadata: ProjectMetadata) => void,
  message: string,
): void {
  useProjectMetadataStore.getState().setMetadataUnavailable(projectPath, message);
  toast.error(message, {
    id: `project-metadata-unavailable:${projectPath}`,
    duration: Infinity,
    action: {
      label: t('toast.projectMetadataRetry'),
      onClick: () => {
        void loadProjectMetadata(projectPath, setMetadata);
      },
    },
  });
}

export async function loadProjectMetadata(
  projectPath: string,
  setMetadata: (path: string, metadata: ProjectMetadata) => void,
): Promise<void> {
  const dirPath = getMetadataDir(projectPath);
  const filePath = getMetadataPath(projectPath);
  const name = folderNameFromPath(projectPath);
  const toastId = `project-metadata-unavailable:${projectPath}`;

  try {
    // Bail out if the project directory itself doesn't exist (e.g., externally renamed/deleted)
    const projectExists = await tauriApi.pathExists(projectPath);
    if (!projectExists) return;

    // Migration: .note-sage -> .notesage
    const oldDirPath = `${projectPath}/.note-sage`;
    try {
      const oldExists = await tauriApi.pathExists(oldDirPath);
      const newExists = await tauriApi.pathExists(dirPath);
      if (oldExists && !newExists) {
        await tauriApi.renamePath(oldDirPath, dirPath);
        log.info('project-metadata', `Migrated .note-sage to .notesage for ${projectPath}`);
      }
    } catch (error) {
      console.warn(`Failed to migrate .note-sage to .notesage:`, error);
    }

    const dirExists = await tauriApi.pathExists(dirPath);
    if (!dirExists) {
      await tauriApi.createDirectory(dirPath);
    }

    const fileExists = await tauriApi.pathExists(filePath);
    if (!fileExists) {
      // `pathExists` is also false for a file iCloud has evicted to a
      // `.name.icloud` placeholder. Writing defaults then would replace the
      // real project.json (its `aiLock` included) and create a sync conflict.
      const evicted = await tauriApi.pathExists(`${dirPath}/.${METADATA_FILE}.icloud`);
      if (evicted) {
        log.warn('project-metadata', `project.json is not downloaded from iCloud for ${projectPath}`);
        void tauriApi.icloudEnsureDownloaded(filePath).catch((downloadError: unknown) => {
          log.warn('project-metadata', `Could not request download of ${filePath}`, downloadError);
        });
        markMetadataUnavailable(projectPath, setMetadata, t('toast.projectMetadataNotDownloaded', { project: name }));
        return;
      }
      const defaults = createDefaultMetadata(name);
      await tauriApi.writeFile(filePath, JSON.stringify(defaults, null, 2));
      setMetadata(projectPath, defaults);
      toast.dismiss(toastId);
      return;
    }

    const raw = await tauriApi.readFile(filePath);
    const parsed: unknown = JSON.parse(raw);
    if (isProjectMetadata(parsed)) {
      setMetadata(projectPath, parsed);
      toast.dismiss(toastId);
    } else if (isRecord(parsed) && 'aiLock' in parsed) {
      // The file tries to carry a provider lock we cannot make sense of.
      // Falling back to defaults here would silently unlock the project.
      log.warn('project-metadata', `Invalid project.json with an aiLock for ${projectPath} — failing closed`);
      markMetadataUnavailable(projectPath, setMetadata, t('toast.projectMetadataUnreadable', { project: name }));
    } else {
      // Corrupted / hand-edited file with no lock in it: fall back to
      // defaults in memory but do NOT overwrite the file on disk — the user
      // may want to repair it.
      log.warn(
        'project-metadata',
        `Invalid project.json shape for ${projectPath} — using defaults`,
      );
      setMetadata(projectPath, createDefaultMetadata(name));
      toast.dismiss(toastId);
    }
  } catch (error) {
    console.error(`Failed to load project metadata for ${projectPath}:`, error);
    log.error('project-metadata', `Failed to load project metadata for ${projectPath}`, error);
    markMetadataUnavailable(projectPath, setMetadata, t('toast.projectMetadataUnreadable', { project: name }));
  }
}

/** How long an edit to a project's settings waits for the next one. */
export const METADATA_SAVE_DEBOUNCE_MS = 1000;

/** The connection a project is locked to, as its settings say. */
function lockOf(metadata: ProjectMetadata): string | null {
  return metadata.aiLock?.connectionId ?? null;
}

async function saveProjectMetadata(
  projectPath: string,
  metadata: ProjectMetadata,
  setClean: (path: string) => void,
  /** Each project's AI lock as the file has it; not known while a write is
   *  under way or after one failed. */
  lockOnDisk: Map<string, string | null>,
): Promise<void> {
  const filePath = getMetadataPath(projectPath);
  // Never persist the fail-closed stand-in: it is not the file's contents.
  if (useProjectMetadataStore.getState().unavailablePaths.has(projectPath)) return;
  const toastId = `project-metadata-save-failed:${projectPath}`;
  lockOnDisk.delete(projectPath);
  try {
    await tauriApi.writeFile(filePath, JSON.stringify(metadata, null, 2));
    lockOnDisk.set(projectPath, lockOf(metadata));
    // Clean only if this is still what the project's settings are: an edit
    // made while the file was being written is not on disk, and its own
    // save is already waiting.
    if (useProjectMetadataStore.getState().metadataMap[projectPath] === metadata) setClean(projectPath);
    toast.dismiss(toastId);
  } catch (error) {
    console.error(`Failed to save project metadata for ${projectPath}:`, error);
    log.error('project-metadata', `Failed to save project metadata for ${projectPath}`, error);
    // Said out loud: the file is where everything outside this window reads
    // a project's AI lock from (background reading, an agent's own search),
    // so a lock that is not on disk is a lock they do not see.
    toast.error(t('toast.projectMetadataSaveFailed', { project: folderNameFromPath(projectPath) }), {
      id: toastId,
      duration: Infinity,
      action: {
        label: t('toast.projectMetadataRetry'),
        onClick: () => {
          const current = useProjectMetadataStore.getState().metadataMap[projectPath];
          if (current) void saveProjectMetadata(projectPath, current, setClean, lockOnDisk);
        },
      },
    });
  }
}

export function useProjectMetadata() {
  const projects = useWorkspaceStore((s) => s.projects);
  const { metadataMap, dirtyPaths, setMetadata, setClean } = useProjectMetadataStore();
  const saveTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const loadedPathsRef = useRef<Set<string>>(new Set());
  /** Each project's AI lock as the file on disk has it (as loaded, or as
   *  last saved). No entry: not known, which is treated as "differs". */
  const lockOnDiskRef = useRef<Map<string, string | null>>(new Map());

  // Load metadata for newly added projects
  useEffect(() => {
    const currentPaths = new Set(projects.map((p) => p.path));

    // Load metadata for new projects
    for (const project of projects) {
      if (!loadedPathsRef.current.has(project.path)) {
        loadedPathsRef.current.add(project.path);
        loadProjectMetadata(project.path, setMetadata);
        // Build the document index in the background: queued, and run one
        // project at a time once startup is over (see the effect below). It
        // used to start here for every project at once, during startup.
        const projectPath = project.path;
        enqueueDocumentIndexJob(projectPath, async () => {
          const current = useWorkspaceStore.getState().projects.find((p) => p.path === projectPath);
          if (!current) return; // removed while it waited
          try {
            // The tree is already in memory; no second recursive listing.
            const index = await buildDocumentIndex(projectPath, current.fileTree);
            documentIndexCache.set(projectPath, index);
          } catch (err) {
            const projectName = folderNameFromPath(projectPath);
            console.error(`Failed to build document index for ${projectName}:`, err);
            toast.warning(`Tag index for ${projectName} failed — search may be incomplete`);
          }
        });
      }
    }

    // Clean up removed projects
    for (const loaded of loadedPathsRef.current) {
      if (!currentPaths.has(loaded)) {
        loadedPathsRef.current.delete(loaded);
        documentIndexCache.delete(loaded);
        cancelDocumentIndexJob(loaded);
        forgetDocumentIndexMemo(loaded);
      }
    }
  }, [projects, setMetadata]);

  // Document-index builds wait for startup to finish: they are background
  // bookkeeping and must not compete with tree validation for IPC.
  const startupReady = useSettingsStore((s) => s.startupReady);
  useEffect(() => {
    if (startupReady) startDocumentIndexQueue();
  }, [startupReady]);

  // Debounced auto-save for dirty projects
  useEffect(() => {
    // Settings that are not dirty are what is on disk.
    for (const [path, metadata] of Object.entries(metadataMap)) {
      if (!dirtyPaths.has(path)) lockOnDiskRef.current.set(path, lockOf(metadata));
    }

    for (const dirtyPath of dirtyPaths) {
      const metadata = metadataMap[dirtyPath];
      if (!metadata) continue;

      // Clear existing timer for this path
      const existing = saveTimersRef.current.get(dirtyPath);
      if (existing) clearTimeout(existing);

      // A change to the AI lock does not wait. The window applies it at
      // once from memory, but background reading and an agent's own search
      // read it from the file, and for as long as the file lags they see
      // the project as it was.
      const lockOnDisk = lockOnDiskRef.current.get(dirtyPath);
      const lockChanged = lockOnDisk === undefined || lockOnDisk !== lockOf(metadata);

      const timer = setTimeout(
        () => {
          saveProjectMetadata(dirtyPath, metadata, setClean, lockOnDiskRef.current);
          saveTimersRef.current.delete(dirtyPath);
        },
        lockChanged ? 0 : METADATA_SAVE_DEBOUNCE_MS,
      );

      saveTimersRef.current.set(dirtyPath, timer);
    }

    return () => {
      // Clean up timers on unmount
      for (const timer of saveTimersRef.current.values()) {
        clearTimeout(timer);
      }
    };
  }, [dirtyPaths, metadataMap, setClean]);
}
