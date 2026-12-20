/**
 * Knowledge in a real browser: an Inbox capture is read in the background,
 * shows up by topic, and every claim leads back to the passage it came from.
 *
 * What jsdom cannot answer is the point of the feature — that opening a claim
 * lands ON the quoted passage: scrolled into view and marked, in a document
 * long enough that it would otherwise be off screen. That is asked of the
 * browser here (the CSS highlight registry and the passage's rectangle).
 *
 * The backend is a small stateful fake over the shared Tauri mock: an Inbox
 * folder, a model that answers with a fixed digest per document, and a
 * knowledge store that keeps what was saved — verifying quotes against the
 * document text the way the real one does, so a claim with an invented quote
 * is dropped here too.
 */
import { test, expect, type Page } from '@playwright/test';
import { setupTauriMock } from '../../fixtures/tauri-mock';
import { SAMPLE_FILE_TREE, SAMPLE_PROJECT_PATH } from '../../fixtures/sample-data';

const HOME = '/tmp/notesage-e2e-home';
const INBOX = `${HOME}/Notesage/Inbox`;
const SHOTS = process.env.KNOWLEDGE_SHOTS_DIR;
/** Pixels the viewer must have scrolled to reach a passage forty paragraphs down. */
const MIN_SCROLL_PX = 500;

const filler = (topic: string, n: number) =>
  Array.from({ length: n }, (_, i) => `<p>Paragraph ${i + 1} about ${topic}, which goes on for a while so that the page is long enough to need scrolling.</p>`).join('\n');

const PANELS_QUOTE = 'production fell by half in December, and to nothing at all under snow';
const PANELS_HTML = `<!doctype html><html><head><title>Panels in winter</title></head><body>
<h1>Panels in winter</h1>
${filler('rooftop solar', 40)}
<p>In the north, <em>production fell by half</em> in December, and to nothing at all under snow.</p>
${filler('the following spring', 40)}
</body></html>`;

const GRID_QUOTE = 'The tariff was revised in 2025 to reward exporting at midday';
const GRID_HTML = `<!doctype html><html><head><title>What the grid pays</title></head><body>
<h1>What the grid pays</h1>
${filler('grid tariffs', 12)}
<p>The tariff was revised in 2025 to reward exporting at midday.</p>
</body></html>`;

interface Doc {
  name: string;
  title: string;
  site: string;
  html: string;
  answer: unknown;
}

const PANELS: Doc = {
  name: 'Panels in winter.html',
  title: 'Panels in winter',
  site: 'example.org',
  html: PANELS_HTML,
  answer: {
    summary: 'How a rooftop array in the north performs through the winter months.',
    topics: [
      { name: 'Solar power', kind: 'concept' },
      { name: 'Winter', kind: 'other' },
    ],
    claims: [
      { text: 'Output halves in December and stops under snow.', quote: PANELS_QUOTE, topics: ['Solar power', 'Winter'] },
      // Invented: the store must drop it, not show it with nowhere to go.
      { text: 'Panels work better at night.', quote: 'panels are most efficient after midnight', topics: ['Solar power'] },
    ],
  },
};

const GRID: Doc = {
  name: 'What the grid pays.html',
  title: 'What the grid pays',
  site: 'example.com',
  html: GRID_HTML,
  answer: {
    summary: 'The 2025 tariff change and what it means for exporting households.',
    topics: [
      { name: 'Solar power', kind: 'concept' },
      { name: 'Grid tariffs', kind: 'concept' },
    ],
    claims: [{ text: 'Since 2025 the tariff rewards midday export.', quote: GRID_QUOTE, topics: ['Solar power', 'Grid tariffs'] }],
  },
};

interface AppOptions {
  docs: Doc[];
  flag?: boolean;
  connection?: boolean;
  dailyLimit?: number;
}

