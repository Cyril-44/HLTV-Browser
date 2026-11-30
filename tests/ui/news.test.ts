/**
 * Offline render test of the native news page.
 *
 * The REAL production path — parser → buildNativeNewsHtml → shellHtml — on
 * the REAL captures with the REAL site stylesheet, in headless Chrome from a
 * file:// document, every request intercepted and aborted. acquireVsCodeApi
 * is bridged to the real createMediaBatchHost, whose downloads come from a
 * fake fetcher returning generated PNG bytes; only asWebviewUri is replaced
 * (cache files become data: uris, which the production CSP admits).
 *
 * What is asserted, per article, colour theme and panel width:
 *   (a) nothing overflows the page horizontally,
 *   (b) with media OFF the request log holds no image; after the toggle every
 *       picture slot ends loaded (failed + a visible Retry where the fetcher
 *       fails on purpose) and the only requests are the slots' own,
 *   (c) a second batch supersedes the first: its late replies fill nothing,
 *   (d) a failed stylesheet still shows the article, under its notice,
 * plus the refresh state, the theme switch and the "no jump" placeholder.
 *
 * This is a plain Chromium page with mocked VS Code variables, not the real
 * webview: what depends on VS Code itself (its resource server, the iframe
 * embeds, the real font) is not covered here. The browser tests skip when the
 * Chrome binary or a capture is missing. The pictures are SYNTHETIC (a flat
 * colour per url); only the pages, the stylesheet and the urls are real.
 */
import * as assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import * as os from 'node:os';
import * as path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import * as vscode from 'vscode';
import { buildNativeNewsHtml } from '../../src/detail/newsPage';
import { createMediaBatchHost } from '../../src/detail/mediaBatch';
import { shellHtml } from '../../src/detail/webviewCommon';
import { parseNewsArticle } from '../../src/hltv/parse/news';
import * as media from '../../src/hltv/media';
import type { MediaFetcher } from '../../src/hltv/media';
import { formatDateTime } from '../../src/util/time';
import type { NewsDetail } from '../../src/hltv/types';

// the page strings are asserted in English (the stand-in defaults to zh-cn)
(vscode.env as { language: string }).language = 'en';

const CHROME = '/home/cyril/chrome/linux-153.0.8010.47/chrome-linux64/chrome';
const FIXTURES = path.resolve(process.cwd(), 'tests', 'fixtures');
const SHOTS = '/tmp/hltv-audit/news';
/** A vscode-cdn.net origin, the shape of the real cspSource. (The literal VS Code uses on web, "file+.vscode-resource…", has a "+" that Chrome rejects as a CSP source.) */
const CSP_SOURCE = 'https://7q4k1m2x.vscode-cdn.net';
const WIDTHS = [360, 768, 1440] as const;
const ARTICLES = ['news-46098', 'news-46080'] as const;

const NO_CHROME = !existsSync(CHROME) && `chrome not installed at ${CHROME}`;
/** Why a test on these captures has to be skipped: the first file not on this machine. */
function missing(...names: string[]): string | false {
  const absent = names.find((name) => !existsSync(path.join(FIXTURES, name)));
  return absent ? `capture absent: tests/fixtures/${absent}` : false;
}
const SKIP: string | false =
  NO_CHROME ||
  missing('html/index.json', 'html/news-46098.html', 'html/news-46080.html', 'text/hltv-everything.css', 'text/font-awesome.min.css');
const TIMEOUT = { skip: SKIP, timeout: 180_000 };

// VS Code colour variables of the Dark Modern / Light Modern defaults: the
// shell derives every one of its own tokens from them.
const DARK_VARS = `:root{--vscode-editor-background:#1e1e1e;--vscode-foreground:#cccccc;--vscode-descriptionForeground:#9d9d9d;--vscode-panel-border:#3c3c3c;--vscode-list-hoverBackground:#2a2d2e;--vscode-textLink-foreground:#3794ff;--vscode-charts-green:#89d185;--vscode-errorForeground:#f48771;--vscode-editor-font-family:monospace}`;
const LIGHT_VARS = `:root{--vscode-editor-background:#ffffff;--vscode-foreground:#3b3b3b;--vscode-descriptionForeground:#717171;--vscode-panel-border:#cecece;--vscode-list-hoverBackground:#e8e8e8;--vscode-textLink-foreground:#006ab1;--vscode-charts-green:#388a34;--vscode-errorForeground:#e51400;--vscode-editor-font-family:monospace}`;

type Theme = 'dark' | 'light';

interface Capture {
  name: string;
  url: string;
  cssUrls: string[];
}

