// @vitest-environment jsdom
import "@/test/tauri-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, renderWithProviders, screen, waitFor } from "@/test/component-harness";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { MeaningSearch } from "@/components/knowledge/MeaningSearch";
import { useKnowledgeMeaningStore } from "@/stores/knowledge-meaning-store";
import type { MeaningStatus } from "@/lib/knowledge/types";

const MODEL = {
  id: "test-model", name: "Test model", sizeBytes: 120_000_000, licence: "Apache-2.0", source: "https://example.org/model",
};

function status(overrides: Partial<MeaningStatus> = {}): MeaningStatus {
  return { model: MODEL, installed: false, downloading: false, preparing: false, prepared: 0, total: 0, ...overrides };
}

describe("MeaningSearch", () => {
  let current: MeaningStatus;
  const invoked: string[] = [];

  beforeEach(() => {
    invoked.length = 0;
    current = status();
    useKnowledgeMeaningStore.setState({ status: null, download: null, error: null, removing: false });
    setMockInvokeHandler("knowledge_meaning_status", () => current);
  });

  const line = () => screen.getByTestId("knowledge-meaning-line").textContent;

  it("shows nothing until the backend has said where things stand", () => {
    setMockInvokeHandler("knowledge_meaning_status", () => {
      throw new Error("knowledge:not-ready");
    });
    renderWithProviders(<MeaningSearch />);
    expect(screen.queryByTestId("knowledge-meaning")).toBeNull();
  });

  it("offers the model with its size, where it comes from and its licence", async () => {
    renderWithProviders(<MeaningSearch />);
    const block = await screen.findByTestId("knowledge-meaning");
    expect(block.getAttribute("data-installed")).toBe("false");
    expect(line()).toBe("A 120 MB download from Hugging Face: Test model, Apache-2.0.");
    expect(screen.getByTestId("knowledge-meaning-download").getAttribute("aria-label")).toBe(
      "Download the model for search by meaning",
    );
    expect(screen.queryByTestId("knowledge-meaning-remove")).toBeNull();
  });

  it("downloads when asked, shows how far it is, and can be cancelled", async () => {
    let finish!: () => void;
    setMockInvokeHandler("knowledge_meaning_download", () => {
      invoked.push("download");
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    setMockInvokeHandler("knowledge_meaning_cancel_download", () => {
      invoked.push("cancel");
      return true;
    });
    renderWithProviders(<MeaningSearch />);
    fireEvent.click(await screen.findByTestId("knowledge-meaning-download"));

    await waitFor(() => expect(line()).toBe("Downloading: 0 B of 120 MB"));
    act(() => useKnowledgeMeaningStore.getState().onDownloadProgress({ downloaded: 60_000_000, total: 120_000_000 }));
    expect(line()).toBe("Downloading: 60 MB of 120 MB");
    expect(screen.queryByTestId("knowledge-meaning-download")).toBeNull();

    fireEvent.click(screen.getByTestId("knowledge-meaning-cancel"));
    await waitFor(() => expect(invoked).toEqual(["download", "cancel"]));

    current = status({ installed: true, preparing: true, prepared: 0, total: 40 });
    await act(async () => finish());
    await waitFor(() => expect(line()).toBe("Preparing claims: 0 of 40"));
    expect(screen.getByTestId("knowledge-meaning").getAttribute("data-installed")).toBe("true");
  });

  it("says how the preparing is going, and when everything can be found", async () => {
    current = status({ installed: true, preparing: true, prepared: 16, total: 40 });
    renderWithProviders(<MeaningSearch />);
    await waitFor(() => expect(line()).toBe("Preparing claims: 16 of 40"));
    // Not read out number by number; read out when it comes to rest.
    expect(screen.getByTestId("knowledge-meaning-line").getAttribute("aria-live")).toBe("off");

    act(() => useKnowledgeMeaningStore.getState().onProgress({ preparing: false, prepared: 40, total: 40 }));
    expect(line()).toBe("Ready. 40 claims can be found by meaning.");
    expect(screen.getByTestId("knowledge-meaning-line").getAttribute("aria-live")).toBe("polite");

    act(() => useKnowledgeMeaningStore.getState().onProgress({ preparing: false, prepared: 1, total: 1 }));
    expect(line()).toBe("Ready. 1 claim can be found by meaning.");

    // Not preparing right now, but not all there either (a pass was stopped,
    // or new claims arrived a moment ago): say what is true.
    act(() => useKnowledgeMeaningStore.getState().onProgress({ preparing: false, prepared: 30, total: 40 }));
    expect(line()).toBe("Preparing claims: 30 of 40");

    act(() => useKnowledgeMeaningStore.getState().onProgress({ preparing: false, prepared: 0, total: 0 }));
    expect(line()).toBe("Ready. Claims are prepared as documents are read.");
  });

  it("removes the model when asked", async () => {
    current = status({ installed: true, prepared: 40, total: 40 });
    setMockInvokeHandler("knowledge_meaning_remove", () => {
      invoked.push("remove");
      current = status();
      return null;
    });
    renderWithProviders(<MeaningSearch />);
    fireEvent.click(await screen.findByTestId("knowledge-meaning-remove"));
    await waitFor(() => expect(screen.getByTestId("knowledge-meaning-download")).toBeTruthy());
    expect(invoked).toEqual(["remove"]);
  });

  it("says why a download did not work", async () => {
    setMockInvokeHandler("knowledge_meaning_download", () => {
      throw new Error("Download failed: no connection");
    });
    renderWithProviders(<MeaningSearch />);
    fireEvent.click(await screen.findByTestId("knowledge-meaning-download"));
    const alert = await screen.findByTestId("knowledge-meaning-error");
    expect(alert.textContent).toBe("That did not work: Download failed: no connection");
    expect(alert.getAttribute("role")).toBe("alert");
    // The offer is back.
    expect(screen.getByTestId("knowledge-meaning-download")).toBeTruthy();
  });
});