async function openApp(page: Page, options: AppOptions): Promise<void> {
  await setupTauriMock(page);
  await page.addInitScript(
    ({ projectPath, fileTree, flag, connection, dailyLimit }) => {
      localStorage.setItem(
        'notesage-workspace',
        JSON.stringify({
          state: { explorerFolders: [], projects: [{ path: projectPath, fileTree }], recentProjects: [], notesTree: [], pinnedFiles: [], expandedFolders: [] },
          version: 0,
        }),
      );
      localStorage.setItem(
        'notesage-settings',
        JSON.stringify({ state: { notesRootPath: '/tmp/notesage-e2e-home/Notesage' }, version: 29 }),
      );
      localStorage.setItem('notesage-flags', JSON.stringify({ state: { enabled: flag ? ['knowledge'] : [] }, version: 0 }));
      if (dailyLimit !== null) {
        const now = new Date();
        const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        localStorage.setItem(
          'notesage-knowledge-digest',
          JSON.stringify({ state: { autoProcess: true, dailyLimit, usage: { day, count: 0 } }, version: 0 }),
        );
      }
      if (connection) {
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
      }
    },
    {
      projectPath: SAMPLE_PROJECT_PATH,
      fileTree: SAMPLE_FILE_TREE,
      flag: options.flag ?? true,
      connection: options.connection ?? true,
      dailyLimit: options.dailyLimit ?? null,
    },
  );
  await page.addInitScript(
    ({ docs, INBOX }) => {
      type Args = Record<string, unknown> | undefined;
      interface Saved {
        id: string;
        path: string;
        title: string;
        summary: string;
        topics: Array<{ name: string; kind: string }>;
        claims: Array<{ text: string; quote: string; start: number; topics: string[] }>;
        digestedAt: string;
      }
      const state = {
        saved: [] as Saved[],
        calls: [] as Array<{ cmd: string; args: Args }>,
        prompts: [] as string[],
        // Search by meaning: whether its model is "downloaded".
        meaning: { installed: false, downloading: false },
      };
      const MODEL_BYTES = 120_000_000;
      // What stands in for the model: words that mean the same thing.
      const ALIKE: Record<string, string[]> = {
        winter: ["december", "snow"],
        cold: ["december", "snow"],
        paid: ["tariff"],
        money: ["tariff"],
      };
      const wordsOf = (text: string) => text.toLowerCase().split(/[^a-z0-9åäö]+/).filter((word) => word.length > 1);
      const allClaims = () =>
        state.saved.flatMap((s) =>
          s.claims.map((c) => ({ text: c.text, quote: c.quote, start: c.start, page: null, topics: c.topics, source: ref(s) })),
        );
      const meaningStatus = () => ({
        model: {
          id: "e2e-model", name: "Multilingual MiniLM", sizeBytes: MODEL_BYTES, licence: "Apache-2.0",
          source: "https://huggingface.co/",
        },
        installed: state.meaning.installed,
        downloading: state.meaning.downloading,
        preparing: false,
        prepared: state.meaning.installed ? allClaims().length : 0,
        total: allClaims().length,
      });
      (window as unknown as Record<string, unknown>).__KNOW__ = state;

      const pathOf = (doc: { name: string }) => `${INBOX}/${doc.name}`;
      const idOf = (doc: { name: string }) => `hash:${doc.name}`;
      const byPath = (p: unknown) => docs.find((d) => pathOf(d) === p);
      const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
      const textOf = (html: string) => flat(new DOMParser().parseFromString(html, 'text/html').body.textContent ?? '');
      const emit = (event: string, payload: unknown) =>
        (window as unknown as { __TAURI_MOCK_EMIT__: (event: string, payload: unknown) => void }).__TAURI_MOCK_EMIT__(event, payload);
      const ref = (s: Saved) => ({
        id: s.id, title: s.title, url: null, kind: 'html', digestedAt: s.digestedAt, path: s.path, stale: false, missing: false,
      });
      const topicNames = () => [...new Set(state.saved.flatMap((s) => s.topics.map((t) => t.name)))];
      const summaryOf = (name: string) => {
        const sources = state.saved.filter((s) => s.topics.some((t) => t.name === name));
        const claims = state.saved.flatMap((s) => s.claims.filter((c) => c.topics.includes(name)));
        const kind = sources[0]?.topics.find((t) => t.name === name)?.kind ?? 'other';
        return { name, kind, claimCount: claims.length, sourceCount: sources.length, lastSeen: sources[0]?.digestedAt ?? null };
      };

      const handlers: Record<string, (args: Args) => unknown> = {
        list_files_shallow: (a) =>
          a?.path === INBOX
            ? docs.map((d, i) => ({ name: d.name, path: pathOf(d), is_directory: false, hidden: false, modified: Math.floor(Date.now() / 1000) - i * 60 }))
            : undefined,
        path_exists: (a) => (a?.path === INBOX ? true : undefined),
        read_file: (a) => byPath(a?.path)?.html,
        inbox_card_meta: (a) => {
          const doc = byPath(a?.path);
          return doc ? { title: doc.title, excerpt: 'The page’s own opening lines.', minutes: 6, site: doc.site, sourceUrl: null } : undefined;
        },
        knowledge_sync: () => handlers.knowledge_overview(undefined),
        knowledge_overview: () => ({
          sources: state.saved.length,
          topics: topicNames().length,
          claims: state.saved.reduce((n, s) => n + s.claims.length, 0),
        }),
        knowledge_candidates: (a) =>
          docs
            .filter((d) => !state.saved.some((s) => s.id === idOf(d)))
            .slice(0, Number(a?.limit ?? 50))
            .map((d, i) => ({ path: pathOf(d), title: d.title, kind: 'html', id: idOf(d), size: d.html.length, modifiedMs: Date.now() - i }))
        ,
        knowledge_topic_names: () => topicNames(),
        knowledge_source_text: (a) => {
          const doc = byPath(a?.path);
          if (!doc) throw new Error('knowledge:unsupported');
          return { id: idOf(doc), path: pathOf(doc), title: doc.title, url: null, kind: 'html', text: textOf(doc.html), truncated: false };
        },
        ai_chat_stream: (a) => {
          const messages = (a?.messages ?? []) as Array<{ role: string; content: string }>;
          const prompt = messages[messages.length - 1]?.content ?? '';
          // Only the digest's own calls are answered here.
          const doc = docs.find((d) => prompt.includes(d.title) && prompt.includes('JSON'));
          if (!doc) return undefined;
          state.prompts.push(prompt);
          const streamId = String(a?.streamId);
          setTimeout(() => {
            emit(`ai-stream-chunk:${streamId}`, '```json\n' + JSON.stringify(doc.answer) + '\n```');
            emit(`ai-stream-done:${streamId}`, null);
          }, 150);
          return null;
        },
        knowledge_save_digest: (a) => {
          const doc = byPath(a?.path);
          if (!doc) throw new Error('knowledge:changed');
          const digest = a?.digest as { summary: string; topics: Saved['topics']; claims: Array<{ text: string; quote: string; topics: string[] }> };
          const text = textOf(doc.html);
          const claims = digest.claims
            .map((c) => ({ ...c, start: text.toLowerCase().indexOf(flat(c.quote).toLowerCase()) }))
            .filter((c) => c.start !== -1);
          state.saved.push({
            id: idOf(doc), path: pathOf(doc), title: doc.title, summary: digest.summary, topics: digest.topics, claims,
            digestedAt: new Date().toISOString(),
          });
          setTimeout(() => emit('knowledge-changed', { sourceId: idOf(doc) }), 0);
          return { id: idOf(doc), kept: claims.length, dropped: digest.claims.length - claims.length };
        },
        knowledge_mark_skipped: () => null,
        knowledge_topics: (a) => {
          const query = typeof a?.query === 'string' ? a.query.toLowerCase() : '';
          return topicNames()
            .filter((name) => name.toLowerCase().includes(query))
            .map(summaryOf)
            .sort((x, y) => y.sourceCount - x.sourceCount || x.name.localeCompare(y.name));
        },
        knowledge_topic: (a) => {
          const name = String(a?.name);
          const sources = state.saved.filter((s) => s.topics.some((t) => t.name === name));
          if (sources.length === 0) return null;
          const others = new Map<string, number>();
          for (const s of sources) for (const t of s.topics) if (t.name !== name) others.set(t.name, (others.get(t.name) ?? 0) + 1);
          return {
            name,
            kind: summaryOf(name).kind,
            claims: sources.flatMap((s) =>
              s.claims.filter((c) => c.topics.includes(name)).map((c) => ({ text: c.text, quote: c.quote, start: c.start, source: ref(s) })),
            ),
            sources: sources.map(ref),
            related: [...others].map(([other, shared]) => ({ name: other, kind: summaryOf(other).kind, shared })),
            // What the backend always sends: no name merged into this topic,
            // an identity for this set of claims, and no stored check.
            merged: [],
            fingerprint: `fp-${name}-${sources.length}`,
            check: null,
          };
        },
        // Every word of the query, in the claim, its quote or its title.
        knowledge_search: (a) => {
          const words = wordsOf(String(a?.query ?? ""));
          if (words.length === 0) return [];
          return allClaims()
            .filter((c) => words.every((word) => `${c.text} ${c.quote} ${c.source.title}`.toLowerCase().includes(word)))
            .slice(0, Number(a?.limit ?? 10));
        },
        // A claim that has a word meaning the same as one of the query's.
        knowledge_search_meaning: (a) => {
          if (!state.meaning.installed) return [];
          const wanted = wordsOf(String(a?.query ?? "")).flatMap((word) => ALIKE[word] ?? []);
          return allClaims()
            .filter((c) => wanted.some((word) => `${c.text} ${c.quote}`.toLowerCase().includes(word)))
            .slice(0, Number(a?.limit ?? 10));
        },
        knowledge_meaning_status: () => meaningStatus(),
        knowledge_meaning_prepare: () => state.meaning.installed,
        knowledge_meaning_download: () =>
          new Promise<null>((resolve) => {
            state.meaning.downloading = true;
            setTimeout(() => emit("knowledge-meaning-download-progress", { downloaded: MODEL_BYTES / 2, total: MODEL_BYTES }), 150);
            setTimeout(() => {
              state.meaning = { installed: true, downloading: false };
              resolve(null);
              const total = allClaims().length;
              emit("knowledge-meaning-progress", { preparing: false, prepared: total, total });
            }, 900);
          }),
        knowledge_meaning_cancel_download: () => false,
        knowledge_meaning_remove: () => {
          state.meaning = { installed: false, downloading: false };
          return null;
        },
        knowledge_topic_map: () => {
          const topics = (handlers.knowledge_topics(undefined) as Array<{ name: string }>);
          const shared = new Map<string, number>();
          for (const s of state.saved) {
            const names = s.topics.map((t) => t.name);
            for (const a of names) for (const b of names) {
              if (topics.findIndex((t) => t.name === a) < topics.findIndex((t) => t.name === b)) {
                shared.set(`${a}\n${b}`, (shared.get(`${a}\n${b}`) ?? 0) + 1);
              }
            }
          }
          const links = [...shared].map(([key, count]) => ({ a: key.split('\n')[0], b: key.split('\n')[1], shared: count }));
          return { topics, links, totalTopics: topics.length, totalLinks: links.length };
        },
        knowledge_for_sources: (a) => {
          const out: Record<string, unknown> = {};
          for (const p of (a?.paths ?? []) as string[]) {
            const s = state.saved.find((x) => x.path === p);
            if (s) out[p] = { summary: s.summary, topics: s.topics.map((t) => t.name), claimCount: s.claims.length };
          }
          return out;
        },
      };

      const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Args) => Promise<unknown> } }).__TAURI_INTERNALS__;
      const original = internals.invoke;
      internals.invoke = async (cmd: string, args?: Args) => {
        if (cmd.startsWith('knowledge_') || cmd === 'ai_chat_stream') state.calls.push({ cmd, args });
        const handler = handlers[cmd];
        if (handler) {
          const result = handler(args);
          if (result !== undefined) return result;
        }
        return original(cmd, args);
      };
    },
    { docs: options.docs, INBOX },
  );
  await page.goto('/');
  await expect(page.getByTestId('inbox-row').first()).toBeVisible({ timeout: 20_000 });
}