function article(name: string): NewsDetail {
  const index = JSON.parse(readFileSync(path.join(FIXTURES, 'html', 'index.json'), 'utf8')) as Capture[];
  const capture = index.find((c) => c.name === name);
  assert.ok(capture, `no capture named ${name} in index.json`);
  const d = parseNewsArticle(readFileSync(path.join(FIXTURES, 'html', `${name}.html`), 'utf8'), capture.url.replace('https://www.hltv.org', ''));
  d.cssUrls = capture.cssUrls;
  return d;
}

/** The two sheets of every capture, in cascade order (font-awesome first, as in cssUrls). */
function siteCss(): string {
  return ['font-awesome.min.css', 'hltv-everything.css'].map((file) => readFileSync(path.join(FIXTURES, 'text', file), 'utf8')).join('\n');
}

/** Exactly what NewsDetailPage.load() hands to the shell; css '' is a failed stylesheet download. */
function renderPage(d: NewsDetail, css: string, theme: Theme): string {
  const themeClass = theme === 'dark' ? 'night-theme' : 'day-theme';
  const metaLine = [d.author, d.date ? formatDateTime(d.date) : ''].filter(Boolean).join(' · ');
  return shellHtml(
    `${d.title} | HLTV`,
    buildNativeNewsHtml(d.title, metaLine, d, css, themeClass, theme === 'dark' ? DARK_VARS : LIGHT_VARS),
    CSP_SOURCE,
    d.url,
    themeClass,
  );
}

// ---- generated pictures ----

/** A valid PNG of w × h pixels: a flat colour, a lighter band every 8 columns. */
function png(width: number, height: number, [r, g, b]: [number, number, number]): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const k = (x >> 3) % 2 ? 1.3 : 1;
      raw[row + 1 + x * 3] = Math.min(255, r * k);
      raw[row + 2 + x * 3] = Math.min(255, g * k);
      raw[row + 3 + x * 3] = Math.min(255, b * k);
    }
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typed = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typed) >>> 0);
    return Buffer.concat([length, typed, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Size the fake CDN answers with: article pictures 16:9 (the placeholder ratio), small icons otherwise. */
function sizeFor(url: string): [number, number] {
  if (url.includes('/gallerypicture/')) {
    return [640, 360];
  }
  return [32, 22];
}

function colourFor(url: string): [number, number, number] {
  let h = 0;
  for (const ch of url) {
    h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  }
  return [(h >> 16) & 255, (h >> 8) & 255, h & 255];
}

interface FakeCdn {
  fetcher: MediaFetcher;
  /** Every download, in start order, with the abort signal it was handed. */
  calls: { url: string; signal: AbortSignal | undefined }[];
  /** Answers one url with a 5xx for its next `times` downloads. */
  fail(url: string, times: number): void;
  /** Holds the downloads of these urls (those in flight and the next ones) until the returned function is called. */
  hold(urls: string[]): () => void;
}

/** The download layer media.ts asks: every call is logged, answers are generated pictures. */
function fakeCdn(): FakeCdn {
  const calls: { url: string; signal: AbortSignal | undefined }[] = [];
  const failures = new Map<string, number>();
  const gates = new Map<string, Promise<void>>();
  const fetcher: MediaFetcher = async (url, _timeoutMs, signal) => {
    calls.push({ url, signal });
    const gate = gates.get(url);
    if (gate) {
      await gate;
    }
    const left = failures.get(url) ?? 0;
    if (left > 0) {
      failures.set(url, left - 1);
      return { failure: 'http', status: 503 };
    }
    const [w, h] = sizeFor(url);
    return { base64: png(w, h, colourFor(url)).toString('base64'), contentType: 'image/png' };
  };
  return {
    fetcher,
    calls,
    fail(url, times) {
      failures.set(url, times);
    },
    hold(urls) {
      const held = urls.filter((url) => !gates.has(url));
      const release = (): void => {
        for (const url of held) {
          gates.delete(url);
        }
        resolveAll();
      };
      let resolveAll = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        resolveAll = resolve;
      });
      for (const url of held) {
        gates.set(url, gate);
      }
      return release;
    },
  };
}

// ---- the fake extension host around the real batch host ----

interface Attempt {
  url: string;
  type: string;
}

interface Harness {
  page: Page;
  cdn: FakeCdn;
  /** Every request the context tried besides the document file itself: all aborted. */
  attempted: Attempt[];
  /** Every message the page posted to the host, in order (media-batch protocol included). */
  hostMessages: Record<string, unknown>[];
  /** Every media-batch message the host posted to the page. */
  replies: Record<string, unknown>[];
  /** console errors of the page (aborted requests excluded). */
  consoleErrors: string[];
  close(): Promise<void>;
}

let browser: Browser | null = null;
let workDir = '';

