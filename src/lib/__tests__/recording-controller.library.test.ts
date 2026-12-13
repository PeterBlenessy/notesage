// @vitest-environment jsdom
import "@/test/tauri-mock";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { useMobileStore } from "@/stores/mobile-store";
import { setNativeChromeAnswer } from "@/components/mobile/useNativeChrome";
import { renderHook } from "@testing-library/react";
import { resetChromeStatus, useChromeStatus } from "@/components/mobile/chrome-status";
import { resetActionReporting } from "@/lib/mobile-action-report";
import {
  DISCARD_UNDER_SECS,
  LIBRARY_CHANGED_EVENT,
  offerRecoveryNatively,
  recoverRecording,
  startRecording,
  startRecordingEvents,
  stopRecording,
} from "@/lib/recording-controller";

/**
 * The bug (v0.66.0, device): a recording was stopped and did not appear in
 * the Recordings list until something else forced a reload.
 *
 * Every other change to the library is made by an action that reloads the
 * listing itself. A recording is finalised natively and stopped from an
 * island that has no listing — so nothing announced it. These tests pin the
 * announcement to the controller, for every way a recording can end.
 */

const SAVED = "Recordings/Recording 2026-11-28 10-00-00";

describe("a finished recording is announced to the library", () => {
  let announced: string[];
  let stopEvents: () => void;
  const onChanged = (event: Event) => announced.push((event as CustomEvent<{ relPath: string }>).detail.relPath);

  beforeEach(() => {
    useMobileStore.getState().reset();
    setNativeChromeAnswer();
    announced = [];
    window.addEventListener(LIBRARY_CHANGED_EVENT, onChanged);
    stopEvents = startRecordingEvents();
  });
  afterEach(() => {
    window.removeEventListener(LIBRARY_CHANGED_EVENT, onChanged);
    stopEvents();
    resetActionReporting();
    setNativeChromeAnswer();
  });

  const recordingFor = (secs: number) =>
    useMobileStore.getState().setRecording({ status: "recording", elapsedSecs: secs });

  it("a stop that saves says so — whichever screen the stop came from", async () => {
    setMockInvokeHandler("ios_recording_stop", () => ({ relPath: SAVED, manifest: "{}" }));
    recordingFor(90);
    // No options at all: this is exactly how the Reader's island calls it.
    expect(await stopRecording()).toBe(SAVED);
    expect(announced).toEqual([SAVED]);
  });

  it("a slip of the finger that is DISCARDED announces nothing — nothing reached the library", async () => {
    setMockInvokeHandler("ios_recording_stop", () => ({ relPath: null, manifest: null }));
    recordingFor(DISCARD_UNDER_SECS - 1);
    expect(await stopRecording({ confirmDiscard: async () => true })).toBeNull();
    expect(announced).toEqual([]);
  });

  it("a short recording the user chose to KEEP is announced like any other", async () => {
    setMockInvokeHandler("ios_recording_stop", () => ({ relPath: SAVED, manifest: "{}" }));
    recordingFor(2);
    expect(await stopRecording({ confirmDiscard: async () => false })).toBe(SAVED);
    expect(announced).toEqual([SAVED]);
  });

  it("keeping a recording a force-quit interrupted announces it; discarding it does not", async () => {
    setMockInvokeHandler("ios_recording_recover", (args) =>
      (args as { action: string }).action === "keep" ? SAVED : null,
    );
    useMobileStore.getState().setRecording({ orphan: { dir: "ABC", readable: true } });
    expect(await recoverRecording("keep")).toBe(SAVED);
    expect(announced).toEqual([SAVED]);

    useMobileStore.getState().setRecording({ orphan: { dir: "DEF", readable: true } });
    expect(await recoverRecording("discard")).toBeNull();
    expect(announced).toEqual([SAVED]);
  });

  it("a failed stop announces nothing, and offers the audio back instead of losing it", async () => {
    setMockInvokeHandler("ios_recording_stop", () => {
      throw new Error("the library is not reachable");
    });
    // The finalise failed, so the audio is still in its staging folder.
    setMockInvokeHandler("ios_recording_state", () => ({
      status: "idle",
      elapsedSecs: 0,
      level: 0,
      interrupted: false,
      micPermission: "granted",
      orphan: { dir: "ABC", readable: true, durationSecs: 90 },
    }));
    recordingFor(90);
    expect(await stopRecording()).toBeNull();
    expect(announced).toEqual([]);
    await vi.waitFor(() => expect(useMobileStore.getState().recording.orphan).toMatchObject({ dir: "ABC" }));
  });

  it("a recording the SYSTEM stopped is offered for recovery at once, not at the next launch", async () => {
    // A media-services reset: the native recorder stops itself and emits
    // `finished`. Nothing was finalised — the audio is an orphan now.
    setMockInvokeHandler("ios_recording_state", () => ({
      status: "idle",
      elapsedSecs: 0,
      level: 0,
      interrupted: false,
      micPermission: "granted",
      orphan: { dir: "XYZ", readable: true, durationSecs: 300 },
    }));
    recordingFor(300);
    window.dispatchEvent(
      new CustomEvent("notesage:recording", {
        detail: { event: "finished", reason: "mediaServicesReset", stagedDir: "XYZ" },
      }),
    );
    expect(useMobileStore.getState().recording.status).toBe("idle");
    await vi.waitFor(() => expect(useMobileStore.getState().recording.orphan).toMatchObject({ dir: "XYZ" }));
    expect(announced).toEqual([]);
  });
});