async function savedCount(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __KNOW__: { saved: unknown[] } }).__KNOW__.saved.length);
}

async function calls(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __KNOW__: { calls: Array<{ cmd: string }> } }).__KNOW__.calls.map((c) => c.cmd));
}

async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

test.describe('Knowledge', () => {
  test('an Inbox capture is read by itself, and a claim opens its source at the quoted passage', async ({ page }) => {
    await openApp(page, { docs: [PANELS, GRID] });

    // Nobody asked: the two captures are read in the background.
    await expect.poll(() => savedCount(page), { timeout: 30_000 }).toBe(2);

    await page.getByTestId('knowledge-row').click();
    await expect(page.getByTestId('knowledge-view')).toBeVisible();
    // 3 claims were offered for the two documents; the invented one is gone.
    await expect(page.getByTestId('knowledge-counts')).toHaveText('3 topics · 2 documents · 2 claims');
    await expect(page.getByTestId('knowledge-status-line')).toHaveText('Everything readable in the Inbox has been read.');
    await expect(page.getByTestId('knowledge-used-today')).toHaveText('2 of 30 read today');
    const rows = page.getByTestId('knowledge-topic-row');
    await expect(rows).toHaveCount(3);
    // The topic both documents share comes first.
    await expect(rows.first()).toContainText('Solar power');
    await expect(rows.first()).toContainText('2 documents');
    await shot(page, '1-topics');

    await rows.first().click();
    const topic = page.getByTestId('knowledge-topic');
    await expect(topic.getByRole('heading', { level: 1 })).toHaveText('Solar power');
    // Claims sit under the document they came from.
    const groups = page.getByTestId('knowledge-source-group');
    await expect(groups).toHaveCount(2);
    await expect(groups.filter({ hasText: 'Panels in winter' }).getByTestId('knowledge-claim')).toHaveCount(1);
    await expect(topic).not.toContainText('Panels work better at night');
    await shot(page, '2-topic');

    // The whole point: from the claim to the passage.
    await groups.filter({ hasText: 'Panels in winter' }).getByTestId('knowledge-claim').click();
    await expect(page.getByTestId('knowledge-view')).toBeHidden();
    const body = page.getByLabel('Rendered HTML: Panels in winter.html');
    await expect(body).toContainText('In the north');

    await expect
      .poll(() =>
        page.evaluate(() => {
          const highlights = (CSS as unknown as { highlights: Map<string, Iterable<Range>> }).highlights;
          const highlight = highlights.get('knowledge-quote');
          return highlight ? [...highlight].map((range) => range.toString().replace(/\s+/g, ' ')).join('|') : null;
        }),
      )
      .toBe(PANELS_QUOTE);

    // …and it is on screen, in a document where it starts ~40 paragraphs down.
    const placement = await page.evaluate(() => {
      const highlights = (CSS as unknown as { highlights: Map<string, Iterable<Range>> }).highlights;
      const [range] = [...highlights.get('knowledge-quote')!];
      const rect = range.getBoundingClientRect();
      const scroller = document.querySelector('[data-doc-scroll]') as HTMLElement;
      const frame = scroller.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, frameTop: frame.top, frameBottom: frame.bottom, scrolled: scroller.scrollTop };
    });
    expect(placement.scrolled).toBeGreaterThan(MIN_SCROLL_PX);
    expect(placement.top).toBeGreaterThanOrEqual(placement.frameTop);
    expect(placement.bottom).toBeLessThanOrEqual(placement.frameBottom);
    await shot(page, '3-source-at-quote');

    // Coming back, Knowledge is where it was left.
    await page.getByTestId('knowledge-row').click();
    await expect(page.getByTestId('knowledge-topic').getByRole('heading', { level: 1 })).toHaveText('Solar power');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('knowledge-topics')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('knowledge-view')).toBeHidden();
  });

  test('the map draws the topics and what they share, and leads to a topic', async ({ page }) => {
    await openApp(page, { docs: [PANELS, GRID] });
    await expect.poll(() => savedCount(page), { timeout: 30_000 }).toBe(2);

    await page.getByTestId('knowledge-row').click();
    await page.getByTestId('knowledge-view-map').click();
    const map = page.getByTestId('knowledge-map');
    await expect(map).toBeVisible();
    await expect(page.getByTestId('knowledge-map-node')).toHaveCount(3);
    // Every name on the ring is inside the picture. Measured by the page
    // itself: Playwright's own boundingBox() puts a rotated, end-anchored
    // SVG name about 145 px too far left in WebKit, where the page (and a
    // screenshot) has it in the same place as Chromium does.
    const ring = page.getByTestId('knowledge-map-ring');
    const outside = await ring.evaluate((svg) => {
      const box = svg.getBoundingClientRect();
      return Array.from(svg.querySelectorAll('text'))
        .map((label) => ({ name: label.textContent, at: label.getBoundingClientRect() }))
        .filter(
          ({ at }) =>
            at.width === 0 ||
            at.left < box.left - 1 ||
            at.right > box.right + 1 ||
            at.top < box.top - 1 ||
            at.bottom > box.bottom + 1,
        )
        .map(({ name }) => name);
    });
    expect(outside).toEqual([]);
    await expect(ring.locator('text')).toHaveCount(3);
    await shot(page, '5-map');

    await page.locator('[data-testid="knowledge-map-node"][data-name="Solar power"]').click();
    const picked = page.getByTestId('knowledge-map-picked');
    await expect(picked).toContainText('Solar power');
    await expect(picked.getByTestId('knowledge-map-shared')).toHaveCount(2);
    await shot(page, '6-map-picked');

    await page.getByTestId('knowledge-map-open').click();
    await expect(page.getByTestId('knowledge-topic').getByRole('heading', { level: 1 })).toHaveText('Solar power');
    await page.getByTestId('knowledge-back').click();
    await expect(map).toBeVisible();
  });

  test('the search box finds claims, and by meaning once its model has been downloaded', async ({ page }) => {
    await openApp(page, { docs: [PANELS, GRID] });
    await expect.poll(() => savedCount(page), { timeout: 30_000 }).toBe(2);
    await page.getByTestId('knowledge-row').click();

    // The model is offered, with what it costs and where it comes from.
    const line = page.getByTestId('knowledge-meaning-line');
    await expect(line).toHaveText('A 120 MB download from Hugging Face: Multilingual MiniLM, Apache-2.0.');
    await shot(page, '11-meaning-offer');

    // By its words, a claim is found without any model.
    const box = page.getByTestId('knowledge-filter');
    const found = page.getByTestId('knowledge-found');
    await box.fill('tariff');
    await expect(found).toHaveCount(1);
    await expect(found.first()).toContainText('Since 2025 the tariff rewards midday export.');
    await expect(found.first()).toHaveAttribute('data-by-meaning', 'false');

    // A question in other words finds nothing yet.
    const question = 'how do panels do in winter';
    await box.fill(question);
    await expect(page.getByTestId('knowledge-no-match')).toBeVisible();
    await expect(found).toHaveCount(0);

    await page.getByTestId('knowledge-meaning-download').click();
    await expect(line).toContainText('Downloading:');
    await expect(page.getByTestId('knowledge-meaning-cancel')).toBeVisible();
    await expect(line).toHaveText('Ready. 2 claims can be found by meaning.', { timeout: 10_000 });

    // The same question, still in the box, now has an answer.
    await expect(found).toHaveCount(1);
    await expect(found.first()).toContainText('Output halves in December and stops under snow.');
    await expect(found.first()).toContainText('Panels in winter · similar in meaning');
    await expect(found.first()).toHaveAttribute('data-by-meaning', 'true');
    await found.first().scrollIntoViewIfNeeded();
    await shot(page, '12-meaning-found');

    // And it leads to the passage like any other claim.
    await found.first().click();
    await expect(page.getByTestId('knowledge-view')).toBeHidden();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const highlights = (CSS as unknown as { highlights: Map<string, Iterable<Range>> }).highlights;
          const highlight = highlights.get('knowledge-quote');
          return highlight ? [...highlight].map((range) => range.toString().replace(/\s+/g, ' ')).join('|') : null;
        }),
      )
      .toBe(PANELS_QUOTE);

    // Removing the model takes the offer back to where it started.
    await page.getByTestId('knowledge-row').click();
    await page.getByTestId('knowledge-meaning-remove').click();
    await expect(page.getByTestId('knowledge-meaning-download')).toBeVisible();
    await expect(found).toHaveCount(0);
  });

  test('the Inbox shows what was learned from an item, and its topics lead into Knowledge', async ({ page }) => {
    await openApp(page, { docs: [PANELS] });
    await page.getByTestId('inbox-row').first().click();
    const row = page.getByRole('listbox', { name: 'Inbox' }).getByTestId('inbox-row').filter({ hasText: 'Panels in winter' });
    // Before it is read: the page's own opening lines.
    await expect(row.getByTestId('inbox-row-summary')).toHaveText('The page’s own opening lines.');

    await expect.poll(() => savedCount(page), { timeout: 30_000 }).toBe(1);
    await expect(row.getByTestId('inbox-row-summary')).toHaveText('How a rooftop array in the north performs through the winter months.');
    await shot(page, '4-inbox-row');

    await row.getByTestId('inbox-row-topics').getByRole('button', { name: 'Winter' }).click();
    await expect(page.getByTestId('knowledge-topic').getByRole('heading', { level: 1 })).toHaveText('Winter');
  });

  test('the document it sends is marked as data, and known topics are offered for reuse', async ({ page }) => {
    await openApp(page, { docs: [PANELS, GRID] });
    await expect.poll(() => savedCount(page), { timeout: 30_000 }).toBe(2);
    const prompts = await page.evaluate(() => (window as unknown as { __KNOW__: { prompts: string[] } }).__KNOW__.prompts);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('In the north, production fell by half');
    // The second document is read knowing what the first was about.
    expect(prompts[1]).toContain('Solar power');
    expect(prompts[1]).toContain('Winter');
  });

  test('stops at the daily limit and says so', async ({ page }) => {
    await openApp(page, { docs: [PANELS, GRID], dailyLimit: 1 });
    await expect.poll(() => savedCount(page), { timeout: 30_000 }).toBe(1);

    await page.getByTestId('knowledge-row').click();
    await expect(page.getByTestId('knowledge-status-line')).toContainText("Today's limit is reached");
    await expect(page.getByTestId('knowledge-used-today')).toHaveText('1 of 1 read today');
    await expect(page.getByTestId('knowledge-read-now')).toBeDisabled();

    // Raising it is the remedy, right there.
    await page.getByTestId('knowledge-daily-limit').fill('5');
    await expect(page.getByTestId('knowledge-read-now')).toBeEnabled();
    await page.getByTestId('knowledge-read-now').click();
    await expect.poll(() => savedCount(page), { timeout: 15_000 }).toBe(2);
    await expect(page.getByTestId('knowledge-counts')).toContainText('2 documents');
  });

  test('without an AI connection nothing is sent, and the screen says what to do', async ({ page }) => {
    await openApp(page, { docs: [PANELS], connection: false });
    await page.getByTestId('knowledge-row').click();
    await expect(page.getByTestId('knowledge-status-line')).toContainText('Add an AI connection', { timeout: 15_000 });
    await expect(page.getByTestId('knowledge-empty')).toBeVisible();
    expect(await calls(page)).not.toContain('ai_chat_stream');
  });

  test('with the Labs flag off there is no row and not one command', async ({ page }) => {
    await openApp(page, { docs: [PANELS], flag: false });
    // Longer than the settle delay the reading waits before it starts.
    await page.waitForTimeout(6_000);
    await expect(page.getByTestId('knowledge-row')).toHaveCount(0);
    expect(await calls(page)).toEqual([]);
  });
});