before(async () => {
  if (SKIP) {
    return;
  }
  browser = await chromium.launch({ headless: true, executablePath: CHROME, args: ['--no-sandbox'] });
  workDir = mkdtempSync(path.join(os.tmpdir(), 'hltv-news-ui-'));
  mkdirSync(SHOTS, { recursive: true });
});

after(async () => {
  await browser?.close();
  if (workDir) {
    rmSync(workDir, { recursive: true, force: true });
  }
});

function fileDataUri(file: string): string {
  return `data:image/png;base64,${readFileSync(file).toString('base64')}`;
}

/** Polls the Node side (the page → host bridge answers a tick after a click). */
async function waitFor(what: string, cond: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !cond(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(cond(), what);
}

async function open(html: string, cdn: FakeCdn, width: number): Promise<Harness> {
  assert.ok(browser);
  const file = path.join(workDir, `${Math.random().toString(36).slice(2)}.html`);
  writeFileSync(file, html);
  const context: BrowserContext = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await context.newPage();
  const attempted: Attempt[] = [];
  const hostMessages: Record<string, unknown>[] = [];
  const replies: Record<string, unknown>[] = [];
  const consoleErrors: string[] = [];
  // an empty media cache per page: every picture of every page is downloaded
  media.setMediaDir(mkdtempSync(path.join(workDir, 'media-')));
  media.setMediaFetcherForTests(cdn.fetcher);

  // the panel's webview: the batch host answers on it; a cache file becomes a
  // data: uri where the real one yields a vscode-resource url
  const webview = {
    postMessage: async (msg: unknown): Promise<boolean> => {
      replies.push(msg as Record<string, unknown>);
      await page.evaluate((m) => window.postMessage(m, '*'), msg).catch(() => undefined);
      return true;
    },
    asWebviewUri: (uri: vscode.Uri): { toString(): string } => ({ toString: () => fileDataUri(uri.fsPath) }),
  } as unknown as vscode.Webview;
  const host = createMediaBatchHost(webview);
  await context.addInitScript(() => {
    const w = window as unknown as { acquireVsCodeApi: unknown; __toHost: (m: unknown) => void; __mediaLog: { id: unknown; type: unknown }[] };
    w.acquireVsCodeApi = () => ({ postMessage: (m: unknown) => w.__toHost(m) });
    // what the page really received, in order
    w.__mediaLog = [];
    window.addEventListener('message', (ev) => {
      const m = ev.data as { type?: unknown; requestId?: unknown } | null;
      if (m && typeof m === 'object' && typeof m.type === 'string' && String(m.type).startsWith('media')) {
        w.__mediaLog.push({ id: m.requestId, type: m.type });
      }
    });
  });
  await page.exposeFunction('__toHost', (msg: Record<string, unknown>) => {
    hostMessages.push(msg);
    host.handle(msg);
  });
  page.on('console', (m) => {
    // an aborted request logs "Failed to load resource": expected, everything else is a page defect
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) {
      consoleErrors.push(m.text());
    }
  });
  // the document itself comes from disk; everything else is refused and counted
  const documentUrl = `file://${file}`;
  await context.route('**/*', (route) => {
    const request = route.request();
    if (request.url() === documentUrl) {
      return route.continue();
    }
    attempted.push({ url: request.url(), type: request.resourceType() });
    return route.abort();
  });
  await page.goto(documentUrl, { waitUntil: 'load' });
  return {
    page,
    cdn,
    attempted,
    hostMessages,
    replies,
    consoleErrors,
    close: () => context.close(),
  };
}

// ---- reading the rendered page ----

function countBy(state: Record<string, number>): number {
  return Object.values(state).reduce((a, b) => a + b, 0);
}

interface SlotReport {
  image: Record<string, number>;
  embed: Record<string, number>;
  /** Every box slot (article pictures and embeds) in document order. */
  boxes: { kind: string; state: string; w: number; h: number; display: string }[];
}

function slotReport(page: Page): Promise<SlotReport> {
  return page.evaluate(() => {
    const states = (kind: string): Record<string, number> => {
      const out: Record<string, number> = {};
      document.querySelectorAll(`.hltv-native .media-slot[data-kind="${kind}"]`).forEach((slot) => {
        const state = (slot as HTMLElement).dataset.state ?? 'none';
        out[state] = (out[state] || 0) + 1;
      });
      return out;
    };
    const boxes = [...document.querySelectorAll<HTMLElement>('.hltv-native .media-slot.is-box')].map((slot) => {
      const rect = slot.getBoundingClientRect();
      return { kind: slot.dataset.kind ?? '?', state: slot.dataset.state ?? 'none', w: Math.round(rect.width), h: Math.round(rect.height), display: getComputedStyle(slot).display };
    });
    return { image: states('image'), embed: states('embed'), boxes };
  });
}

