/**
 * PDFs in a real browser, with the real pdf.js, from the Inbox to the page a
 * claim is on.
 *
 * A PDF with text of its own: its claims say their page, and one opens the
 * PDF with the quoted passage marked. (Unit tests cover the viewer with a
 * mocked pdf.js and without the editor around it — which is how a request
 * that the editor used up before the PDF had loaded went unnoticed.)
 *
 * A scanned PDF: pages that are pictures are drawn, handed to text
 * recognition as real JPEGs, and what was recognised becomes claims that open
 * the PDF at their page, since a scan has no text to mark.
 *
 * Text recognition itself is the Mac's (Apple's Vision framework, behind
 * `ocr_recognize_image`) and is tested there, in `src-tauri/src/commands/ocr.rs`.
 * Here it is a stand-in that answers with the words printed on the fixture's
 * pages (`e2e/fixtures/make-scan-fixture.mjs`), after checking that what it
 * was handed is a picture of the page worth recognising: a JPEG, at the size
 * asked for, with ink on it.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Page } from '@playwright/test';
import { setupTauriMock } from '../../fixtures/tauri-mock';
import { SAMPLE_FILE_TREE, SAMPLE_PROJECT_PATH } from '../../fixtures/sample-data';
import { PAGES } from '../../fixtures/make-scan-fixture.mjs';

const HOME = '/tmp/notesage-e2e-home';
const INBOX = `${HOME}/Notesage/Inbox`;
const SHOTS = process.env.KNOWLEDGE_SHOTS_DIR;
const SCAN_NAME = 'Annual report 1998.pdf';
const fixture = (name: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../fixtures', name)).toString('base64');
const PDFS = { scan: fixture('scan-two-pages.pdf'), text: fixture('text-two-pages.pdf') };

const DIVIDEND_QUOTE = 'The board proposes a dividend of 4 kronor per share';
const REVENUE_QUOTE = 'Revenue grew by twelve percent during the year';
const ANSWER = {
  summary: 'The 1998 annual report: revenue, the warehouse sale and the proposed dividend.',
  topics: [{ name: 'Annual report 1998', kind: 'work' }],
  claims: [
    { text: 'Revenue grew 12% in 1998.', quote: REVENUE_QUOTE, topics: ['Annual report 1998'] },
    { text: 'A dividend of 4 kronor per share was proposed.', quote: DIVIDEND_QUOTE, topics: ['Annual report 1998'] },
  ],
};

interface Recognised {
  width: number;
  height: number;
  /** Share of sampled pixels that are dark: ink. */
  ink: number;
  jpeg: boolean;
}

