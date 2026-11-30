import * as assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { after, test } from 'node:test';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { buildEventHtml } from '../../src/detail/eventPage';
import { parseEventPage } from '../../src/hltv/parse/eventPage';
import type { EventDetail } from '../../src/hltv/types';
import { t } from '../../src/i18n';

const ROOT = process.cwd();
const FIX = (...parts: string[]): string => path.resolve(ROOT, 'tests', 'fixtures', ...parts);
const CHROME = '/home/cyril/chrome/linux-153.0.8010.47/chrome-linux64/chrome';
const NO_CHROME = !existsSync(CHROME) && `chrome not installed at ${CHROME}`;

let browser: Browser | null = null;
let dir = '';
let pageCount = 0;

after(async () => {
  await browser?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function eventDetail(file: string, url: string): EventDetail {
  const html = readFileSync(FIX('html', `${file}.html`), 'utf8');
  return parseEventPage(html, url);
}

async function openEvent(detail: EventDetail, width: number, css = readFileSync(FIX('text', 'hltv-everything.css'), 'utf8')): Promise<Page> {
  if (!browser) {
    browser = await chromium.launch({ headless: true, executablePath: CHROME, args: ['--no-sandbox'] });
    dir = mkdtempSync(path.join(os.tmpdir(), 'hltv-event-ui-'));
  }
  const html = buildEventHtml(detail, css, 'https://preview.invalid', detail.url, 'night-theme');
  const file = path.join(dir, `event-${pageCount++}.html`);
  writeFileSync(file, html);
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  await context.addInitScript(() => {
    const w = window as unknown as { __posted: unknown[]; acquireVsCodeApi: () => unknown };
    w.__posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (message: unknown): void => void w.__posted.push(message) });
  });
  const page = await context.newPage();
  await page.route('**/*', (route) => (route.request().url().startsWith('file:') ? route.continue() : route.abort()));
  await page.goto(`file://${file}`, { waitUntil: 'load' });
  return page;
}

test(
  'event detail: CCT keeps stage identity and links the three Detailed-view-only matches',
  { skip: NO_CHROME, timeout: 60000 },
  async () => {
    const url = '/events/9495/cct-2026-europe-series-15';
    const detail = eventDetail('event-9495-cct', url);
    const swiss = detail.stages.find((stage) => stage.kind === 'swiss');
    assert.ok(swiss);
    const onlyInDetails = swiss.matches.filter((match) => match.id !== null && match.source.includes('detailed') && !match.source.includes('visual'));
    assert.equal(onlyInDetails.length, 3);

    const page = await openEvent(detail, 768);
    assert.deepEqual(await page.locator('.event-stage').evaluateAll((els) => els.map((el) => el.getAttribute('data-stage-title'))), detail.stages.map((stage) => stage.title));
    assert.deepEqual(await page.locator('.event-stage').evaluateAll((els) => els.map((el) => el.getAttribute('data-stage-kind'))), ['bracket', 'swiss']);
    assert.equal(await page.locator('.stage-match-link').count(), swiss.matches.filter((match) => match.id !== null && match.url).length);
    for (const match of onlyInDetails) {
      assert.equal(await page.locator(`.stage-match-link[data-url="${match.url}"]`).count(), 1, `match ${match.id} stays accessible`);
    }

    const first = onlyInDetails[0];
    await page.locator('.stage-details:has(.stage-match-link) summary').click();
    await page.locator(`.stage-match-link[data-url="${first.url}"]`).click();
    assert.deepEqual(await page.evaluate(() => (window as unknown as { __posted: unknown[] }).__posted), [{ type: 'openMatch', url: first.url }]);
    await page.context().close();
  },
);

test(
  'event detail: stages and linked Swiss matches remain readable when the site stylesheet is unavailable',
  { skip: NO_CHROME, timeout: 60000 },
  async () => {
    const detail = eventDetail('event-9495-cct', '/events/9495/cct-2026-europe-series-15');
    const swiss = detail.stages.find((stage) => stage.kind === 'swiss');
    assert.ok(swiss);
    const page = await openEvent(detail, 360, '');
    assert.deepEqual(
      await page.locator('.event-stage').evaluateAll((els) => els.map((el) => el.getAttribute('data-stage-title'))),
      detail.stages.map((stage) => stage.title),
    );
    assert.equal(
      await page.locator('.stage-match-link').count(),
      swiss.matches.filter((match) => match.id !== null && match.url).length,
      'the text fallback retains every match-page link',
    );
    assert.ok(await page.locator('.event-stage').first().isVisible());
    await page.context().close();
  },
);

test(
  'event detail: Major labels its simulated Swiss stage and preserves the page stage order',
  { skip: NO_CHROME, timeout: 60000 },
  async () => {
    const url = '/events/8302/pgl-major-singapore-2026';
    const detail = eventDetail('event-8302-major', url);
    const page = await openEvent(detail, 360);
    assert.deepEqual(
      await page.locator('.event-stage').evaluateAll((els) => els.map((el) => el.getAttribute('data-stage-title'))),
      detail.stages.map((stage) => stage.title),
    );
    assert.equal(await page.locator('.event-stage[data-stage-kind="swiss"] .event-stage-note').textContent(), t('event.simulatedStage'));
    assert.equal(await page.locator('.event-stage-event').count(), detail.stageEvents.length);
    assert.ok(await page.locator('.event-stage-event-list').isVisible(), 'sibling stages are shown');
    assert.ok((await page.evaluate(() => document.documentElement.scrollWidth)) <= 360, 'the stage cards do not create page-level horizontal overflow');

    const destination = detail.stageEvents[0];
    await page.locator(`.event-stage-event[data-url="${destination.url}"]`).click();
    assert.deepEqual(await page.evaluate(() => (window as unknown as { __posted: unknown[] }).__posted), [{ type: 'openEvent', url: destination.url }]);
    await page.context().close();
  },
);