const boxHeights = (report: SlotReport): number[] => report.boxes.map((box) => box.h);

function urlsOf(page: Page, kind: 'image' | 'embed'): Promise<string[]> {
  return page.evaluate(
    (k) => [...document.querySelectorAll(`.hltv-native .media-slot[data-kind="${k}"]`)].map((slot) => (slot as HTMLElement).dataset.src ?? ''),
    kind,
  );
}

function isImageAttempt(attempt: Attempt): boolean {
  return attempt.type === 'image' || /\.(png|jpe?g|gif|webp|svg|ico)(\?|$)/i.test(attempt.url);
}

/** Waits until every picture slot is loaded or failed, then lets the batch's mediaDone land. */
async function settle(page: Page): Promise<void> {
  await page.waitForFunction(
    () => [...document.querySelectorAll('.hltv-native .media-slot[data-kind="image"]')].every((slot) => ['loaded', 'failed'].includes((slot as HTMLElement).dataset.state ?? '')),
    undefined,
    { timeout: 60_000 },
  );
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => resolve()),
        ),
      ),
  );
}

async function assertNoOverflow(page: Page, what: string): Promise<void> {
  const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
  assert.ok(size.scroll <= size.inner, `${what}: the page scrolls horizontally (${size.scroll} > ${size.inner})`);
}

function toggleLabel(page: Page): Promise<string | null> {
  return page.evaluate(() => document.getElementById('mediaToggle')?.textContent ?? null);
}

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: path.join(SHOTS, name), fullPage: true });
}

/** The next frame, twice: lets a style change reach layout before it is measured. */
const twoFrames = (page: Page): Promise<void> =>
  page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

/** The messages of one type the page posted to the host. */
function ofType(messages: Record<string, unknown>[], type: string): Record<string, unknown>[] {
  return messages.filter((m) => m.type === type);
}

/** True when every started download belongs to the highest-priority page-position group. */
function startsWithinPagePriorityGroup(downloads: string[], urls: string[]): boolean {
  const expected = urls.slice(0, downloads.length).sort();
  return downloads.slice().sort().every((url, i) => url === expected[i]);
}

// ---- (a) + (b): layout, "media off requests nothing", "media on fills every slot" ----

for (const name of ARTICLES) {
  for (const theme of ['dark', 'light'] as const) {
    test(`news ${name} ${theme}: no overflow; media off requests no image; media on fills every slot`, TIMEOUT, async () => {
      const d = article(name);
      const css = siteCss();
      for (const width of WIDTHS) {
        const cdn = fakeCdn();
        const h = await open(renderPage(d, css, theme), cdn, width);
        const what = `${name} ${theme} ${width}`;
        try {
          await twoFrames(h.page);
          await assertNoOverflow(h.page, `${what}, media off`);
          // every slot starts idle and the document is the only thing that was loaded
          const idle = await slotReport(h.page);
          assert.deepEqual(idle.image, { idle: countBy(idle.image) }, `${what}: picture slots must start idle`);
          assert.ok(countBy(idle.image) > 0, `${what}: the capture has pictures`);
          const imageAttempts = h.attempted.filter(isImageAttempt).map((a) => a.url);
          assert.deepEqual(imageAttempts, [], `${what}: image requests while media is off`);
          const otherAttempts = h.attempted.filter((a) => a.type !== 'font').map((a) => a.url);
          assert.deepEqual(otherAttempts, [], `${what}: non-font requests while media is off`);
          assert.deepEqual(h.hostMessages, [], `${what}: the page posted before any click`);
          assert.equal(cdn.calls.length, 0, `${what}: a download started before any click`);
          assert.equal(await toggleLabel(h.page), 'Load media');
          await shot(h.page, `${name}-${theme}-${width}.png`);

          // media on: the boxes are reserved before a single byte has arrived
          const urls = [...new Set(await urlsOf(h.page, 'image'))];
          const embeds = [...new Set(await urlsOf(h.page, 'embed'))];
          const release = cdn.hold(urls);
          await h.page.click('#mediaToggle');
          // measure what a rendering frame lays out (a layout forced by script
          // before the next frame reuses a stale cache after a full-page screenshot)
          await twoFrames(h.page);
          const reserved = await slotReport(h.page);
          assert.ok(reserved.boxes.length > 0, `${what}: pictures and embeds get a box`);
          assert.ok(reserved.boxes.every((box) => box.w > 0 && box.h > 0), `${what}: a box collapsed while loading: ${JSON.stringify(reserved.boxes)}`);
          assert.match((await toggleLabel(h.page)) ?? '', /^Hide media 0\/\d+$/, `${what}: the label shows progress`);
          release();
          await settle(h.page);

          const after = await slotReport(h.page);
          assert.deepEqual(after.image, { loaded: countBy(idle.image) }, `${what}: every picture slot must end loaded`);
          assert.equal(countBy(after.image), countBy(idle.image), `${what}: slots disappeared`);
          assert.deepEqual(after.embed, { loaded: countBy(after.embed) }, `${what}: every embed reports its load`);
          // the placeholder was exact: no box moved when the picture arrived
          assert.deepEqual(boxHeights(after), boxHeights(reserved), `${what}: a box changed height when its picture arrived`);
          // pictures come from the host alone; the document only ever asked for the embeds
          const asked = h.attempted.filter((a) => a.type !== 'font').map((a) => a.url);
          assert.ok(asked.every((url) => embeds.includes(url)), `${what}: requests that are not slots: ${JSON.stringify(asked)}`);
          assert.deepEqual([...new Set(asked)].sort(), embeds.slice().sort(), `${what}: every embed must have been attempted`);
          assert.deepEqual([...new Set(cdn.calls.map((c) => c.url))].sort(), urls.slice().sort(), `${what}: the host was asked for other urls than the page's pictures`);
          assert.equal(await toggleLabel(h.page), 'Hide media', `${what}: the label drops the progress once settled`);
          await assertNoOverflow(h.page, `${what}, media on`);
          assert.deepEqual(h.consoleErrors, [], `${what}: console errors`);
          // the page's first batch is always id 1
          assert.deepEqual(h.replies.filter((r) => r.type === 'mediaDone'), [{ type: 'mediaDone', requestId: 1, ok: urls.length, fail: 0 }], `${what}: one mediaDone closing the batch`);
          const ready = h.replies.filter((r) => r.type === 'mediaReady');
          assert.equal(ready.length, urls.length, `${what}: one mediaReady per url`);
          assert.ok(ready.every((r) => r.requestId === 1 && typeof r.uri === 'string' && (r.uri as string).startsWith('data:image/png;base64,')), `${what}: every ready reply carries a view uri`);
          assert.ok(h.replies.indexOf(ready[ready.length - 1]) < h.replies.findIndex((r) => r.type === 'mediaDone'), `${what}: every picture is answered before the batch closes`);
          await shot(h.page, `${name}-${theme}-${width}-media-on.png`);
        } finally {
          await h.close();
        }
      }
    });
  }
}