async function openApp(page: Page, { ocr, pdf }: { ocr: boolean; pdf: keyof typeof PDFS }): Promise<void> {
  const SCAN_PDF = PDFS[pdf];
  await setupTauriMock(page);
  await page.addInitScript(
    ({ projectPath, fileTree }) => {
      localStorage.setItem(
        'notesage-workspace',
        JSON.stringify({
          state: { explorerFolders: [], projects: [{ path: projectPath, fileTree }], recentProjects: [], notesTree: [], pinnedFiles: [], expandedFolders: [] },
          version: 0,
        }),
      );
      localStorage.setItem('notesage-settings', JSON.stringify({ state: { notesRootPath: '/tmp/notesage-e2e-home/Notesage' }, version: 29 }));
      localStorage.setItem('notesage-flags', JSON.stringify({ state: { enabled: ['knowledge'] }, version: 0 }));
      localStorage.setItem(
        'notesage-connections',
        JSON.stringify({
          state: {
            connections: [
              {
                id: 'conn-e2e', provider: 'anthropic', authMethod: 'api_key', status: 'connected', label: 'Anthropic (Test)',
                credentials: { type: 'api_key', credentialStored: true }, capabilities: ['interactive', 'agent_tasks'], createdAt: Date.now(),
              },
            ],
          },
          version: 0,
        }),
      );
      localStorage.setItem(
        'notesage-routing',
        JSON.stringify({
          state: { routing: { interactive: { connectionId: 'conn-e2e' }, agent_tasks: { connectionId: 'conn-e2e' }, inline_completion: { connectionId: null } } },
          version: 1,
        }),
      );
    },
    { projectPath: SAMPLE_PROJECT_PATH, fileTree: SAMPLE_FILE_TREE },
  );
  await page.addInitScript(
    ({ INBOX, SCAN_NAME, SCAN_PDF, PAGES, ANSWER, ocr }) => {
      type Args = Record<string, unknown> | undefined;
      interface Claim { text: string; quote: string; start: number; page: number | null; topics: string[] }
      const path = `${INBOX}/${SCAN_NAME}`;
      const id = 'hash:scan';
      const state = {
        saved: null as null | { summary: string; topics: Array<{ name: string; kind: string }>; claims: Claim[]; recognized: boolean; digestedAt: string },
        skipped: [] as string[],
        recognised: [] as Array<{ width: number; height: number; ink: number; jpeg: boolean }>,
        prompts: [] as string[],
        saveArgs: null as Args | null,
      };
      (window as unknown as Record<string, unknown>).__SCAN__ = state;

      const emit = (event: string, payload: unknown) =>
        (window as unknown as { __TAURI_MOCK_EMIT__: (event: string, payload: unknown) => void }).__TAURI_MOCK_EMIT__(event, payload);
      const bytes = Uint8Array.from(atob(SCAN_PDF), (c) => c.charCodeAt(0));
      // The backend's part: page marks out, and where each later page begins.
      const tidy = (supplied: string) => {
        const starts: number[] = [];
        let text = '';
        supplied.split('\f').forEach((part, index) => {
          if (index > 0) starts.push(text.length);
          text += part;
        });
        return { text, starts };
      };
      const ref = () => ({
        id, title: 'Annual report 1998', url: null, kind: 'pdf', digestedAt: state.saved?.digestedAt ?? '', path,
        stale: false, missing: false, recognized: state.saved?.recognized ?? false,
      });

      /** What a picture handed to text recognition is: its size, and whether there is ink on it. */
      const inspect = async (base64: string) => {
        const raw = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
        const jpeg = raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff;
        const bitmap = await createImageBitmap(new Blob([raw], { type: 'image/jpeg' }));
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext('2d')!;
        context.drawImage(bitmap, 0, 0);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        let dark = 0;
        let sampled = 0;
        for (let i = 0; i < pixels.length; i += 4 * 7) {
          sampled += 1;
          if (pixels[i] + pixels[i + 1] + pixels[i + 2] < 300) dark += 1;
        }
        return { width: bitmap.width, height: bitmap.height, ink: dark / sampled, jpeg };
      };

      const handlers: Record<string, (args: Args) => unknown> = {
        list_files_shallow: (a) =>
          a?.path === INBOX
            ? [{ name: SCAN_NAME, path, is_directory: false, hidden: false, modified: Math.floor(Date.now() / 1000) }]
            : undefined,
        path_exists: (a) => (a?.path === INBOX || a?.path === path ? true : undefined),
        read_binary_file: (a) => (a?.path === path ? Array.from(bytes) : undefined),
        inbox_card_meta: (a) => (a?.path === path ? { title: 'Annual report 1998', excerpt: '', minutes: 2, site: null, sourceUrl: null } : undefined),
        ocr_available: () => ocr,
        ocr_recognize_image: async (a) => {
          const seen = await inspect(String(a?.imageBase64));
          state.recognised.push(seen);
          // The words printed on that page, a line each, as recognition gives them.
          return PAGES[state.recognised.length - 1].join('\n');
        },
        knowledge_sync: () => handlers.knowledge_overview(undefined),
        knowledge_overview: () => ({ sources: state.saved ? 1 : 0, topics: state.saved ? state.saved.topics.length : 0, claims: state.saved?.claims.length ?? 0 }),
        knowledge_candidates: () =>
          state.saved || state.skipped.length > 0
            ? []
            : [{ path, title: 'Annual report 1998', kind: 'pdf', id, size: bytes.length, modifiedMs: Date.now() }],
        knowledge_topic_names: () => [],
        knowledge_source_text: (a) => ({
          id, path, title: 'Annual report 1998', url: null, kind: 'pdf',
          text: typeof a?.text === 'string' ? tidy(a.text).text : '',
          truncated: false,
          needsText: typeof a?.text !== 'string',
        }),
        ai_chat_stream: (a) => {
          const messages = (a?.messages ?? []) as Array<{ role: string; content: string }>;
          const prompt = messages[messages.length - 1]?.content ?? '';
          if (!prompt.includes('Annual report 1998') || !prompt.includes('JSON')) return undefined;
          state.prompts.push(prompt);
          const streamId = String(a?.streamId);
          setTimeout(() => {
            emit(`ai-stream-chunk:${streamId}`, '```json\n' + JSON.stringify(ANSWER) + '\n```');
            emit(`ai-stream-done:${streamId}`, null);
          }, 100);
          return null;
        },
        knowledge_save_digest: (a) => {
          state.saveArgs = a ?? null;
          const digest = a?.digest as { summary: string; topics: Array<{ name: string; kind: string }>; claims: Array<{ text: string; quote: string; topics: string[] }> };
          const { text, starts } = tidy(String(a?.text));
          const claims: Claim[] = [];
          for (const claim of digest.claims) {
            const start = text.indexOf(claim.quote);
            if (start === -1) continue;
            claims.push({ ...claim, start, page: 1 + starts.filter((at) => at <= start).length });
          }
          state.saved = { summary: digest.summary, topics: digest.topics, claims, recognized: a?.recognized === true, digestedAt: new Date().toISOString() };
          setTimeout(() => emit('knowledge-changed', { sourceId: id }), 0);
          return { id, kept: claims.length, dropped: digest.claims.length - claims.length };
        },
        knowledge_mark_skipped: (a) => {
          state.skipped.push(String(a?.reason));
          return null;
        },
        knowledge_health: () => ({
          counts: { sources: state.saved ? 1 : 0, missing: 0, stale: 0, withoutClaims: 0, skipped: state.skipped.length, unreadable: 0, newer: 0, notDownloaded: 0, rejected: 0 },
          missing: [], stale: [], withoutClaims: [], duplicates: [], merges: [], disagreements: [],
          skipped: state.skipped.map((reason) => ({ id, title: 'Annual report 1998', reason, skippedAt: new Date().toISOString(), path })),
        }),
        knowledge_topics: () =>
          (state.saved?.topics ?? []).map((topic) => ({
            name: topic.name, kind: topic.kind, claimCount: state.saved!.claims.length, sourceCount: 1, lastSeen: state.saved!.digestedAt,
          })),
        knowledge_topic: (a) => {
          const topic = state.saved?.topics.find((t) => t.name === a?.name);
          if (!topic || !state.saved) return null;
          return {
            name: topic.name, kind: topic.kind,
            claims: state.saved.claims.map((c) => ({ text: c.text, quote: c.quote, start: c.start, page: c.page, source: ref() })),
            sources: [ref()], related: [], merged: [], fingerprint: 'fp-scan', check: null,
          };
        },
        knowledge_for_sources: () => ({}),
      };

      const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Args) => Promise<unknown> } }).__TAURI_INTERNALS__;
      const original = internals.invoke;
      internals.invoke = async (cmd: string, args?: Args) => {
        const handler = handlers[cmd];
        if (handler) {
          const result = await handler(args);
          if (result !== undefined) return result;
        }
        return original(cmd, args);
      };
    },
    { INBOX, SCAN_NAME, SCAN_PDF, PAGES, ANSWER, ocr },
  );
  await page.goto('/');
  await expect(page.getByTestId('inbox-row').first()).toBeVisible({ timeout: 20_000 });
}

