import { HOME_KEY } from "@/lib/home-file";
import { describe, it, expect } from "vitest";

import { HOME_EDITOR_KEY,
  ACKNOWLEDGEMENTS_KEY,
  KNOWLEDGE_KEY,
  knowledgeTopicScreenId,
  deriveNavStack,
  diffNavStack,
  documentScreenId,
  storeStateForScreen,
  type NavScreen,
} from "../nav-stack";

/**
 * The native navigation stack, derived from the store (PRD
 * `docs/prds/2026-09-06-ios-native-navigation.md`).
 *
 * Every interesting case is a SEQUENCE — open two folders and a document, pop
 * two levels at once, follow a link trail and retrace it — and a wrong answer
 * shows up as a stack that no longer matches what is on screen, which is the
 * kind of bug that is miserable to chase on a phone and trivial here.
 */

const ROOT = {
  rootTitle: "Notesage",
  homeEditorTitle: "Edit Home",
  acknowledgementsTitle: "Acknowledgements",
  knowledgeTitle: "Knowledge",
  knowledgeOpen: false,
  knowledgeTopic: null,
};
const base = {
  folderStack: [],
  docStack: [],
  openDoc: null,
  homeEditorOpen: false,
  acknowledgementsOpen: false,
  ...ROOT,
};
const folder = (relPath: string, name = relPath) => ({ relPath, name });

describe("deriveNavStack", () => {
  it("is Home alone at the root", () => {
    expect(deriveNavStack(base)).toEqual([{ id: HOME_KEY, title: "Notesage" }]);
  });

  it("mirrors the folder trail, deepest last", () => {
    expect(
      deriveNavStack({ ...base, folderStack: [folder("Inbox"), folder("Inbox/2026", "2026")] }),
    ).toEqual([
      { id: HOME_KEY, title: "Notesage" },
      { id: "Inbox", title: "Inbox" },
      { id: "Inbox/2026", title: "2026" },
    ]);
  });

  it("puts the open document on top of its folder", () => {
    const stack = deriveNavStack({
      ...base,
      folderStack: [folder("Inbox")],
      openDoc: folder("Inbox/note.md", "note.md"),
    });
    expect(stack.map((s) => s.id)).toEqual([HOME_KEY, "Inbox", documentScreenId("Inbox/note.md")]);
  });

  it("keeps the link trail as real screens, so Back retraces it", () => {
    // Following three links and pressing Back should walk them, which is
    // exactly what a stack does — and the reason the trail is not flattened.
    const stack = deriveNavStack({
      ...base,
      folderStack: [folder("Inbox")],
      docStack: [folder("Inbox/a.md", "a"), folder("Inbox/b.md", "b")],
      openDoc: folder("Inbox/c.md", "c"),
    });
    expect(stack.map((s) => s.title)).toEqual(["Notesage", "Inbox", "a", "b", "c"]);
  });

  it("shows acknowledgements as a screen on Home, with nothing under it", () => {
    // Same shape as the Home editor: opened FROM Home, and nothing nests
    // inside it, so a folder trail left over from before must not appear
    // beneath it.
    const stack = deriveNavStack({
      ...base,
      acknowledgementsOpen: true,
      folderStack: [folder("Inbox")],
    });
    expect(stack.map((s) => s.id)).toEqual([HOME_KEY, ACKNOWLEDGEMENTS_KEY]);
  });

  it("gives acknowledgements an id that cannot be a relative path", () => {
    // The native side draws this screen itself, and `NativeNavShell.push`
    // decides that by id. A bare id would fall through its folder test and
    // push a blank screen for a folder that does not exist — which is exactly
    // what happened to `home-editor` once.
    expect(ACKNOWLEDGEMENTS_KEY.startsWith("/")).toBe(true);
  });

  it("shows the Home editor as a screen on Home, with nothing under it", () => {
    // It is opened FROM Home and nothing nests inside it, so a folder trail
    // left over from before must not appear beneath it.
    const stack = deriveNavStack({
      ...base,
      homeEditorOpen: true,
      folderStack: [folder("Inbox")],
    });
    expect(stack.map((s) => s.id)).toEqual([HOME_KEY, HOME_EDITOR_KEY]);
  });

  it("gives a document a different id from a folder of the same path", () => {
    // A note and the folder it sits in can share a relative path prefix; two
    // screens with one id would make the diff pop the wrong one.
    expect(documentScreenId("Inbox")).not.toBe("Inbox");
  });
});