// ---- (b, failure half): a url the fetcher fails ends failed with a working Retry ----

test(
  'news 46098: a picture the host cannot get ends failed with a Retry that asks for that url alone',
  TIMEOUT,
  async () => {
    const d = article('news-46098');
    const cdn = fakeCdn();
    const h = await open(renderPage(d, siteCss(), 'dark'), cdn, 768);
    try {
      const urls = await urlsOf(h.page, 'image');
      const broken = urls.find((url) => url.includes('/gallerypicture/'));
      assert.ok(broken, 'the capture has an article picture');
      // both attempts of the first batch fail; the retry (third download) succeeds
      cdn.fail(broken, 2);
      await h.page.click('#mediaToggle');
      await settle(h.page);

      const failedSlots = h.page.locator(`.hltv-native .media-slot[data-kind="image"][data-state="failed"]`);
      assert.equal(await failedSlots.count(), urls.filter((url) => url === broken).length, 'exactly the slots of the broken url failed');
      const retry = failedSlots.first().locator('.slot-retry');
      assert.equal(await retry.isVisible(), true, 'the failed slot shows its Retry');
      assert.match((await failedSlots.first().locator('.slot-label').textContent()) ?? '', /could not be loaded/);
      assert.equal(await toggleLabel(h.page), 'Hide media · 1 failed');
      const failures = h.replies.filter((r) => r.type === 'mediaFailed');
      assert.deepEqual(failures.map((r) => [r.url === broken, r.reason]), [[true, 'http']]);
      await shot(h.page, 'news-46098-dark-768-media-failed.png');

      const before = cdn.calls.length;
      await retry.click();
      await waitFor('the retry reached the download layer', () => cdn.calls.length === before + 1);
      assert.equal(cdn.calls[before].url, broken, 'the retry downloads that url alone');
      const retryMsg = h.hostMessages.at(-1) as { type: string; requestId: number; urls: string[]; bypassFailureCache?: boolean };
      assert.deepEqual(
        { type: retryMsg.type, requestId: retryMsg.requestId, urls: retryMsg.urls, bypass: retryMsg.bypassFailureCache },
        { type: 'loadMedia', requestId: 2, urls: [broken], bypass: true },
        'the retry is a new batch for that url alone, past the failure memory',
      );
      await settle(h.page);
      assert.equal(await h.page.locator(`.hltv-native .media-slot[data-state="failed"]`).count(), 0, 'nothing is left failed');
      assert.equal(await toggleLabel(h.page), 'Hide media');
      assert.equal(await h.page.locator(`.hltv-native .media-slot[data-src="${broken}"] img`).count(), urls.filter((url) => url === broken).length);
    } finally {
      await h.close();
    }
  },
);

