// @vitest-environment jsdom
//
// The player over a document: a transcript, a copy saved from one, or any
// document while a recording is loaded in the player.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, renderWithProviders, screen, waitFor } from "@/test/component-harness";
import { RECORDINGS_DIR, addBundle, installFakeDisk, type FakeDisk } from "@/test/fake-recordings-disk";
import { installFakeAudio, type FakeAudio } from "@/test/fake-audio";
import { RecordingDocumentBar } from "@/components/recordings/RecordingDocumentBar";
import { useEditorStore, type Tab } from "@/stores/editor-store";
import { resetRecordingPlayerForTests, useRecordingPlayerStore } from "@/stores/recording-player-store";
import { useRecordingsStore } from "@/stores/recordings-store";
import { useSettingsStore } from "@/stores/settings-store";

for (const m of ["hasPointerCapture", "releasePointerCapture", "setPointerCapture", "scrollIntoView"] as const) {
  if (!(m in HTMLElement.prototype)) {
    Object.defineProperty(HTMLElement.prototype, m, { configurable: true, value: vi.fn(() => false) });
  }
}
if (!("ResizeObserver" in window)) {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (window as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver = ResizeObserverStub;
}

const NAME = "Recording 2026-09-05 14-02-11";
let disk: FakeDisk;
let audio: () => FakeAudio;
let dir: string;

function openDocument(filePath: string, frontmatter: Tab["frontmatter"]) {
  const tab = {
    id: "doc-1",
    filePath,
    fileName: filePath.slice(filePath.lastIndexOf("/") + 1),
    isDirty: false,
    content: "",
    frontmatter,
    fileType: "markdown",
  } as Tab;
  act(() => useEditorStore.setState({ openDocuments: [tab], activeTabId: tab.id }));
}

beforeEach(() => {
  vi.clearAllMocks();
  disk = installFakeDisk();
  resetRecordingPlayerForTests();
  audio = installFakeAudio();
  useEditorStore.setState({ openDocuments: [], activeTabId: null });
  useRecordingsStore.setState({ open: false, detailDir: null, dir: RECORDINGS_DIR, bundles: [], loading: false });
  useSettingsStore.setState({ notesRootPath: "~/Notesage", homeDir: "/Users/peter", icloudNotesagePath: null });
  dir = addBundle(disk, NAME, { manifest: { title: "Weekly sync", durationSecs: 90 } });
});
afterEach(() => {
  resetRecordingPlayerForTests();
  vi.unstubAllGlobals();
});

describe("RecordingDocumentBar", () => {
  it("is not there for an ordinary document", async () => {
    renderWithProviders(<RecordingDocumentBar />);
    openDocument("/Users/peter/Notesage/Notes.md", { title: "Notes" });
    await Promise.resolve();
    expect(screen.queryByTestId("recording-document-bar")).toBeNull();
    expect(disk.count("list_directory")).toBe(0);
  });

  it("puts the player over a document saved from a recording, and plays it", async () => {
    renderWithProviders(<RecordingDocumentBar />);
    openDocument("/Users/peter/Work/Alpha/Weekly sync.md", { recording: `Recordings/${NAME}` });
    const bar = await screen.findByTestId("recording-document-bar");
    expect(bar.textContent).toContain("Weekly sync");
    // Part of the document: nothing to close.
    expect(screen.queryByTestId("recording-document-bar-close")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Play: Weekly sync" }));
    expect(audio().src).toContain(encodeURIComponent(`${dir}/audio.m4a`));
    expect(useRecordingPlayerStore.getState().playing).toBe(true);
  });

  it("puts the player over the recording's own transcript note", async () => {
    disk.files.set(`${dir}/Weekly sync.md`, "# Weekly sync\n");
    renderWithProviders(<RecordingDocumentBar />);
    openDocument(`${dir}/Weekly sync.md`, { type: "meeting-transcript" });
    expect(await screen.findByTestId("recording-document-bar")).toBeTruthy();
  });

  it("its name leads back to the recording's page", async () => {
    renderWithProviders(<RecordingDocumentBar />);
    openDocument("/Users/peter/Work/Alpha/Weekly sync.md", { recording: `Recordings/${NAME}` });
    fireEvent.click(await screen.findByTestId("recording-document-bar-open"));
    expect(useRecordingsStore.getState().open).toBe(true);
    expect(useRecordingsStore.getState().detailDir).toBe(dir);
  });

  it("follows a recording that is loaded in the player to any other document, and can be closed", async () => {
    renderWithProviders(<RecordingDocumentBar />);
    openDocument("/Users/peter/Notesage/Notes.md", { title: "Notes" });
    act(() =>
      useRecordingPlayerStore
        .getState()
        .toggle({ dir, audioPath: `${dir}/audio.m4a`, title: "Weekly sync", durationSecs: 90 }),
    );
    expect(await screen.findByTestId("recording-document-bar")).toBeTruthy();

    fireEvent.click(screen.getByTestId("recording-document-bar-close"));
    expect(useRecordingPlayerStore.getState().current).toBeNull();
    await waitFor(() => expect(screen.queryByTestId("recording-document-bar")).toBeNull());
  });

  it("goes away when the document's recording is gone", async () => {
    renderWithProviders(<RecordingDocumentBar />);
    openDocument("/Users/peter/Work/Alpha/Old.md", { recording: "Recordings/Recording 2020-01-01 00-00-00" });
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.queryByTestId("recording-document-bar")).toBeNull();
  });
});