describe("diffNavStack", () => {
  const screen = (id: string, title = id): NavScreen => ({ id, title });

  it("pushes what is new", () => {
    expect(diffNavStack([screen(HOME_KEY)], [screen(HOME_KEY), screen("Inbox")])).toEqual({
      pops: 0,
      pushes: [screen("Inbox")],
    });
  });

  it("pops what is gone", () => {
    expect(diffNavStack([screen(HOME_KEY), screen("Inbox"), screen("Inbox/2026")], [screen(HOME_KEY)])).toEqual({
      pops: 2,
      pushes: [],
    });
  });

  it("pops and pushes when the branch changes", () => {
    // Jumping from one folder to another at the same depth is not a push.
    expect(
      diffNavStack([screen(HOME_KEY), screen("Inbox")], [screen(HOME_KEY), screen("Recordings")]),
    ).toEqual({ pops: 1, pushes: [screen("Recordings")] });
  });

  it("treats a renamed screen as neither a push nor a pop", () => {
    // The id survives a rename; only the title moves. Rebuilding the stack
    // under someone because they renamed a folder would be its own bug.
    expect(
      diffNavStack([screen("Inbox", "Inbox")], [screen("Inbox", "Posteingang")]),
    ).toEqual({ pops: 0, pushes: [] });
  });

  it("does nothing when nothing changed", () => {
    const stack = [screen(HOME_KEY), screen("Inbox")];
    expect(diffNavStack(stack, [...stack])).toEqual({ pops: 0, pushes: [] });
  });
});

describe("storeStateForScreen", () => {
  const stack = deriveNavStack({
    ...base,
    folderStack: [folder("Inbox"), folder("Inbox/2026", "2026")],
    docStack: [folder("Inbox/2026/a.md", "a")],
    openDoc: folder("Inbox/2026/b.md", "b"),
  });

  it("reads a folder screen as a depth with no document", () => {
    expect(storeStateForScreen(stack, "Inbox")).toEqual({
      folderDepth: 1,
      docTrail: 0,
      closesDoc: true,
      closesHomeEditor: true,
      closesAcknowledgements: true,
      closesKnowledge: true,
      closesKnowledgeTopic: true,
    });
  });

  it("reads the root as depth zero", () => {
    expect(storeStateForScreen(stack, HOME_KEY)).toEqual({
      folderDepth: 0,
      docTrail: 0,
      closesDoc: true,
      closesHomeEditor: true,
      closesAcknowledgements: true,
      closesKnowledge: true,
      closesKnowledgeTopic: true,
    });
  });

  it("reads a document in the trail as the trail below it", () => {
    // Popping to `a` leaves `a` open with nothing beneath it.
    expect(storeStateForScreen(stack, documentScreenId("Inbox/2026/a.md"))).toEqual({
      folderDepth: 2,
      docTrail: 0,
      closesDoc: false,
      closesHomeEditor: true,
      closesAcknowledgements: true,
      closesKnowledge: true,
      closesKnowledgeTopic: true,
    });
  });

  it("returns null for a screen it does not know", () => {
    // The two have drifted; the caller re-derives rather than guessing, which
    // is the difference between a glitch and a stack that lies.
    expect(storeStateForScreen(stack, "Nowhere")).toBeNull();
  });
});