// ---- (c): a second batch supersedes the first ----

test('news 46098: a second batch while the first is in flight supersedes it — late replies fill nothing', TIMEOUT, async () => {
  const d = article('news-46098');
  const cdn = fakeCdn();
  const h = await open(renderPage(d, siteCss(), 'dark'), cdn, 768);
  try {
    const urls = [...new Set(await urlsOf(h.page, 'image'))];
    const idle = await slotReport(h.page);
    const release = cdn.hold(urls);
    await h.page.click('#mediaToggle');
    // The bridge answers a tick after the click. The download queue of media.ts
    // admits a few files at a time, so "at once" is one request carrying every
    // url and a bounded set of downloads. Disk-cache lookups can finish out of
    // order, but the downloads admitted first must still belong to the
    // highest-priority page-position group.
    await waitFor('the first batch reached the download layer', () => cdn.calls.length > 0);
    await waitFor('the first batch was posted', () => ofType(h.hostMessages, 'loadMedia').length === 1);
    const started = cdn.calls.map((call) => call.url);
    assert.ok(started.length < urls.length, `the download queue is bounded: ${started.length} of ${urls.length} started`);
    assert.ok(startsWithinPagePriorityGroup(started, urls), `the first downloads use the earliest page positions: ${JSON.stringify(started)}`);
    assert.deepEqual(ofType(h.hostMessages, 'loadMedia')[0], { type: 'loadMedia', requestId: 1, urls }, 'the first batch asks for every url at once');

    // off (cancels the first batch), on again (a new batch id) while nothing has arrived
    await h.page.click('#mediaToggle');
    await waitFor('the cancel reached the host', () => h.hostMessages.at(-1)?.type === 'cancelMedia');
    assert.ok(cdn.calls.slice(0, started.length).every((call) => call.signal?.aborted === true), 'the host aborted every waiter of the cancelled batch');
    await h.page.click('#mediaToggle');
    await waitFor('the second batch reached the download layer', () => cdn.calls.length > started.length);
    assert.deepEqual(
      { id: ofType(h.hostMessages, 'loadMedia').at(-1)?.requestId, urls: (ofType(h.hostMessages, 'loadMedia').at(-1) as { urls: string[] }).urls },
      { id: 2, urls },
      'the second batch has another id',
    );
    // only the calls that are still live: a call of the cancelled first batch
    // can still be registered in this window (its download had started before
    // the abort), and it is aborted the moment it is seen
    const restarted = cdn.calls.slice(started.length).filter((call) => call.signal?.aborted !== true).map((call) => call.url);
    assert.ok(startsWithinPagePriorityGroup(restarted, urls), `the second batch also uses the earliest page positions: ${JSON.stringify(restarted)}`);
    assert.deepEqual(h.replies, [], 'nothing of the first batch was answered while everything was held');

    // a late reply of the first batch reaches the page: it must fill nothing
    const stale = 'data:image/png;base64,' + png(4, 4, [255, 0, 0]).toString('base64');
    await h.page.evaluate(
      ({ url, uri }) => {
        window.postMessage({ type: 'mediaReady', requestId: 1, url, uri }, '*');
        window.postMessage({ type: 'mediaDone', requestId: 1, ok: 99, fail: 0 }, '*');
      },
      { url: urls[0], uri: stale },
    );
    await twoFrames(h.page);
    assert.equal(await h.page.evaluate((src) => [...document.querySelectorAll('.hltv-native .media-slot img')].filter((img) => (img as HTMLImageElement).src === src).length, stale), 0, 'a stale reply created no img');
    assert.equal(await h.page.locator('.hltv-native .media-slot[data-kind="image"][data-state="loaded"]').count(), 0, 'a stale reply loaded no slot');
    assert.match((await toggleLabel(h.page)) ?? '', /^Hide media 0\/\d+$/, 'a stale reply moved no counter');

    release();
    await settle(h.page);
    assert.equal(await h.page.evaluate((src) => [...document.querySelectorAll('.hltv-native .media-slot img')].filter((img) => (img as HTMLImageElement).src === src).length, stale), 0, 'the stale uri never reached an img');
    // nothing of batch 1 was delivered after batch 2 began
    const log = (await h.page.evaluate(() => (window as unknown as { __mediaLog: { id: unknown; type: string }[] }).__mediaLog)) as { id: unknown; type: string }[];
    const firstOfSecond = log.findIndex((m) => m.id === 2);
    assert.ok(firstOfSecond > 0, 'the second batch was answered');
    assert.ok(log.some((m) => m.id === 1 && m.type === 'mediaReady'), 'the forged reply did reach the page');
    assert.equal(log.slice(firstOfSecond).some((m) => m.id === 1), false, 'a batch-1 message arrived after batch 2 started');
    assert.deepEqual(
      log.filter((m) => m.id === 1).map((m) => m.type).sort(),
      ['mediaDone', 'mediaReady'],
      'nothing but the two forged messages ever arrived for batch 1',
    );
    assert.deepEqual(
      log.filter((m) => m.id === 2 && m.type === 'mediaDone').length,
      1,
      'batch 2 closed exactly once',
    );
    assert.deepEqual((await slotReport(h.page)).image, { loaded: countBy(idle.image) }, 'every slot was filled by the second batch');
  } finally {
    await h.close();
  }
});

