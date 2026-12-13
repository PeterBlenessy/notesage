// @vitest-environment jsdom
import "@/test/tauri-mock";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderWithProviders, screen, waitFor, fireEvent, setMockInvokeHandler } from "@/test/component-harness";
import { act } from "@testing-library/react";
import { useMobileStore } from "@/stores/mobile-store";
import { startAudioEvents } from "@/lib/audio-controller";
import { AUDIO_CURRENT_ATTR } from "@/components/mobile/transcript-audio";
import { setNativeChromeAnswer } from "@/components/mobile/useNativeChrome";
import { Reader } from "@/components/mobile/Reader";

vi.mock("@/components/editor/viewers/PdfViewer", () => ({
  PdfViewer: () => <div>pdf-viewer</div>,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: () => Promise.resolve(),
}));

/**
 * Listening to a recording while reading its transcript.
 *
 * A transcript is an ordinary markdown note that happens to sit in a
 * recording's folder beside the audio. The Reader finds that out by listing
 * the folder, and then offers Play, the app's one audio transport, and a
 * transcript whose paragraphs can be tapped.
 */

const BUNDLE = "Recordings/Standup";
const TRANSCRIPT = `${BUNDLE}/Standup.md`;
const AUDIO = `${BUNDLE}/audio.m4a`;

const TRANSCRIPT_HTML = [
  "<h1>Standup</h1>",
  "<p><strong>Peter</strong> [00:00:00] Shall we start?</p>",
  "<p><strong>Anna</strong> [00:00:05] Yes. The release went out on Friday.</p>",
  "<p><strong>Peter</strong> [00:01:15] And the phone build?</p>",
].join("\n");

interface CapturedSpec {
  topRight?: { id: string; menu?: Array<{ id: string; title: string }> };
  bottomRight?: { id: string; icon: string };
  bottomAudio?: { playing: boolean; loading?: boolean; status?: string; rate: string };
  bottomCenter?: unknown;
  search?: unknown;
}

let audioCalls: Array<[string, Record<string, unknown> | undefined]>;

function mockLibrary(): void {
  setMockInvokeHandler("ios_stat_file", () => ({ sizeBytes: 100 }));
  setMockInvokeHandler("ios_read_file", (args) => {
    const rel = (args as { relPath: string }).relPath;
    if (rel.endsWith(".md")) return "# Standup\n\n**Peter** [00:00:00] Shall we start?";
    throw new Error("not found");
  });
  setMockInvokeHandler("render_markdown_fragment", () => TRANSCRIPT_HTML);
  setMockInvokeHandler("ios_list_directory", (args) => {
    const rel = (args as { relPath: string }).relPath;
    const names = rel === BUNDLE ? ["audio.m4a", "Standup.md", "segments.json"] : ["a.md", "b.md"];
    return names.map((name) => ({ name, path: `${rel}/${name}`, is_directory: false, hidden: false }));
  });
  for (const command of ["ios_audio_play", "ios_audio_pause", "ios_audio_resume", "ios_audio_seek", "ios_audio_stop"]) {
    setMockInvokeHandler(command, (args) => {
      audioCalls.push([command, args]);
      return null;
    });
  }
}

function captureChrome(): () => CapturedSpec {
  let captured: CapturedSpec = {};
  setMockInvokeHandler("ios_set_chrome", (args) => {
    captured = (args as { spec: CapturedSpec }).spec;
    return null;
  });
  return () => captured;
}

const open = (relPath: string) =>
  useMobileStore.setState({ openDoc: { relPath, name: relPath.split("/").pop() ?? relPath } });

const emit = (event: string, patch: Record<string, unknown> = {}) =>
  act(() => {
    window.dispatchEvent(
      new CustomEvent("notesage:audio", {
        detail: { event, relPath: AUDIO, positionSecs: 0, durationSecs: 600, rate: 1, playing: true, ...patch },
      }),
    );
  });