describe("the outcome is said where it can be seen", () => {
  beforeEach(() => {
    useMobileStore.getState().reset();
    resetActionReporting();
    resetChromeStatus();
  });
  afterEach(() => {
    setNativeChromeAnswer();
    resetActionReporting();
    resetChromeStatus();
  });

  it("with native chrome: the status line, which draws above a native folder screen — not a toast behind it", async () => {
    const { toast } = await import("sonner");
    vi.mocked(toast.success).mockClear();
    setNativeChromeAnswer(true);
    setMockInvokeHandler("ios_recording_stop", () => ({ relPath: SAVED, manifest: "{}" }));
    useMobileStore.getState().setRecording({ status: "recording", elapsedSecs: 90 });
    await stopRecording();
    expect(renderHook(() => useChromeStatus()).result.current).toEqual({ label: "Saved to Recordings", busy: false });
    expect(vi.mocked(toast.success)).not.toHaveBeenCalled();
  });

  it("without it: the toast, which is the only chrome there is", async () => {
    const { toast } = await import("sonner");
    vi.mocked(toast.success).mockClear();
    setNativeChromeAnswer(false);
    setMockInvokeHandler("ios_recording_stop", () => ({ relPath: SAVED, manifest: "{}" }));
    useMobileStore.getState().setRecording({ status: "recording", elapsedSecs: 90 });
    await stopRecording();
    expect(vi.mocked(toast.success)).toHaveBeenCalledWith("Saved to Recordings");
  });

  it("a failure to start is shown as a native sheet when there is one", async () => {
    const { toast } = await import("sonner");
    vi.mocked(toast.error).mockClear();
    const sheets: Array<string | null> = [];
    setMockInvokeHandler("ios_context_menu", (args) => {
      sheets.push((args as { title: string | null }).title);
      return null;
    });
    setMockInvokeHandler("ios_recording_start", () => {
      throw new Error("low-disk-space");
    });
    await startRecording();
    expect(sheets).toEqual(["Not enough free space to record."]);
    expect(vi.mocked(toast.error)).not.toHaveBeenCalled();
  });
});

describe("recovering an interrupted recording is asked natively", () => {
  beforeEach(() => {
    useMobileStore.getState().reset();
    setNativeChromeAnswer();
  });

  it("asks with a native sheet and acts on the answer", async () => {
    const asked: Array<{ title: string; items: Array<{ id: string; destructive?: boolean }> }> = [];
    setMockInvokeHandler("ios_context_menu", (args) => {
      asked.push(args as (typeof asked)[number]);
      return "keep";
    });
    let recovered: string | null = null;
    setMockInvokeHandler("ios_recording_recover", (args) => {
      recovered = (args as { action: string }).action;
      return SAVED;
    });
    useMobileStore.getState().setRecording({ orphan: { dir: "ABC", readable: true } });
    expect(await offerRecoveryNatively()).toBe(true);
    expect(asked).toHaveLength(1);
    expect(asked[0].title).toContain("A recording was interrupted");
    expect(asked[0].items.map((i) => i.id)).toEqual(["keep", "discard"]);
    expect(asked[0].items[1].destructive).toBe(true);
    expect(recovered).toBe("keep");
    expect(useMobileStore.getState().recording.orphan).toBeNull();
  });

  it("offers only Discard for audio that can no longer be opened", async () => {
    let items: string[] = [];
    setMockInvokeHandler("ios_context_menu", (args) => {
      items = (args as { items: Array<{ id: string }> }).items.map((i) => i.id);
      return "discard";
    });
    setMockInvokeHandler("ios_recording_recover", () => null);
    useMobileStore.getState().setRecording({ orphan: { dir: "ABC", readable: false } });
    await offerRecoveryNatively();
    expect(items).toEqual(["discard"]);
  });

  it("a sheet dismissed without an answer decides nothing", async () => {
    let recoverCalls = 0;
    setMockInvokeHandler("ios_context_menu", () => null);
    setMockInvokeHandler("ios_recording_recover", () => {
      recoverCalls += 1;
      return null;
    });
    useMobileStore.getState().setRecording({ orphan: { dir: "ABC", readable: true } });
    expect(await offerRecoveryNatively()).toBe(true);
    // Neither kept nor discarded: the audio stays in its staging folder and
    // the question comes back at the next launch.
    expect(recoverCalls).toBe(0);
    expect(useMobileStore.getState().recording.orphan).toBeNull();
  });

  it("answers false with no native layer, so the web sheet asks instead", async () => {
    // No `ios_context_menu` handler: the invoke rejects, as it does off iOS.
    useMobileStore.getState().setRecording({ orphan: { dir: "ABC", readable: true } });
    expect(await offerRecoveryNatively()).toBe(false);
    expect(useMobileStore.getState().recording.orphan).toMatchObject({ dir: "ABC" });
  });
});