// ---- the media gate also covers the site stylesheet's own images ----

test('news 46098: a background image of the site CSS is requested only while media is on', TIMEOUT, async () => {
  const d = article('news-46098');
  const cdn = fakeCdn();
  const h = await open(renderPage(d, siteCss(), 'dark'), cdn, 768);
  try {
    // `.newsdsl .news-vote.award { background-image: url(/img/static/award/section2-small.png) }` in the real sheet
    await h.page.evaluate(() => {
      const probe = document.createElement('div');
      probe.id = 'probe';
      probe.className = 'news-vote award';
      probe.style.height = '10px';
      document.querySelector('.hltv-native')!.appendChild(probe);
    });
    await twoFrames(h.page);
    const background = (): Promise<string> => h.page.evaluate(() => getComputedStyle(document.getElementById('probe')!).backgroundImage);
    assert.equal(await background(), 'none', 'media off: the site background resolves to none');
    assert.deepEqual(h.attempted.filter(isImageAttempt), [], 'media off: nothing was requested for it');

    const urls = await urlsOf(h.page, 'image');
    const release = cdn.hold(urls);
    await h.page.click('#mediaToggle');
    await twoFrames(h.page);
    const wallpaper = 'https://www.hltv.org/img/static/award/section2-small.png';
    assert.match(await background(), /section2-small\.png/, 'media on: the site background is the url again');
    assert.deepEqual(h.attempted.filter(isImageAttempt).map((a) => a.url), [wallpaper], 'media on: the background was requested once (and aborted)');
    release();
    await settle(h.page);

    await h.page.click('#mediaToggle');
    await twoFrames(h.page);
    assert.equal(await background(), 'none', 'media off again: the background is gone');
    assert.equal(h.attempted.filter(isImageAttempt).length, 1, 'no further image request');
  } finally {
    await h.close();
  }
});

// ---- (d): a failed stylesheet download ----

test('news 46098: without the stylesheet the article is still shown, under a dismissible notice with Retry', TIMEOUT, async () => {
  const d = article('news-46098');
  const h = await open(renderPage(d, '', 'dark'), fakeCdn(), 768);
  try {
    await twoFrames(h.page);
    // the title sits in the toolbar: read the whole body
    const text = await h.page.evaluate(() => document.body.textContent ?? '');
    for (const fragment of [d.title, d.author, d.intro, 'Astralis had a strong start to Dust2', 'dem0n', 'Matchpage', 'Dust2', 'Mirage', 'Expected.']) {
      assert.ok(text.includes(fragment), `plain layout lost "${fragment}"`);
    }
    assert.equal(await h.page.locator('.comments .comment').count(), d.comments.length, 'the comments are there');
    assert.equal(await h.page.locator('.hltv-native.no-site-css').count(), 1, 'the plain layout is active');
    assert.equal(await h.page.locator('style').filter({ hasText: '--newsread-color' }).count(), 0, 'no site sheet in the page');
    const notice = h.page.locator('.site-css-notice');
    assert.equal(await notice.isVisible(), true, 'the notice is shown');
    assert.match((await notice.textContent()) ?? '', /stylesheet could not be loaded/);
    await assertNoOverflow(h.page, 'plain layout');
    assert.equal(await h.page.evaluate(() => getComputedStyle(document.body).overflowY), 'visible', 'the page can scroll');
    await shot(h.page, 'news-46098-dark-768-no-css.png');

    // media still works on top of the plain layout
    await h.page.click('#mediaToggle');
    await settle(h.page);
    assert.equal(await h.page.locator('.hltv-native .media-slot[data-kind="image"][data-state="loaded"]').count(), await h.page.locator('.hltv-native .media-slot[data-kind="image"]').count());

    // Retry reloads (and shows the refreshing state above the article that stays)
    await notice.locator('[data-action="retry"]').click();
    assert.equal(h.hostMessages.at(-1)?.type, 'refreshPage');
    assert.equal(await h.page.locator('.refresh-state .status-indicator').isVisible(), true);
    assert.equal(await h.page.locator('.hltv-native').count(), 1);
    assert.equal(await h.page.locator('#btnRefresh').isDisabled(), true);

    // the cross closes the notice, nothing else
    await notice.locator('[data-action="dismiss"]').click();
    assert.equal(await h.page.locator('.site-css-notice').count(), 0);
    assert.equal(await h.page.locator('.hltv-native').count(), 1);
  } finally {
    await h.close();
  }
});

