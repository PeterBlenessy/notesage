/**
 * The native navigation stack, derived from the store (PRD
 * `docs/prds/2026-09-06-ios-native-navigation.md`).
 *
 * The mobile store has always described where you are — `folderStack`,
 * `openDoc`, `docStack`, `homeEditorOpen` — it simply rendered one of them at
 * a time. A `UINavigationController` wants the same thing as a LIST, so this
 * turns one into the other, and works out the pushes and pops that get the
 * native stack from where it is to where the store says it should be.
 *
 * Pure, and separate from the hook that performs the calls, because every
 * interesting case here is a sequence — open two folders and a document, pop
 * two at once, follow a link trail — and none of them should need a phone to
 * check.
 */

import { HOME_KEY } from "@/lib/home-file";

/**
 * The Home editor's screen id.
 *
 * Slash-prefixed for the same reason `HOME_KEY` is: a relative path can never
 * begin with `/`, so this cannot collide with a folder someone happens to
 * name "home-editor". It also tells the NATIVE side what kind of screen this
 * is — `NativeNavShell.push` hands the live web view to `doc:` and `/`-
 * prefixed screens and draws everything else itself, which is how a bare
 * `home-editor` came to be treated as a folder whose path did not exist, and
 * pushed a blank screen.
 */
export const HOME_EDITOR_KEY = "/home-editor";

/**
 * The acknowledgements screen's id.
 *
 * Slash-prefixed for the same reason as `HOME_EDITOR_KEY` — a relative path
 * can never begin with `/`, so it cannot collide with a folder — but unlike
 * the other `/` ids this one is drawn NATIVELY. `NativeNavShell.push` hands
 * the live web view to `doc:` and `/`-prefixed screens by default, so it
 * carries an explicit branch for this id ahead of that test. The alternative,
 * a bare id, is what made `home-editor` resolve as a folder whose path did not
 * exist and push a blank screen.
 */
export const ACKNOWLEDGEMENTS_KEY = "/acknowledgements";

/**
 * The Knowledge screen's id: the list of topics, pushed from Home and drawn
 * by the web layer (every `/` id but Home and Acknowledgements is).
 */
export const KNOWLEDGE_KEY = "/knowledge";

/**
 * A topic page's id, pushed above the list. The name is part of the id so
 * that going from one topic to another is a different screen, and it is
 * behind a second slash so no topic can be named into `KNOWLEDGE_KEY`.
 */
export function knowledgeTopicScreenId(name: string): string {
  return `${KNOWLEDGE_KEY}/${name}`;
}

function isKnowledgeTopicScreen(id: string): boolean {
  return id.startsWith(`${KNOWLEDGE_KEY}/`);
}

export interface NavScreen {
  /** Stable identity. `HOME_KEY` (`/home`) is Home; a folder is its relative
   *  path — including `""` for All Folders, which is the root shown
   *  uncurated; a document is `doc:<relPath>`; the Home editor is
   *  `HOME_EDITOR_KEY`. A leading slash cannot be a relative path, which is
   *  what keeps all three apart from a folder. */
  id: string;
  /** What the navigation bar shows. */
  title: string;
}

export interface NavStackInputs {
  folderStack: { relPath: string; name: string }[];
  docStack: { relPath: string; name: string; title?: string }[];
  openDoc: { relPath: string; name: string; title?: string } | null;
  homeEditorOpen: boolean;
  acknowledgementsOpen: boolean;
  knowledgeOpen: boolean;
  knowledgeTopic: string | null;
  /** What the root is called. */
  rootTitle: string;
  /** The Home editor's title. */
  homeEditorTitle: string;
  /** The acknowledgements screen's title. */
  acknowledgementsTitle: string;
  /** The Knowledge screen's title. */
  knowledgeTitle: string;
}

/** Document ids are prefixed so a document can never collide with a folder of
 *  the same relative path — which is exactly what a note and its folder are. */
export function documentScreenId(relPath: string): string {
  return `doc:${relPath}`;
}

/**
 * Where the store says we are, as a stack.
 *
 * Order matters and mirrors how the app actually nests: folders, then the
 * link trail of documents, then the document on screen. The Home editor is a
 * screen pushed from Home and nothing nests inside it. Knowledge is pushed
 * from Home too, and things DO nest inside it: a topic's page, and above
 * that the documents opened from it.
 */
