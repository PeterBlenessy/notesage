import "@/test/tauri-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { useKnowledgeMeaningStore } from "@/stores/knowledge-meaning-store";
import type { MeaningStatus } from "@/lib/knowledge/types";

const MODEL = {
  id: "test-model", name: "Test model", sizeBytes: 120_000_000, licence: "Apache-2.0", source: "https://example.org/model",
};

function status(overrides: Partial<MeaningStatus> = {}): MeaningStatus {
  return { model: MODEL, installed: false, downloading: false, preparing: false, prepared: 0, total: 0, ...overrides };
}

/** A promise the test settles when it wants to. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("knowledge meaning store", () => {
  const invoked: string[] = [];
  let current: MeaningStatus;

  beforeEach(() => {
    invoked.length = 0;
    current = status();
    useKnowledgeMeaningStore.setState({ status: null, download: null, error: null, removing: false });
    setMockInvokeHandler("knowledge_meaning_status", () => {
      invoked.push("status");
      return current;
    });
    setMockInvokeHandler("knowledge_meaning_prepare", () => {
      invoked.push("prepare");
      return true;
    });
  });

  it("knows nothing until it has asked", async () => {
    expect(useKnowledgeMeaningStore.getState().status).toBeNull();
    await useKnowledgeMeaningStore.getState().refresh();
    expect(useKnowledgeMeaningStore.getState().status).toEqual(status());
  });

  it("waits quietly while the backend does not know the library yet", async () => {
    setMockInvokeHandler("knowledge_meaning_status", () => {
      throw new Error("knowledge:not-ready");
    });
    await useKnowledgeMeaningStore.getState().refresh();
    expect(useKnowledgeMeaningStore.getState().status).toBeNull();
    expect(useKnowledgeMeaningStore.getState().error).toBeNull();
  });

  it("at launch prepares what is waiting only when the model is there", async () => {
    await useKnowledgeMeaningStore.getState().start();
    expect(invoked).toEqual(["status"]);

    current = status({ installed: true, prepared: 3, total: 9 });
    await useKnowledgeMeaningStore.getState().start();
    expect(invoked).toEqual(["status", "status", "prepare"]);
  });

  it("downloads, shows how far it is, and asks again where things stand", async () => {
    const download = deferred<void>();
    setMockInvokeHandler("knowledge_meaning_download", () => {
      invoked.push("download");
      return download.promise;
    });
    await useKnowledgeMeaningStore.getState().refresh();

    const running = useKnowledgeMeaningStore.getState().startDownload();
    // At once, before a byte has arrived: the button has to change.
    expect(useKnowledgeMeaningStore.getState().download).toEqual({ downloaded: 0, total: 120_000_000 });

    useKnowledgeMeaningStore.getState().onDownloadProgress({ downloaded: 60_000_000, total: 120_000_000 });
    expect(useKnowledgeMeaningStore.getState().download?.downloaded).toBe(60_000_000);

    // A second click while it runs starts nothing.
    await useKnowledgeMeaningStore.getState().startDownload();
    expect(invoked.filter((name) => name === "download")).toHaveLength(1);

    current = status({ installed: true, preparing: true, total: 40 });
    download.resolve();
    await running;
    const state = useKnowledgeMeaningStore.getState();
    expect(state.download).toBeNull();
    expect(state.error).toBeNull();
    expect(state.status?.installed).toBe(true);
    expect(state.status?.preparing).toBe(true);
  });

  it("says why a download failed, and says nothing about one that was cancelled", async () => {
    setMockInvokeHandler("knowledge_meaning_download", () => {
      throw new Error("Download failed: no connection");
    });
    await useKnowledgeMeaningStore.getState().startDownload();
    expect(useKnowledgeMeaningStore.getState().error).toBe("Download failed: no connection");
    expect(useKnowledgeMeaningStore.getState().download).toBeNull();

    setMockInvokeHandler("knowledge_meaning_download", () => {
      throw new Error("Download cancelled");
    });
    await useKnowledgeMeaningStore.getState().startDownload();
    // Starting again cleared the old error, and a cancel is not one.
    expect(useKnowledgeMeaningStore.getState().error).toBeNull();
  });

  it("cancels through the backend, which ends the download itself", async () => {
    setMockInvokeHandler("knowledge_meaning_cancel_download", () => {
      invoked.push("cancel");
      return true;
    });
    await useKnowledgeMeaningStore.getState().cancelDownload();
    expect(invoked).toEqual(["cancel"]);
  });

  it("removes the model and shows the result", async () => {
    current = status({ installed: true, prepared: 40, total: 40 });
    await useKnowledgeMeaningStore.getState().refresh();
    setMockInvokeHandler("knowledge_meaning_remove", () => {
      invoked.push("remove");
      current = status();
      return null;
    });
    await useKnowledgeMeaningStore.getState().remove();
    const state = useKnowledgeMeaningStore.getState();
    expect(invoked).toContain("remove");
    expect(state.removing).toBe(false);
    expect(state.status?.installed).toBe(false);
  });

  it("says so when the model could not be removed, and still shows what is true", async () => {
    current = status({ installed: true, prepared: 40, total: 40 });
    setMockInvokeHandler("knowledge_meaning_remove", () => {
      throw new Error("The model is in use. Try again in a moment.");
    });
    await useKnowledgeMeaningStore.getState().remove();
    const state = useKnowledgeMeaningStore.getState();
    expect(state.error).toBe("The model is in use. Try again in a moment.");
    expect(state.removing).toBe(false);
    expect(state.status?.installed).toBe(true);
  });

  it("takes progress into what it shows, once there is something to show", async () => {
    // Before the first answer: nothing to update.
    useKnowledgeMeaningStore.getState().onProgress({ preparing: true, prepared: 16, total: 40 });
    expect(useKnowledgeMeaningStore.getState().status).toBeNull();

    current = status({ installed: true, total: 40 });
    await useKnowledgeMeaningStore.getState().refresh();
    useKnowledgeMeaningStore.getState().onProgress({ preparing: true, prepared: 16, total: 40 });
    expect(useKnowledgeMeaningStore.getState().status).toEqual(
      status({ installed: true, preparing: true, prepared: 16, total: 40 }),
    );
    useKnowledgeMeaningStore.getState().onProgress({ preparing: false, prepared: 40, total: 40 });
    expect(useKnowledgeMeaningStore.getState().status?.preparing).toBe(false);
  });

  it("does not let an answer to an earlier question replace a later one", async () => {
    const first = deferred<MeaningStatus>();
    const second = deferred<MeaningStatus>();
    const answers = [first, second];
    setMockInvokeHandler("knowledge_meaning_status", () => answers.shift()?.promise);

    const asked = [useKnowledgeMeaningStore.getState().refresh(), useKnowledgeMeaningStore.getState().refresh()];
    second.resolve(status({ installed: true, prepared: 9, total: 9 }));
    await asked[1];
    // The first question's answer arrives last, and is older news.
    first.resolve(status({ installed: false }));
    await asked[0];

    expect(useKnowledgeMeaningStore.getState().status).toEqual(status({ installed: true, prepared: 9, total: 9 }));
  });

  it("does not let an answer undo progress that was heard while it was on its way", async () => {
    const answer = deferred<MeaningStatus>();
    useKnowledgeMeaningStore.setState({ status: status({ installed: true, preparing: true, prepared: 8, total: 9 }) });
    setMockInvokeHandler("knowledge_meaning_status", () => answer.promise);

    const asked = useKnowledgeMeaningStore.getState().refresh();
    // The last event of a pass: nothing more will be heard after it.
    useKnowledgeMeaningStore.getState().onProgress({ preparing: false, prepared: 9, total: 9 });
    // The answer was written a moment before that.
    answer.resolve(status({ installed: true, preparing: true, prepared: 8, total: 9 }));
    await asked;

    expect(useKnowledgeMeaningStore.getState().status).toEqual(
      status({ installed: true, preparing: false, prepared: 9, total: 9 }),
    );
  });

  it("takes progress heard before the first answer into that answer", async () => {
    const answer = deferred<MeaningStatus>();
    setMockInvokeHandler("knowledge_meaning_status", () => answer.promise);
    const asked = useKnowledgeMeaningStore.getState().refresh();
    useKnowledgeMeaningStore.getState().onProgress({ preparing: true, prepared: 3, total: 9 });
    expect(useKnowledgeMeaningStore.getState().status).toBeNull();
    answer.resolve(status({ installed: true, preparing: true, prepared: 1, total: 9 }));
    await asked;
    expect(useKnowledgeMeaningStore.getState().status).toMatchObject({ installed: true, prepared: 3, total: 9 });
  });

  it("does not bring a finished download back for a late event", () => {
    useKnowledgeMeaningStore.getState().onDownloadProgress({ downloaded: 10, total: 20 });
    expect(useKnowledgeMeaningStore.getState().download).toBeNull();
  });
});