// ---- refresh keeps the old page; a failed refresh reports in place ----

test('news 46098: a refresh keeps the article on screen with a refreshing status; a failed one reports in place', TIMEOUT, async () => {
  const d = article('news-46098');
  const h = await open(renderPage(d, siteCss(), 'light'), fakeCdn(), 768);
  try {
    await h.page.click('#btnRefresh');
    assert.equal(h.hostMessages.at(-1)?.type, 'refreshPage');
    assert.equal(await h.page.locator('.refresh-state .status-indicator').isVisible(), true);
    assert.match((await h.page.locator('.refresh-state').textContent()) ?? '', /Refreshing/);
    assert.equal(await h.page.locator('#btnRefresh').isDisabled(), true);
    assert.equal(await h.page.locator('.hltv-native').count(), 1, 'the article is still on screen');
    assert.equal(await h.page.locator('.comments .comment').count(), d.comments.length);
    await shot(h.page, 'news-46098-light-768-refreshing.png');

    // the host could not reload: the page says so above the article that stays
    await h.page.evaluate(() => window.postMessage({ type: 'refreshFailed', message: 'Error: net::ERR_NAME_NOT_RESOLVED' }, '*'));
    await twoFrames(h.page);
    assert.equal(await h.page.locator('.refresh-state').count(), 0, 'the status is gone');
    assert.equal(await h.page.locator('#btnRefresh').isDisabled(), false);
    const error = h.page.locator('body > .error-state');
    assert.equal(await error.count(), 1);
    assert.match((await error.textContent()) ?? '', /net::ERR_NAME_NOT_RESOLVED/);
    assert.equal(await h.page.locator('.hltv-native').count(), 1, 'the article survived the failed refresh');
    await shot(h.page, 'news-46098-light-768-refresh-failed.png');

    // its retry starts a new refresh
    await error.locator('[data-action="retry"]').click();
    assert.equal(h.hostMessages.at(-1)?.type, 'refreshPage');
    assert.equal(await h.page.locator('.refresh-state').isVisible(), true);
    assert.equal(await h.page.locator('.hltv-native').count(), 1);
  } finally {
    await h.close();
  }
});

// ---- the HLTV theme follows the VS Code colour theme in place ----

test('news 46098: a themeChanged message switches day/night in place; anything else is ignored', TIMEOUT, async () => {
  const d = article('news-46098');
  const h = await open(renderPage(d, siteCss(), 'dark'), fakeCdn(), 768);
  try {
    const classes = (): Promise<[string, string]> =>
      h.page.evaluate(() => [document.documentElement.className, document.querySelector('.hltv-native')!.className.split(/\s+/).filter((c) => /theme/.test(c)).join(' ')]);
    assert.deepEqual(await classes(), ['night-theme', 'night-theme']);
    const link = (): Promise<string> => h.page.evaluate(() => getComputedStyle(document.querySelector('.hltv-native a')!).color);

    const nightLink = await link();
    await h.page.evaluate(() => window.postMessage({ type: 'themeChanged', themeClass: 'day-theme' }, '*'));
    assert.deepEqual(await classes(), ['day-theme', 'day-theme']);
    await twoFrames(h.page);
    assert.notEqual(await link(), nightLink, 'the article took the day colours');
    await shot(h.page, 'news-46098-light-768-switched.png');

    await h.page.evaluate(() => window.postMessage({ type: 'themeChanged', themeClass: 'night-theme' }, '*'));
    assert.deepEqual(await classes(), ['night-theme', 'night-theme']);
    await h.page.evaluate(() => window.postMessage({ type: 'themeChanged', themeClass: 'weekday-theme' }, '*'));
    await h.page.evaluate(() => window.postMessage({ type: 'themeChanged', themeClass: '<script>' }, '*'));
    assert.deepEqual(await classes(), ['night-theme', 'night-theme'], 'an unknown class is ignored');
    await twoFrames(h.page);
    assert.equal(await link(), nightLink);
  } finally {
    await h.close();
  }
});