describe("a saved article's screen title", () => {
  it("uses the capture's title, not its timestamped file name", () => {
    // The row shows "Reading on purpose" (#836); the bar above it used to
    // show "2026-09-07-114500-reading-on-purpose.html".
    const screens = deriveNavStack({
      folderStack: [{ relPath: "Inbox", name: "Inbox" }],
      docStack: [],
      openDoc: {
        relPath: "Inbox/2026-09-07-114500-reading-on-purpose.html",
        name: "2026-09-07-114500-reading-on-purpose.html",
        title: "Reading on purpose",
      },
      homeEditorOpen: false,
      acknowledgementsOpen: false,
      rootTitle: "Notesage",
      homeEditorTitle: "Edit Home",
      acknowledgementsTitle: "Acknowledgements",
      knowledgeTitle: "Knowledge",
      knowledgeOpen: false,
      knowledgeTopic: null,
    });
    expect(screens[screens.length - 1].title).toBe("Reading on purpose");
  });

  it("falls back to the file name for anything with no title", () => {
    const screens = deriveNavStack({
      folderStack: [],
      docStack: [],
      openDoc: { relPath: "Notes/Alpha.md", name: "Alpha.md" },
      homeEditorOpen: false,
      acknowledgementsOpen: false,
      rootTitle: "Notesage",
      homeEditorTitle: "Edit Home",
      acknowledgementsTitle: "Acknowledgements",
      knowledgeTitle: "Knowledge",
      knowledgeOpen: false,
      knowledgeTopic: null,
    });
    expect(screens[screens.length - 1].title).toBe("Alpha.md");
  });
});

describe("Home and All Folders are both the root, and must not share an id", () => {
  // They did, and everything downstream followed: a `didPop` for All Folders
  // resolved to Home's index, `folderDepth` came back 0, and the web layer
  // spent the whole time believing it was at Home — so the view menu's
  // changes landed on Home and long press was dead on All Folders.
  it("gives Home a key that cannot be a relative path", () => {
    const screens = deriveNavStack({
      folderStack: [{ relPath: "", name: "All Folders" }],
      docStack: [],
      openDoc: null,
      homeEditorOpen: false,
      acknowledgementsOpen: false,
      rootTitle: "Notesage",
      homeEditorTitle: "Edit Home",
      acknowledgementsTitle: "Acknowledgements",
      knowledgeTitle: "Knowledge",
      knowledgeOpen: false,
      knowledgeTopic: null,
    });
    expect(screens.map((s) => s.id)).toEqual([HOME_KEY, ""]);
    expect(HOME_KEY.startsWith("/")).toBe(true);
  });

  // The bug Peter hit on build 79: Back from Acknowledgements reopened it
  // immediately. The pop handler cleared `openDoc` and `homeEditorOpen` by
  // hand and knew nothing about the third flag, so it stayed set, the
  // reconcile re-derived a stack that still contained the screen, and pushed
  // it straight back. A loop you cannot leave.
  it("a pop back to Home shuts the acknowledgements screen", () => {
    const screens = deriveNavStack({ ...base, acknowledgementsOpen: true });
    // `screenId` is the screen REVEALED by the pop, not the one dismissed —
    // so this arrives as a pop to Home, with nothing in the id naming what
    // went away.
    expect(storeStateForScreen(screens, HOME_KEY)?.closesAcknowledgements).toBe(true);
  });

  it("staying on the acknowledgements screen does not shut it", () => {
    const screens = deriveNavStack({ ...base, acknowledgementsOpen: true });
    expect(
      storeStateForScreen(screens, ACKNOWLEDGEMENTS_KEY)?.closesAcknowledgements,
    ).toBe(false);
  });

  // The same rule for the Home editor, which had the same shape and was only
  // correct because the handler happened to name it.
  it("a pop back to Home shuts the Home editor", () => {
    const screens = deriveNavStack({ ...base, homeEditorOpen: true });
    expect(storeStateForScreen(screens, HOME_KEY)?.closesHomeEditor).toBe(true);
    expect(storeStateForScreen(screens, HOME_EDITOR_KEY)?.closesHomeEditor).toBe(false);
  });

  it("does not count acknowledgements as a folder level", () => {
    // It is excluded from the folder filter for the same reason the Home
    // editor is: counting it would tell the web layer it is one folder deeper
    // than it is, and every depth-dependent behaviour downstream would follow.
    const screens = deriveNavStack({ ...base, acknowledgementsOpen: true });
    expect(storeStateForScreen(screens, ACKNOWLEDGEMENTS_KEY)?.folderDepth).toBe(0);
  });

  it("counts All Folders as a folder level, and Home as none", () => {
    const screens = deriveNavStack({
      folderStack: [{ relPath: "", name: "All Folders" }],
      docStack: [],
      openDoc: null,
      homeEditorOpen: false,
      acknowledgementsOpen: false,
      rootTitle: "Notesage",
      homeEditorTitle: "Edit Home",
      acknowledgementsTitle: "Acknowledgements",
      knowledgeTitle: "Knowledge",
      knowledgeOpen: false,
      knowledgeTopic: null,
    });
    expect(storeStateForScreen(screens, HOME_KEY)?.folderDepth).toBe(0);
    expect(storeStateForScreen(screens, "")?.folderDepth).toBe(1);
  });
});


