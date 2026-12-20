/**
 * pdf.js worker setup, shared by everything that opens a PDF with the app's
 * own engine (the viewer, and the Knowledge text reader).
 *
 * In embedded builds the app is served from Tauri's custom URI scheme, and
 * WKWebView refuses to spawn a Worker from a custom-scheme URL — pdf.js then
 * silently falls back to its main-thread "fake worker", which freezes the
 * whole UI (spinner included) for the entire parse of a large document.
 * Fetching the bundled worker script and handing pdf.js a blob: URL sidesteps
 * the scheme restriction (`worker-src blob:` is already in the CSP). Falls
 * back to the direct URL where fetch fails (dev server, tests) — those
 * contexts spawn workers from http(s) fine.
 *
 * This module does NOT import pdf.js: the caller passes the library it
 * loaded, so a module that only loads pdf.js on demand can depend on this one
 * without pulling the engine into the startup bundle. The `new URL(...)` below
 * is an asset reference (a string), not an import.
 */
const pdfWorkerUrl = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();

/** The part of the pdf.js module this needs. */
export interface PdfjsWorkerHost {
  GlobalWorkerOptions: { workerSrc: string };
}

/** What pdf.js should spawn its worker from: the direct URL until the blob is ready. */
let workerSrc = pdfWorkerUrl;
let workerBlobReady: Promise<void> | null = null;

/**
 * Point `pdfjs` at the worker script and resolve once the blob: URL is in
 * place (or has been given up on). Await it before `getDocument()`. The script
 * is fetched once per window however many callers there are.
 */
export function ensurePdfWorker(pdfjs: PdfjsWorkerHost): Promise<void> {
  pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;
  workerBlobReady ??= fetch(pdfWorkerUrl)
    .then(async (res) => {
      if (!res.ok) return;
      const blob = await res.blob();
      workerSrc = URL.createObjectURL(new Blob([blob], { type: "text/javascript" }));
    })
    .catch(() => {});
  return workerBlobReady.then(() => {
    pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;
  });
}