describe("the Reader on a recording's transcript", () => {
  let stopEvents: () => void;

  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    useMobileStore.getState().reset();
    useMobileStore.setState({ grantState: "granted", libraryName: "Notesage", audioRate: 1 });
    setNativeChromeAnswer();
    audioCalls = [];
    mockLibrary();
    stopEvents = startAudioEvents();
    return () => {
      stopEvents();
      setNativeChromeAnswer();
    };
  });

  it("offers Play on the transcript, natively: a floating button and a menu row", async () => {
    const spec = captureChrome();
    open(TRANSCRIPT);
    renderWithProviders(<Reader />);
    expect(await screen.findByText(/Shall we start/)).toBeTruthy();
    await waitFor(() => expect(spec().bottomRight).toEqual({ id: "play-recording", icon: "play.fill" }));
    expect(spec().topRight?.menu?.map((m) => m.id)).toContain("play-recording");
    expect(spec().bottomAudio).toBeUndefined();
  });

  it("does not offer it on an ordinary note", async () => {
    const spec = captureChrome();
    open("Notes/a.md");
    renderWithProviders(<Reader />);
    expect(await screen.findByText(/Shall we start/)).toBeTruthy();
    // Give the folder listing its turn before concluding nothing was offered.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(spec().bottomRight).toBeUndefined();
    expect(spec().topRight?.menu?.map((m) => m.id)).not.toContain("play-recording");
  });

  it("Play starts the recording's audio, and the transport takes the button's place", async () => {
    const spec = captureChrome();
    open(TRANSCRIPT);
    renderWithProviders(<Reader />);
    await waitFor(() => expect(spec().bottomRight?.id).toBe("play-recording"));

    act(() => {
      window.dispatchEvent(new CustomEvent("notesage:chrome", { detail: { id: "play-recording" } }));
    });
    await waitFor(() => expect(audioCalls.map((c) => c[0])).toEqual(["ios_audio_play"]));
    expect(audioCalls[0][1]).toMatchObject({ relPath: AUDIO, title: "Standup", startSecs: 0, rate: 1 });
    // Started under the recording's folder, so its row in the list wears the ring.
    expect(useMobileStore.getState().audio).toMatchObject({ relPath: AUDIO, rowRelPath: BUNDLE });

    // Opening: the island says so, and the play button has made room for it.
    await waitFor(() => expect(spec().bottomAudio).toMatchObject({ loading: true, status: "Opening…" }));
    expect(spec().bottomRight).toBeUndefined();

    emit("downloading", { playing: false });
    await waitFor(() => expect(spec().bottomAudio).toMatchObject({ loading: true, status: "Downloading from iCloud…" }));

    emit("playing");
    await waitFor(() => expect(spec().bottomAudio).toMatchObject({ playing: true, loading: false, rate: "1×" }));
    // Find-in-document stays: the column stacks it under the transport.
    expect(spec().search).toBeDefined();
  });

  it("marks the paragraph being heard, and a tap on a paragraph seeks to it", async () => {
    captureChrome();
    open(TRANSCRIPT);
    renderWithProviders(<Reader />);
    const anna = await screen.findByText(/The release went out on Friday/);
    // Not playing: a tap is just a tap.
    fireEvent.click(anna);
    expect(audioCalls).toEqual([]);

    await waitFor(() => expect(useMobileStore.getState().audio).toBeNull());
    act(() => {
      useMobileStore.getState().setAudio({
        relPath: AUDIO,
        rowRelPath: BUNDLE,
        title: "Standup",
        status: "ready",
        playing: true,
        positionSecs: 6,
        durationSecs: 600,
        rate: 1,
      });
    });
    await waitFor(() => expect(anna.closest("p")?.hasAttribute(AUDIO_CURRENT_ATTR)).toBe(true));

    fireEvent.click(screen.getByText(/And the phone build/));
    expect(audioCalls).toEqual([["ios_audio_seek", { position: 75 }]]);
    emit("tick", { positionSecs: 75 });
    await waitFor(() =>
      expect(screen.getByText(/And the phone build/).closest("p")?.hasAttribute(AUDIO_CURRENT_ATTR)).toBe(true),
    );
    expect(anna.closest("p")?.hasAttribute(AUDIO_CURRENT_ATTR)).toBe(false);
  });

  it("keeps a recording started elsewhere on screen while another note is read", async () => {
    const spec = captureChrome();
    useMobileStore.getState().setAudio({
      relPath: "Recordings/Other/audio.m4a",
      rowRelPath: "Recordings/Other",
      title: "Other",
      status: "ready",
      playing: true,
      positionSecs: 40,
      durationSecs: 900,
      rate: 1.5,
    });
    open("Notes/a.md");
    renderWithProviders(<Reader />);
    expect(await screen.findByText(/Shall we start/)).toBeTruthy();
    await waitFor(() => expect(spec().bottomAudio).toMatchObject({ playing: true, rate: "1.5×" }));
    // Its buttons work from here too.
    act(() => {
      window.dispatchEvent(new CustomEvent("notesage:chrome", { detail: { id: "audio-toggle" } }));
    });
    await waitFor(() => expect(audioCalls.map((c) => c[0])).toEqual(["ios_audio_pause"]));
  });

  it("gives the recorder the slot: no Play button and no audio transport while recording", async () => {
    const spec = captureChrome();
    useMobileStore.getState().setRecording({ status: "recording", elapsedSecs: 30 });
    open(TRANSCRIPT);
    renderWithProviders(<Reader />);
    expect(await screen.findByText(/Shall we start/)).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(spec().bottomRight).toBeUndefined();
  });

  it("web fallback: a Play button, then a transport with a scrubber and labelled controls", async () => {
    // No `ios_set_chrome` handler here: the invoke rejects, as it does on a
    // build with no native chrome, and the Reader draws its own islands.
    setMockInvokeHandler("ios_set_chrome", () => {
      throw new Error("ios_set_chrome is only available on iOS");
    });
    open(TRANSCRIPT);
    renderWithProviders(<Reader />);
    fireEvent.click(await screen.findByRole("button", { name: "Play recording" }));
    await waitFor(() => expect(audioCalls.map((c) => c[0])).toEqual(["ios_audio_play"]));
    expect(await screen.findByRole("status")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Play recording" })).toBeNull();

    emit("playing", { positionSecs: 62 });
    const group = await screen.findByRole("group", { name: "Recording playback" });
    expect(group).toBeTruthy();
    const scrubber = screen.getByRole("slider", { name: "Position" }) as HTMLInputElement;
    expect(scrubber.value).toBe("62");
    expect(scrubber.getAttribute("aria-valuetext")).toBe("01:02 of 10:00");
    for (const name of ["Pause", "Back 15 seconds", "Forward 15 seconds", "Playback speed, 1×", "Close player"]) {
      expect(screen.getByRole("button", { name }), name).toBeTruthy();
    }
    fireEvent.change(scrubber, { target: { value: "300" } });
    await waitFor(() => expect(audioCalls[audioCalls.length - 1]).toEqual(["ios_audio_seek", { position: 300 }]));
    fireEvent.click(screen.getByRole("button", { name: "Close player" }));
    await waitFor(() => expect(useMobileStore.getState().audio).toBeNull());
    // Stopping is not finishing: the place is kept.
    expect(useMobileStore.getState().audioPositions[AUDIO]).toBe(300);
  });
});
