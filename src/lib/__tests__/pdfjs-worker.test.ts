/**
 * The shared pdf.js worker setup: the direct URL at once, the blob: URL once
 * the script has been fetched, one fetch however many callers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PdfjsWorkerHost } from "../pdfjs-worker";

/** The module keeps the fetched worker for the life of the window: a fresh copy per test. */
async function freshModule() {
  vi.resetModules();
  return await import("../pdfjs-worker");
}

function host(): PdfjsWorkerHost {
  return { GlobalWorkerOptions: { workerSrc: "" } };
}

describe("ensurePdfWorker", () => {
  beforeEach(() => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:worker-script");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("points pdf.js at the bundled script straight away, then at a blob of it", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, blob: async () => new Blob(["/* worker */"]) }));
    vi.stubGlobal("fetch", fetchMock);
    const { ensurePdfWorker } = await freshModule();
    const pdfjs = host();

    const ready = ensurePdfWorker(pdfjs);
    // Usable before the fetch has come back.
    expect(pdfjs.GlobalWorkerOptions.workerSrc).toContain("pdf.worker.min.mjs");
    expect(fetchMock).toHaveBeenCalledWith(pdfjs.GlobalWorkerOptions.workerSrc);

    await ready;
    expect(pdfjs.GlobalWorkerOptions.workerSrc).toBe("blob:worker-script");
  });

  it("fetches the script once for every caller, and gives each the blob", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, blob: async () => new Blob(["/* worker */"]) }));
    vi.stubGlobal("fetch", fetchMock);
    const { ensurePdfWorker } = await freshModule();
    const viewer = host();
    const reader = host();

    await Promise.all([ensurePdfWorker(viewer), ensurePdfWorker(reader)]);
    const later = host();
    await ensurePdfWorker(later);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    for (const pdfjs of [viewer, reader, later]) {
      expect(pdfjs.GlobalWorkerOptions.workerSrc).toBe("blob:worker-script");
    }
  });

  it("keeps the direct URL when the script it gets imports by path — the dev server's — which a blob cannot run", async () => {
    const rewritten = 'import { injectQuery as __vite__injectQuery } from "/@vite/client";/* worker */';
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, blob: async () => new Blob([rewritten]) })));
    const { ensurePdfWorker } = await freshModule();
    const pdfjs = host();
    await ensurePdfWorker(pdfjs);
    expect(pdfjs.GlobalWorkerOptions.workerSrc).toContain("pdf.worker.min.mjs");
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("still makes a blob of a script that only mentions imports further in", async () => {
    const bundled = '/** licence */const load=()=>import("./x.js");export{load};';
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, blob: async () => new Blob([bundled]) })));
    const { ensurePdfWorker } = await freshModule();
    const pdfjs = host();
    await ensurePdfWorker(pdfjs);
    expect(pdfjs.GlobalWorkerOptions.workerSrc).toBe("blob:worker-script");
  });

  it("keeps the direct URL when the script cannot be fetched", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })));
    const { ensurePdfWorker } = await freshModule();
    const pdfjs = host();
    await ensurePdfWorker(pdfjs);
    expect(pdfjs.GlobalWorkerOptions.workerSrc).toContain("pdf.worker.min.mjs");
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("keeps the direct URL, and does not reject, when fetch itself fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Load failed");
    }));
    const { ensurePdfWorker } = await freshModule();
    const pdfjs = host();
    await expect(ensurePdfWorker(pdfjs)).resolves.toBeUndefined();
    expect(pdfjs.GlobalWorkerOptions.workerSrc).toContain("pdf.worker.min.mjs");
  });
});