interface ScanState {
  saved: null | { claims: Array<{ page: number | null }>; recognized: boolean };
  skipped: string[];
  recognised: Recognised[];
  prompts: string[];
  saveArgs: { text?: string; recognized?: boolean } | null;
}

function scanState(page: Page): Promise<ScanState> {
  return page.evaluate(() => (window as unknown as { __SCAN__: ScanState }).__SCAN__);
}

async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

/** Where page `pageNum` sits in the viewer: its top, the viewer's frame, and how far the viewer has scrolled. */
async function placement(page: Page, pageNum: number) {
  const wrapper = page.locator(`[data-page-num="${pageNum}"]`);
  const box = await wrapper.boundingBox();
  const frame = await wrapper.evaluate((node) => {
    let parent = node.parentElement;
    while (parent && getComputedStyle(parent).overflowY !== 'auto' && getComputedStyle(parent).overflowY !== 'scroll') parent = parent.parentElement;
    const rect = (parent ?? document.documentElement).getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, scrolled: (parent ?? document.documentElement).scrollTop };
  });
  return { box, frame };
}

test.describe('Knowledge — PDFs with text', () => {
  test('a claim says its page, and opens the PDF with the quoted passage marked', async ({ page }) => {
    // Text recognition is there, and is not what reads a PDF that has text.
    await openApp(page, { ocr: true, pdf: 'text' });
    await expect.poll(async () => (await scanState(page)).saved !== null, { timeout: 45_000 }).toBe(true);
    const state = await scanState(page);
    expect(state.recognised).toEqual([]);
    expect(state.saveArgs?.recognized).toBe(false);
    expect(state.prompts[0]).toContain(DIVIDEND_QUOTE);
    expect(state.saved?.claims.map((claim) => claim.page)).toEqual([1, 2]);

    await page.getByTestId('knowledge-row').click();
    await page.getByTestId('knowledge-topic-row').first().click();
    await expect(page.getByTestId('knowledge-topic')).not.toContainText('Read with text recognition');
    const claims = page.getByTestId('knowledge-claim');
    await expect(claims.nth(1).getByTestId('knowledge-claim-page')).toHaveText('· p. 2');

    await claims.nth(1).click();
    await expect(page.getByTestId('knowledge-view')).toBeHidden();
    const marks = page.locator('[data-page-num="2"] mark.pdf-quote-highlight');
    await expect.poll(() => marks.count(), { timeout: 20_000 }).not.toBe(0);
    // The marked words are the quote, on page two and nowhere else.
    const marked = (await marks.allTextContents()).join('').replace(/\s+/g, '');
    expect(marked).toBe(DIVIDEND_QUOTE.replace(/\s+/g, ''));
    await expect(page.locator('[data-page-num="1"] mark.pdf-quote-highlight')).toHaveCount(0);
    // And on screen: the viewer scrolled to it.
    await expect
      .poll(async () => {
        const at = await marks.first().boundingBox();
        const { frame } = await placement(page, 2);
        return at !== null && frame.scrolled > 100 && at.y >= frame.top && at.y + at.height <= frame.bottom;
      }, { timeout: 20_000 })
      .toBe(true);
    await shot(page, '10-pdf-at-quote');
  });
});

