// @vitest-environment jsdom
import "@/test/tauri-mock";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test/component-harness";
import { ListenButton } from "@/components/mobile/ListenButton";
import { FileRow } from "@/components/mobile/FileRow";
import type { EntryActionContext } from "@/lib/mobile-entry-actions";
import { useMobileStore, type AudioSession } from "@/stores/mobile-store";

const toggleSpeech = vi.fn();
const toggleAudio = vi.fn();
vi.mock("@/lib/speech-controller", () => ({
  toggleSpeech: (...args: unknown[]) => toggleSpeech(...args),
}));
vi.mock("@/lib/audio-controller", () => ({
  toggleAudio: (...args: unknown[]) => toggleAudio(...args),
}));

const recording = { path: "Recordings/Standup", name: "Standup", is_directory: true };
const audioFile = { path: "Notes/memo.m4a", name: "memo.m4a", is_directory: false };

const session = (patch: Partial<AudioSession> = {}): AudioSession => ({
  relPath: "Recordings/Standup/audio.m4a",
  rowRelPath: "Recordings/Standup",
  title: "Standup",
  status: "ready",
  playing: true,
  positionSecs: 150,
  durationSecs: 600,
  rate: 1,
  ...patch,
});

describe("the row's disc on a recording — Play, not Listen", () => {
  beforeEach(() => {
    toggleSpeech.mockReset();
    toggleAudio.mockReset();
    useMobileStore.getState().reset();
  });

  it("idle: says Play, and a tap goes to the AUDIO controller", () => {
    renderWithProviders(<ListenButton entry={recording} size="row" />);
    const button = screen.getByRole("button", { name: "Play" });
    expect(button.getAttribute("data-state")).toBe("idle");
    expect(button.getAttribute("data-mode")).toBe("audio");
    expect(screen.queryByTestId("listen-ring")).toBeNull();
    fireEvent.click(button);
    expect(toggleAudio).toHaveBeenCalledWith(recording);
    expect(toggleSpeech).not.toHaveBeenCalled();
  });

  it("an audio file gets the same control", () => {
    renderWithProviders(<ListenButton entry={audioFile} size="row" />);
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(toggleAudio).toHaveBeenCalledWith(audioFile);
  });

  it("playing: Pause, with the ring filled to how far through the recording is", () => {
    useMobileStore.setState({ audio: session() });
    renderWithProviders(<ListenButton entry={recording} size="row" />);
    const button = screen.getByRole("button", { name: "Pause" });
    expect(button.getAttribute("data-state")).toBe("playing");
    const ring = screen.getByTestId("listen-ring");
    const dash = Number(ring.getAttribute("stroke-dasharray"));
    const offset = Number(ring.getAttribute("stroke-dashoffset"));
    expect(offset / dash).toBeCloseTo(1 - 150 / 600, 5);
  });

  it("paused: Play, ring kept — and the audio file's own row shows the same recording", () => {
    useMobileStore.setState({ audio: session({ playing: false }) });
    const { unmount } = renderWithProviders(<ListenButton entry={recording} size="row" />);
    expect(screen.getByRole("button", { name: "Play" }).getAttribute("data-state")).toBe("paused");
    unmount();
    renderWithProviders(
      <ListenButton entry={{ path: "Recordings/Standup/audio.m4a", name: "audio.m4a" }} size="row" />,
    );
    expect(screen.getByRole("button", { name: "Play" }).getAttribute("data-state")).toBe("paused");
    expect(screen.getByTestId("listen-ring")).toBeTruthy();
  });

  it("another recording's session leaves this row idle, and read-aloud never lights it", () => {
    useMobileStore.setState({
      audio: session({ relPath: "Recordings/Other/audio.m4a", rowRelPath: "Recordings/Other" }),
      speech: { relPath: recording.path, title: "x", playing: true, index: 1, total: 4, rate: 1, language: "en" },
    });
    renderWithProviders(<ListenButton entry={recording} size="row" />);
    expect(screen.getByRole("button", { name: "Play" }).getAttribute("data-state")).toBe("idle");
  });

  it("is disabled while a recording runs, and says why", () => {
    useMobileStore.getState().setRecording({ status: "recording" });
    renderWithProviders(<ListenButton entry={recording} size="row" />);
    const button = screen.getByRole("button", { name: "Recording in progress" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });
});

describe("which rows carry it", () => {
  const actionContext = {} as EntryActionContext;
  const row = (entry: { name: string; path: string; is_directory: boolean }) =>
    renderWithProviders(
      <FileRow entry={{ ...entry, hidden: false }} onActivate={() => {}} actionContext={actionContext} />,
    );

  beforeEach(() => {
    useMobileStore.getState().reset();
  });

  it("a recording in Recordings/ and an audio file do; a note keeps Listen; an ordinary folder has neither", () => {
    const first = row(recording);
    expect(screen.getByTestId("row-listen").getAttribute("data-mode")).toBe("audio");
    first.unmount();
    const second = row(audioFile);
    expect(screen.getByTestId("row-listen").getAttribute("data-mode")).toBe("audio");
    second.unmount();
    const third = row({ name: "a.md", path: "Notes/a.md", is_directory: false });
    expect(screen.getByTestId("row-listen").getAttribute("data-mode")).toBe("speech");
    third.unmount();
    row({ name: "Projects", path: "Work/Projects", is_directory: true });
    expect(screen.queryByTestId("row-listen")).toBeNull();
  });
});
