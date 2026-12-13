import { resolveNotesRoot } from "@/lib/notes-root";

/** The settings the library roots are derived from. */
export interface LibraryRootSettings {
  notesRootPath: string;
  icloudNotesagePath: string | null;
  homeDir: string | null;
}

/**
 * The library root(s) the document index has to know about, as absolute
 * paths: the synced (iCloud) library when there is one, then the notes root.
 *
 * The backend walks these in its global pass and treats them as in scope for
 * the link graph. It used to walk a hardcoded `~/Notesage`, so with the
 * library in iCloud or in a custom folder the Inbox, the recordings and the
 * loose notes were indexed only while the app happened to be running when
 * they changed, and never took part in the link graph.
 *
 * Both roots are reported, not only "the" library: the Inbox lives under the
 * iCloud root when sync is on, while quick notes and anything else in the
 * notes root stay where they are. They are the same two roots
 * `useStartWatchers` watches.
 *
 * A notes root that still starts with `~` while the home directory is unknown
 * is left out; the backend then falls back to `~/Notesage` on its own.
 */
export function libraryIndexRoots(settings: LibraryRootSettings): string[] {
  const candidates = [
    settings.icloudNotesagePath,
    resolveNotesRoot(settings.notesRootPath, settings.homeDir),
  ];
  const roots: string[] = [];
  for (const candidate of candidates) {
    const root = candidate?.trim().replace(/\/+$/, "") ?? "";
    if (!root.startsWith("/")) continue;
    if (!roots.includes(root)) roots.push(root);
  }
  return roots;
}