describe("Knowledge, and what nests inside it", () => {
  const topic = knowledgeTopicScreenId("Solar power");
  const doc = { relPath: "Inbox/sun.html", name: "sun.html", title: "The sun" };

  it("is pushed from Home, with a topic above it and a document above that", () => {
    expect(deriveNavStack({ ...base, knowledgeOpen: true })).toEqual([
      { id: HOME_KEY, title: "Notesage" },
      { id: KNOWLEDGE_KEY, title: "Knowledge" },
    ]);
    expect(deriveNavStack({ ...base, knowledgeOpen: true, knowledgeTopic: "Solar power", openDoc: doc })).toEqual([
      { id: HOME_KEY, title: "Notesage" },
      { id: KNOWLEDGE_KEY, title: "Knowledge" },
      { id: topic, title: "Solar power" },
      { id: documentScreenId(doc.relPath), title: "The sun" },
    ]);
  });

  it("takes the place of the folder trail rather than sitting on it", () => {
    const screens = deriveNavStack({ ...base, knowledgeOpen: true, folderStack: [folder("Inbox")] });
    expect(screens.map((s) => s.id)).toEqual([HOME_KEY, KNOWLEDGE_KEY]);
  });

  it("goes from one topic to another as one pop and one push", () => {
    const from = deriveNavStack({ ...base, knowledgeOpen: true, knowledgeTopic: "Solar power" });
    const to = deriveNavStack({ ...base, knowledgeOpen: true, knowledgeTopic: "Wind power" });
    expect(diffNavStack(from, to)).toEqual({
      pops: 1,
      pushes: [{ id: knowledgeTopicScreenId("Wind power"), title: "Wind power" }],
    });
  });

  it("keeps a topic named like a screen apart from that screen", () => {
    // No name can produce the list's own id: the name is behind a second slash.
    expect(knowledgeTopicScreenId("")).not.toBe(KNOWLEDGE_KEY);
    expect(knowledgeTopicScreenId("home")).not.toBe(HOME_KEY);
  });

  const full = deriveNavStack({ ...base, knowledgeOpen: true, knowledgeTopic: "Solar power", openDoc: doc });

  it("returns from a document to the topic it was opened from", () => {
    expect(storeStateForScreen(full, topic)).toMatchObject({
      closesDoc: true,
      closesKnowledge: false,
      closesKnowledgeTopic: false,
      folderDepth: 0,
    });
  });

  it("returns from a topic to the list, and from the list to Home", () => {
    expect(storeStateForScreen(full, KNOWLEDGE_KEY)).toMatchObject({
      closesDoc: true,
      closesKnowledge: false,
      closesKnowledgeTopic: true,
      folderDepth: 0,
    });
    expect(storeStateForScreen(full, HOME_KEY)).toMatchObject({
      closesDoc: true,
      closesKnowledge: true,
      closesKnowledgeTopic: true,
      folderDepth: 0,
    });
  });

  it("does not count its screens as folder levels", () => {
    const linked = deriveNavStack({
      ...base,
      knowledgeOpen: true,
      knowledgeTopic: "Solar power",
      docStack: [doc],
      openDoc: { relPath: "Notes/wind.md", name: "wind.md" },
    });
    expect(storeStateForScreen(linked, documentScreenId(doc.relPath))).toMatchObject({
      folderDepth: 0,
      docTrail: 0,
      closesDoc: false,
      closesKnowledge: false,
      closesKnowledgeTopic: false,
    });
  });

  it("says nothing is to be shut in Knowledge when it was never open", () => {
    const plain = deriveNavStack({ ...base, folderStack: [folder("Inbox")] });
    // Both are true and harmless: the hook only acts on them when the store
    // has Knowledge open.
    expect(storeStateForScreen(plain, "Inbox")).toMatchObject({ folderDepth: 1, closesKnowledge: true });
  });
});