/** The width, in pixels, of an A4 page drawn 2,200 pixels tall (2200 / √2 ≈ 1556). */
const A4_WIDTH_AT_2200 = [1500, 1600] as const;
/** The share of a printed page's pixels that are dark. */
const INK_OF_A_PRINTED_PAGE = [0.002, 0.2] as const;

test.describe('Knowledge — scanned PDFs', () => {
  test('a scan is read by text recognition, its claims say their page, and one opens the PDF at that page', async ({ page }) => {
    await openApp(page, { ocr: true, pdf: 'scan' });

    // Nobody asked: the scan is drawn, recognised and read in the background.
    await expect.poll(async () => (await scanState(page)).saved !== null, { timeout: 45_000 }).toBe(true);
    const state = await scanState(page);

    // Both pages were handed over as pictures worth recognising.
    expect(state.recognised).toHaveLength(2);
    for (const picture of state.recognised) {
      expect(picture.jpeg).toBe(true);
      // A4, its longer side at the size text recognition is given.
      expect(picture.height).toBe(2200);
      const [narrowest, widest] = A4_WIDTH_AT_2200;
      expect(picture.width).toBeGreaterThan(narrowest);
      expect(picture.width).toBeLessThan(widest);
      // Printed text on white: some ink, mostly paper. A blank or black
      // picture — the page not drawn, or drawn without its ground — is neither.
      const [leastInk, mostInk] = INK_OF_A_PRINTED_PAGE;
      expect(picture.ink).toBeGreaterThan(leastInk);
      expect(picture.ink).toBeLessThan(mostInk);
    }
    // The model was shown what was recognised, without the page marks.
    expect(state.prompts).toHaveLength(1);
    expect(state.prompts[0]).toContain(REVENUE_QUOTE);
    expect(state.prompts[0]).not.toContain('\f');
    // The marks went back with the digest, and so did the word that it was recognised.
    expect(state.saveArgs?.text).toContain('\f');
    expect(state.saveArgs?.recognized).toBe(true);
    expect(state.saved?.claims.map((claim) => claim.page)).toEqual([1, 2]);
    expect(state.skipped).toEqual([]);

    await page.getByTestId('knowledge-row').click();
    await page.getByTestId('knowledge-topic-row').first().click();
    const topic = page.getByTestId('knowledge-topic');
    await expect(topic).toContainText('Read with text recognition');
    const claims = page.getByTestId('knowledge-claim');
    await expect(claims).toHaveCount(2);
    await expect(claims.nth(0).getByTestId('knowledge-claim-page')).toHaveText('· p. 1');
    await expect(claims.nth(1).getByTestId('knowledge-claim-page')).toHaveText('· p. 2');
    await shot(page, '7-scan-topic');

    // From the claim to its page: there is no text in the file to mark.
    await claims.nth(1).click();
    await expect(page.getByTestId('knowledge-view')).toBeHidden();
    const second = page.locator('[data-page-num="2"]');
    await expect(second).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(async () => {
        const { box, frame } = await placement(page, 2);
        // Page two starts inside the upper part of the viewer, and getting
        // there took scrolling.
        return box !== null && frame.scrolled > 100 && box.y >= frame.top - 1 && box.y < frame.top + (frame.bottom - frame.top) / 2;
      }, { timeout: 20_000 })
      .toBe(true);
    await expect(page.locator('mark.pdf-quote-highlight')).toHaveCount(0);
    await shot(page, '8-scan-at-page');
  });

  test('where the system cannot recognise text a scan is set aside, and there is no switch for it', async ({ page }) => {
    await openApp(page, { ocr: false, pdf: 'scan' });
    await expect.poll(async () => (await scanState(page)).skipped, { timeout: 45_000 }).toEqual(['no-text']);
    const state = await scanState(page);
    expect(state.recognised).toEqual([]);
    expect(state.prompts).toEqual([]);

    await page.getByTestId('knowledge-row').click();
    await expect(page.getByTestId('knowledge-scope-pdfs')).toBeVisible();
    await expect(page.getByTestId('knowledge-scope-scans')).toHaveCount(0);
  });

  test('where it can, the switch is there and on', async ({ page }) => {
    await openApp(page, { ocr: true, pdf: 'scan' });
    await page.getByTestId('knowledge-row').click();
    const scans = page.getByTestId('knowledge-scope-scans');
    await expect(scans).toBeVisible();
    await expect(scans).toHaveAttribute('aria-checked', 'true');
    await shot(page, '9-scan-switch');
  });
});