export function deriveNavStack(input: NavStackInputs): NavScreen[] {
  // HOME_KEY, not "". Home and All Folders are BOTH the root — All Folders is
  // the same folder shown uncurated — so giving Home the empty path made the
  // two indistinguishable by id in the stack. `storeStateForScreen` then
  // resolved a pop of All Folders to Home's index, collapsed `folderStack` to
  // empty, and the web layer spent the whole time believing it was at Home:
  // the view menu's changes landed on Home, and long press was dead because
  // `folderDepth` was 0. One id, two screens, every symptom downstream.
  const screens: NavScreen[] = [{ id: HOME_KEY, title: input.rootTitle }];
  if (input.homeEditorOpen) {
    screens.push({ id: HOME_EDITOR_KEY, title: input.homeEditorTitle });
    return screens;
  }
  // Like the Home editor: pushed from Home, and nothing nests inside it.
  if (input.acknowledgementsOpen) {
    screens.push({ id: ACKNOWLEDGEMENTS_KEY, title: input.acknowledgementsTitle });
    return screens;
  }
  if (input.knowledgeOpen) {
    // Instead of the folder trail, not above it: Knowledge is reached from
    // Home, and the store empties the trail when it opens.
    screens.push({ id: KNOWLEDGE_KEY, title: input.knowledgeTitle });
    if (input.knowledgeTopic !== null) {
      screens.push({ id: knowledgeTopicScreenId(input.knowledgeTopic), title: input.knowledgeTopic });
    }
  } else {
    for (const folder of input.folderStack) {
      screens.push({ id: folder.relPath, title: folder.name });
    }
  }
  // The trail BELOW the open document: following three links and pressing
  // Back should retrace them, which is exactly what a stack does.
  // `title` where there is one — a saved article's row shows the capture's
  // own title rather than its timestamped file name, and the bar above it
  // should say the same thing.
  for (const doc of input.docStack) {
    screens.push({ id: documentScreenId(doc.relPath), title: doc.title ?? doc.name });
  }
  if (input.openDoc) {
    screens.push({
      id: documentScreenId(input.openDoc.relPath),
      title: input.openDoc.title ?? input.openDoc.name,
    });
  }
  return screens;
}

export interface NavStackDiff {
  /** How many controllers to pop, from the top. */
  pops: number;
  /** What to push afterwards, in order. */
  pushes: NavScreen[];
}

/**
 * The moves that take `current` to `next`.
 *
 * Common prefix first, then pop what is above it and push what is missing.
 * Renaming a folder changes its title but not its id, so a title-only change
 * is neither a push nor a pop — it is handled separately, and getting that
 * wrong would rebuild the stack under the user for a rename.
 */
export function diffNavStack(current: NavScreen[], next: NavScreen[]): NavStackDiff {
  let shared = 0;
  while (shared < current.length && shared < next.length && current[shared].id === next[shared].id) {
    shared += 1;
  }
  return {
    pops: current.length - shared,
    pushes: next.slice(shared),
  };
}

/**
 * A pop the SYSTEM performed, applied to the store's shape.
 *
 * The gesture is the user's, so the store learns about it afterwards: given
 * the screen now on top, this says what the store should hold. Returns null
 * when the id is not in the stack at all, which means the two have drifted and
 * the caller should re-derive rather than guess.
 */
export function storeStateForScreen(
  screens: NavScreen[],
  screenId: string,
): {
  folderDepth: number;
  docTrail: number;
  closesDoc: boolean;
  /** Whether the Home editor should now be shut. */
  closesHomeEditor: boolean;
  /** Whether the acknowledgements screen should now be shut.
   *
   *  This exists because leaving it out was a bug: the pop handler cleared
   *  `openDoc` and `homeEditorOpen` by hand and knew nothing about this flag,
   *  so Back from Acknowledgements left it set, the reconcile re-derived a
   *  stack that still contained the screen, and it reopened immediately.
   *  Deciding it HERE means the rule is covered by the nav-stack tests rather
   *  than living in a hook that needs a device to exercise. */
  closesAcknowledgements: boolean;
  /** Whether Knowledge should now be shut: the revealed screen is below it. */
  closesKnowledge: boolean;
  /** Whether the topic page should now be shut: the revealed screen is the
   *  list of topics, or below it. */
  closesKnowledgeTopic: boolean;
} | null {
  const index = screens.findIndex((s) => s.id === screenId);
  if (index < 0) return null;
  const above = screens.slice(0, index + 1);
  // Home is not a folder level; All Folders IS one, and its id is the root's
  // own path — the empty string. Excluding `""` here is what hid it.
  // A folder's id is its relative path, and a relative path cannot begin
  // with a slash: every `/` id is one of the screens that are not folders.
  const folders = above.filter((s) => !s.id.startsWith("/") && !s.id.startsWith("doc:"));
  const docs = above.filter((s) => s.id.startsWith("doc:"));
  return {
    folderDepth: folders.length,
    // The trail is everything below the document now on top.
    docTrail: Math.max(0, docs.length - 1),
    closesDoc: docs.length === 0,
    // Both are pushed from Home with nothing nesting inside them, so each is
    // open exactly when it is the screen now on top. `screenId` is the screen
    // REVEALED by the pop, not the one dismissed — which is why neither can be
    // recognised from the id of what went away.
    closesHomeEditor: screenId !== HOME_EDITOR_KEY,
    closesAcknowledgements: screenId !== ACKNOWLEDGEMENTS_KEY,
    // Unlike those two, things nest inside Knowledge, so "is it on top" is
    // the wrong question: it stays open while it is anywhere at or below the
    // revealed screen.
    closesKnowledge: !above.some((s) => s.id === KNOWLEDGE_KEY),
    closesKnowledgeTopic: !above.some((s) => isKnowledgeTopicScreen(s.id)),
  };
}