test(
  'event detail: BLAST double-elimination groups have separate headings and remain in page order',
  { skip: NO_CHROME, timeout: 60000 },
  async () => {
    const detail = eventDetail('event-8249-blast-open-porto', '/events/8249/blast-open-porto-2026');
    const page = await openEvent(detail, 480);
    const titles = await page.locator('.event-stage').evaluateAll((els) => els.map((el) => el.getAttribute('data-stage-title')));
    assert.deepEqual(titles, detail.stages.map((stage) => stage.title));
    assert.ok(titles.includes('Group A'));
    assert.ok(titles.includes('Group B'));
    assert.notEqual(titles.indexOf('Group A'), titles.indexOf('Group B'));
    assert.ok((await page.evaluate(() => document.documentElement.scrollWidth)) <= 480, 'the page stays within the panel width');
    await page.context().close();
  },
);

test(
  'event detail: Stage 2 Swiss logos fit their slots and failed logo batches can be retried',
  { skip: NO_CHROME, timeout: 60000 },
  async () => {
    const detail = eventDetail('event-9304-stage2', '/events/9304/pgl-major-singapore-2026-stage-2');
    const page = await openEvent(detail, 768);
    const slots = page.locator('.media-slot[data-kind="image"]');
    const count = await slots.count();
    assert.ok(count > 0);

    await page.locator('#logoToggle').click();
    await page.waitForFunction(() => (window as unknown as { __posted: { type: string }[] }).__posted.some((message) => message.type === 'loadMedia'));
    const firstBatch = await page.evaluate(() => (window as unknown as { __posted: { type: string; requestId: number; urls: string[] }[] }).__posted.find((message) => message.type === 'loadMedia')!);
    const svg = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="15" fill="green"/></svg>').toString('base64')}`;

    await page.evaluate(
      ({ requestId, urls, image }) => {
        urls.forEach((url, index) => window.postMessage(index === 0
          ? { type: 'mediaFailed', requestId, url, reason: 'network' }
          : { type: 'mediaReady', requestId, url, uri: image }, '*'));
        window.postMessage({ type: 'mediaDone', requestId, ok: urls.length - 1, fail: 1 }, '*');
      },
      { requestId: firstBatch.requestId, urls: firstBatch.urls, image: svg },
    );
    const retryHint = t('event.logoRetry');
    await page.waitForFunction((title) => document.getElementById('logoToggle')?.title === title, retryHint);
    assert.equal(await page.locator('.media-slot img').count(), count - (await page.locator(`.media-slot[data-src="${firstBatch.urls[0]}"]`).count()));

    await page.locator('#logoToggle').click();
    await page.locator('#logoToggle').click();
    await page.waitForFunction(() => (window as unknown as { __posted: { type: string; requestId: number }[] }).__posted.some((message) => message.type === 'loadMedia' && message.requestId === 2));
    const retry = await page.evaluate(() => (window as unknown as { __posted: { type: string; requestId: number; urls: string[]; bypassFailureCache?: boolean }[] }).__posted.find((message) => message.type === 'loadMedia' && message.requestId === 2)!);
    assert.equal(retry.bypassFailureCache, true, 'retry skips the short failure cache');

    await page.evaluate(
      ({ requestId, urls, image }) => {
        urls.forEach((url) => window.postMessage({ type: 'mediaReady', requestId, url, uri: image }, '*'));
        window.postMessage({ type: 'mediaDone', requestId, ok: urls.length, fail: 0 }, '*');
      },
      { requestId: retry.requestId, urls: retry.urls, image: svg },
    );
    await page.waitForFunction((expected) => document.querySelectorAll('.media-slot img').length === expected, count);
    const logoBounds = await page.locator('.swiss-visual-team').evaluateAll((teams) =>
      teams.flatMap((team) => {
        const slot = team.querySelector<HTMLElement>('.media-slot');
        const image = slot?.querySelector('img');
        if (!slot || getComputedStyle(slot).display === 'none' || !image) return [];
        const box = slot.getBoundingClientRect();
        const img = image.getBoundingClientRect();
        return [{ slotWidth: box.width, slotHeight: box.height, imageWidth: img.width, imageHeight: img.height }];
      }),
    );
    assert.ok(logoBounds.length > 0);
    assert.ok(logoBounds.every(({ slotWidth, slotHeight, imageWidth, imageHeight }) => imageWidth <= slotWidth + 0.5 && imageHeight <= slotHeight + 0.5), 'Swiss logos fit inside the round team icon');
    assert.equal(await page.locator('#logoToggle').getAttribute('title'), '');
    await page.context().close();
  },
);
