/**
 * Shell contract for the detail pages.
 *
 * String level: one in-flow toolbar, the fixed action cluster is gone, the
 * CSP line is untouched, the helpers escape what they interpolate.
 *
 * Behaviour level (headless Chrome, page loaded from a file:// URL, every
 * other request aborted): what the three detail pages rely on — the toolbar
 * adopts the media toggle a page placed in its body and that toggle keeps
 * working, the page's first <h1> becomes the toolbar title, and the toolbar
 * and retry buttons post the messages the extension host handles.
 *
 * The browser tests skip when the Chrome binary is not installed.
 */
import * as assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { after, test } from 'node:test';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { errorHtml, loadingHtml, shellHtml } from '../../src/detail/webviewCommon';
import { t } from '../../src/i18n';

const CHROME = '/home/cyril/chrome/linux-153.0.8010.47/chrome-linux64/chrome';
const CSP_SOURCE = 'https://file+.vscode-resource.vscode-cdn.net';
const PAGE_URL = '/matches/1234567/team-a-vs-team-b';
const NO_CHROME = !existsSync(CHROME) && `chrome not installed at ${CHROME}`;

test('shellHtml: one in-flow toolbar at the top of <body>, no fixed action cluster', () => {
  const html = shellHtml('Team A vs Team B | HLTV', '<h1>Team A</h1>', CSP_SOURCE, PAGE_URL);
  const toolbarAt = html.indexOf('<header class="toolbar" role="toolbar"');
  assert.ok(toolbarAt > 0, 'toolbar header missing');
  assert.ok(toolbarAt < html.indexOf('<h1>Team A</h1>'), 'toolbar must precede the page body');
  assert.ok(!html.includes('page-actions'), 'the fixed .page-actions block must be gone');
  assert.ok(!/position:\s*fixed/.test(html), 'nothing in the shell may be position: fixed');
  assert.match(html, /<header class="toolbar" role="toolbar" aria-label="[^"]+">/);
  // buttons keep their ids, tooltips and labels
  assert.match(html, /<button id="btnRefresh"[^>]*title="[^"]+" aria-label="[^"]+"/);
  assert.match(html, /<button id="btnOpenHLTV"[^>]*title="[^"]+" aria-label="[^"]+"/);
  assert.ok(html.indexOf('id="btnRefresh"') < html.indexOf('id="btnOpenHLTV"'), 'refresh before open');
  // the host contract is unchanged
  assert.ok(html.includes("postMessage({ type: 'openLink', url: 'https://www.hltv.org" + PAGE_URL + "' })"));
  assert.ok(html.includes("postMessage({ type: 'refreshPage' })"));
  assert.match(html, /function vsApi\(\)/);
});

test('shellHtml: the Content-Security-Policy line is exactly the one the pages shipped with', () => {
  const html = shellHtml('x', '', CSP_SOURCE, PAGE_URL);
  assert.ok(
    html.includes(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${CSP_SOURCE} https: data: vscode-webview-resource: vscode-file:; font-src https: data:; style-src ${CSP_SOURCE} 'unsafe-inline'; script-src ${CSP_SOURCE} 'unsafe-inline'; frame-src https:;">`,
    ),
  );
});

test('shellHtml: no refresh/open buttons without a page url, title text and html class kept', () => {
  const html = shellHtml('加载中…', loadingHtml(t('match.loadingPage')), CSP_SOURCE);
  // (the script still mentions both ids — null-guarded, as before)
  assert.ok(!/<button[^>]*id="btn(Refresh|OpenHLTV)"/.test(html), 'no refresh/open buttons');
  assert.ok(html.includes('<div class="toolbar-actions"></div>'), 'the action group is empty');
  assert.ok(html.includes('<title>加载中…</title>'));
  assert.ok(html.includes('<html lang="zh-CN">'));
  const themed = shellHtml('x', '', CSP_SOURCE, undefined, 'night-theme');
  assert.ok(themed.includes('<html lang="zh-CN" class="night-theme">'));
  // the toolbar label drops the " | HLTV" suffix the pages add to document titles
  const labelled = shellHtml('Team A vs Team B | HLTV', '', CSP_SOURCE, PAGE_URL);
  assert.match(labelled, /class="toolbar-title-text" title="Team A vs Team B \| HLTV">Team A vs Team B<\/span>/);
});

test('loadingHtml / errorHtml: escape every interpolated string, retry goes through data-action', () => {
  const loading = loadingHtml('<img src=x onerror=alert(1)> & "quoted"');
  assert.ok(!loading.includes('<img'));
  assert.ok(loading.includes('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;quoted&quot;'));
  assert.match(loading, /class="loading-state" role="status"/);
  assert.match(loading, /<p class="meta">/);
  assert.equal((loading.match(/class="skeleton/g) ?? []).length >= 3, true);

  const plain = errorHtml('<b>Title</b>', 'line 1\nline 2 & <more>');
  assert.ok(plain.includes('&lt;b&gt;Title&lt;/b&gt;'));
  assert.ok(plain.includes('line 1\nline 2 &amp; &lt;more&gt;'), 'detail is kept verbatim (the block renders it pre-wrap)');
  assert.ok(!plain.includes('data-action="retry"'), 'no retry button unless asked for');
  assert.match(plain, /class="error-state" role="alert"/);

  const retry = errorHtml('Failed', '', { retry: true });
  assert.match(retry, /<button type="button" class="btn btn-primary" data-action="retry">/);
  assert.ok(retry.includes(`<span>${t('page.refresh')}</span>`));
  assert.ok(!retry.includes('<p class="meta"></p>'), 'no empty detail paragraph');
});

// ---- behaviour in a real browser ----------------------------------------

let browser: Browser | null = null;
let dir = '';
after(async () => {
  await browser?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function openPage(html: string): Promise<Page> {
  if (!browser) browser = await chromium.launch({ headless: true, executablePath: CHROME, args: ['--no-sandbox'] });
  dir = dir || mkdtempSync(path.join(os.tmpdir(), 'hltv-shell-test-'));
  const file = path.join(dir, `${Math.random().toString(36).slice(2)}.html`);
  writeFileSync(file, html);
  const context = await browser.newContext({ viewport: { width: 768, height: 600 } });
  await context.addInitScript(() => {
    const posted: unknown[] = [];
    (window as unknown as { __posted: unknown[] }).__posted = posted;
    (window as unknown as { acquireVsCodeApi: unknown }).acquireVsCodeApi = () => ({ postMessage: (m: unknown) => posted.push(m) });
  });
  const page = await context.newPage();
  const foreign: string[] = [];
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith('file:')) return route.continue();
    foreign.push(url);
    return route.abort();
  });
  (page as Page & { __foreign: string[] }).__foreign = foreign;
  await page.goto(`file://${file}`, { waitUntil: 'load' });
  return page;
}

/** The toggle handler newsPage.ts / eventPage.ts install on their button. */
const TOGGLE_HANDLER = `<script>
document.getElementById('mediaToggle').addEventListener('click', function (e) {
  var btn = e.currentTarget;
  var turnOn = btn.dataset.on !== '1';
  btn.dataset.on = turnOn ? '1' : '0';
  btn.textContent = turnOn ? 'Hide media 3/12' : 'Load media';
  btn.classList.toggle('active', turnOn);
  document.body.classList.toggle('media-on', turnOn);
});
</script>`;

test(
  'chrome: the toolbar adopts the news-page toggle and the first h1, and the toggle keeps working',
  { skip: NO_CHROME, timeout: 60000 },
  async () => {
    // exactly what buildNativeNewsHtml emits first: the toggle, then the headline
    const page = await openPage(shellHtml('Headline | HLTV', `<button id="mediaToggle" class="media-toggle" data-on="0">Load media</button><h1>Headline</h1><p class="meta">author</p>${TOGGLE_HANDLER}`, CSP_SOURCE, PAGE_URL));
    const before = await page.evaluate(() => {
      const toggle = document.getElementById('mediaToggle');
      const actions = document.querySelector('body > .toolbar .toolbar-actions');
      return {
        inActions: toggle?.parentElement === actions,
        first: actions?.firstElementChild === toggle,
        beforeRefresh: toggle?.nextElementSibling?.id === 'btnRefresh',
        pressed: toggle?.getAttribute('aria-pressed'),
        title: document.querySelector('body > .toolbar .toolbar-title h1')?.textContent,
        fallbackGone: !document.querySelector('body > .toolbar .toolbar-title-text'),
        bodyH1Left: document.querySelectorAll('body > h1').length,
      };
    });
    assert.deepEqual(before, { inActions: true, first: true, beforeRefresh: true, pressed: 'false', title: 'Headline', fallbackGone: true, bodyH1Left: 0 });

    await page.click('#mediaToggle');
    const after = await page.evaluate(() => {
      const toggle = document.getElementById('mediaToggle');
      return {
        on: toggle?.dataset.on,
        text: toggle?.textContent,
        active: toggle?.classList.contains('active'),
        pressed: toggle?.getAttribute('aria-pressed'),
        mediaOn: document.body.classList.contains('media-on'),
        stillInToolbar: toggle?.parentElement?.classList.contains('toolbar-actions'),
      };
    });
    assert.deepEqual(after, { on: '1', text: 'Hide media 3/12', active: true, pressed: 'true', mediaOn: true, stillInToolbar: true });
    assert.deepEqual((page as Page & { __foreign: string[] }).__foreign, []);
  },
);

test(
  'chrome: a toggle placed further down the body (event-page logoToggle) is adopted as well',
  { skip: NO_CHROME, timeout: 60000 },
  async () => {
    const body = '<h1>Event</h1><p class="meta">meta</p><h2>Teams</h2><div><button id="logoToggle" class="media-toggle" data-on="0">Show logos</button></div><p>after</p>';
    const page = await openPage(shellHtml('Event | HLTV', body, CSP_SOURCE, '/events/7/x'));
    const state = await page.evaluate(() => {
      const toggle = document.getElementById('logoToggle');
      const actions = document.querySelector('body > .toolbar .toolbar-actions');
      return { adopted: toggle?.parentElement === actions, order: Array.from(actions?.children ?? []).map((el) => el.id), leftBehind: document.querySelectorAll('body .media-toggle:not(.toolbar .media-toggle)').length };
    });
    assert.deepEqual(state, { adopted: true, order: ['logoToggle', 'btnRefresh', 'btnOpenHLTV'], leftBehind: 0 });
  },
);

test(
  'chrome: without an h1 the toolbar shows the document title; a narrow panel never overflows horizontally',
  { skip: NO_CHROME, timeout: 60000 },
  async () => {
    const long = 'A very long document title without any h1 that has to shrink and ellipsize next to the buttons';
    const page = await openPage(shellHtml(`${long} | HLTV`, loadingHtml(t('match.loadingPage')), CSP_SOURCE, PAGE_URL));
    await page.setViewportSize({ width: 360, height: 600 });
    const state = await page.evaluate(() => {
      const label = document.querySelector('body > .toolbar .toolbar-title-text');
      const style = label ? getComputedStyle(label) : null;
      const t = document.querySelector('body > .toolbar .toolbar-title')!.getBoundingClientRect();
      const a = document.querySelector('body > .toolbar .toolbar-actions')!.getBoundingClientRect();
      return {
        text: label?.textContent,
        overflow: style?.overflow,
        ellipsis: style?.textOverflow,
        nowrap: style?.whiteSpace,
        labelTruncated: label ? label.scrollWidth > label.clientWidth : null,
        titleLines: Math.round(t.height / 30),
        stacked: a.top >= t.bottom - 0.5,
        scrollWidth: document.documentElement.scrollWidth,
      };
    });
    assert.equal(state.text, long);
    assert.deepEqual([state.overflow, state.ellipsis, state.nowrap], ['hidden', 'ellipsis', 'nowrap']);
    assert.equal(state.labelTruncated, true, 'a long label is ellipsized, not clipped or wrapped');
    assert.equal(state.titleLines, 1);
    assert.equal(state.stacked, true, 'on a narrow panel the actions sit on their own row under the title');
    assert.ok(state.scrollWidth <= 360, `page scrolls horizontally: ${state.scrollWidth}`);
  },
);

test(
  'chrome: toolbar buttons and errorHtml() retry post refreshPage / openLink; keyboard reaches the toolbar',
  { skip: NO_CHROME, timeout: 60000 },
  async () => {
    const page = await openPage(shellHtml('Failed to load', errorHtml(t('page.loadFailed'), 'boom', { retry: true }), CSP_SOURCE, PAGE_URL));
    const posted = (): Promise<unknown[]> => page.evaluate(() => (window as unknown as { __posted: unknown[] }).__posted);

    // keyboard first, while nothing has been focused yet: the toolbar is the
    // first tab stop, arrows move between its buttons, Enter activates
    await page.keyboard.press('Tab');
    const focused = await page.evaluate(() => ({ id: document.activeElement?.id, visible: document.activeElement?.matches(':focus-visible') }));
    assert.deepEqual(focused, { id: 'btnRefresh', visible: true });
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'btnOpenHLTV');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'btnRefresh', 'ArrowLeft moves back');
    await page.keyboard.press('Enter');
    assert.deepEqual(await posted(), [{ type: 'refreshPage' }], 'Enter on the focused button activates it');

    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.click('[data-action="retry"]');
    assert.deepEqual(await posted(), [{ type: 'refreshPage' }, { type: 'refreshPage' }]);
    assert.equal(await page.locator('[data-action="retry"]').isDisabled(), true, 'retry disables itself: the reload replaces the page');
    // a disabled button takes no further clicks
    await page.locator('[data-action="retry"]').click({ force: true });
    assert.equal((await posted()).length, 2);

    // retry blocks a page injects later are covered by the same delegated listener
    await page.evaluate((html) => document.body.insertAdjacentHTML('beforeend', html), errorHtml('Module failed', 'x', { retry: true }));
    await page.locator('[data-action="retry"]').nth(1).click();
    assert.equal((await posted()).length, 3);

    await page.click('#btnOpenHLTV');
    assert.deepEqual((await posted()).slice(3), [{ type: 'openLink', url: 'https://www.hltv.org' + PAGE_URL }]);
  },
);

test(
  'layout report: answered only to the host\'s __layout request — overflow, theme, toolbar, slots; a media request turns the page\'s toggle first',
  { skip: NO_CHROME, timeout: 60000 },
  async () => {
    const page = await openPage(
      shellHtml(
        'Report | HLTV',
        `<button id="mediaToggle" class="media-toggle" data-on="0">Load media</button><h1>Report</h1><div class="wide" style="width:1500px;height:4px"></div><span class="hltv-native"><span class="media-slot is-box" data-kind="image" data-state="loaded"></span><span class="media-slot" data-kind="image" data-state="idle"></span><img src="https://xyz.vscode-webview.net/vscode-resource/a.png"><img src="https://img-cdn.hltv.org/b.png"></span>${TOGGLE_HANDLER}`,
        CSP_SOURCE,
        PAGE_URL,
      ),
    );
    /** A message of the page → host protocol; a layout report as webviewCommon.ts writes it. */
    interface Layout {
      heading: string;
      loading: boolean;
      width: number;
      scrollWidth: number;
      offenders?: string[];
      themeClass: string;
      darkScheme: boolean;
      error: string;
      empty: string;
      notice: string;
      font: string;
      images: { total: number; remote: number; proxied: number };
      toolbar: string[];
      slots: Record<string, number>;
    }
    interface Posted {
      type: string;
      id?: number;
      report?: Layout;
    }
    const posted = (): Promise<Posted[]> => page.evaluate((): Posted[] => (window as unknown as { __posted: Posted[] }).__posted);
    const ask = (message: unknown): Promise<void> => page.evaluate((m) => window.postMessage(m, '*'), message);
    /** Waits for the report of request `id` and hands back everything posted so far. */
    const answered = async (id: number): Promise<{ messages: Posted[]; report: Layout | undefined }> => {
      await page.waitForFunction((n) => (window as unknown as { __posted: Posted[] }).__posted.some((m) => m.id === n), id, { timeout: 5000 });
      const messages = await posted();
      return { messages, report: messages.find((m) => m.id === id)?.report };
    };

    // a message of another name is not a request
    await ask({ type: 'layout', id: 1 });
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 0)))));
    assert.deepEqual(await posted(), [], 'nothing is posted unless the host asks');

    await ask({ type: '__layout', id: 7 });
    const { report } = await answered(7);
    assert.ok(report, 'the report carries the id of its request');
    assert.deepEqual([report.heading, report.loading, report.width], ['Report', false, 768]);
    assert.ok(Number(report.scrollWidth) >= 1500, `the 1500px element makes the ${report.scrollWidth}px wide document scroll`);
    assert.equal(report.offenders?.length, 1, 'what sticks out of the page, by element — the page\'s own padding is not an offender');
    assert.match(String(report.offenders?.[0]), /^div\.wide right=\d+$/);
    assert.deepEqual([report.themeClass, report.darkScheme, report.error, report.empty, report.notice], ['', false, '', '', '']);
    assert.equal(typeof report.font, 'string');
    // a proxied file comes from the webview's own origin, a direct load from anywhere else (both aborted here: counted as broken)
    assert.deepEqual([report.images.total, report.images.remote, report.images.proxied], [2, 1, 1], 'what a media-on page is judged by');
    assert.deepEqual([report.toolbar, report.slots], [['mediaToggle', 'btnRefresh', 'btnOpenHLTV'], { loaded: 1, idle: 1 }]);

    await ask({ type: '__layout', id: 8, media: 'on' });
    await answered(8);
    assert.equal(await page.evaluate(() => document.getElementById('mediaToggle')?.dataset.on), '1', 'the request turned the page\'s toggle before measuring');
    assert.equal(await page.evaluate(() => document.body.classList.contains('media-on')), true);
    await ask({ type: '__layout', id: 9, media: 'on' });
    await answered(9);
    assert.equal(await page.evaluate(() => document.getElementById('mediaToggle')?.dataset.on), '1', 'already on: not flipped off');
    await ask({ type: '__layout', id: 10, media: 'off' });
    const { messages } = await answered(10);
    assert.equal(await page.evaluate(() => document.getElementById('mediaToggle')?.dataset.on), '0');
    assert.equal(messages.length, 4, 'one report per request');
  },
);

test(
  'chrome: a themeChanged message swaps the theme class in place — on <html> and on every native root that carries one',
  { skip: NO_CHROME, timeout: 60000 },
  async () => {
    const page = await openPage(shellHtml('T | HLTV', '<div class="hltv-native night-theme event-stages"><p>x</p></div><div class="hltv-native"><p>y</p></div>', CSP_SOURCE, PAGE_URL, 'night-theme'));
    const classes = (): Promise<string[]> => page.evaluate(() => [document.documentElement, ...document.querySelectorAll('.hltv-native')].map((el) => el.className.trim().split(/\s+/).sort().join(' ')));
    const tell = async (themeClass: string): Promise<void> => {
      await page.evaluate((m) => window.postMessage(m, '*'), { type: 'themeChanged', themeClass });
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 0)))));
    };
    assert.deepEqual(await classes(), ['night-theme', 'event-stages hltv-native night-theme', 'hltv-native']);
    await tell('solarized');
    assert.deepEqual(await classes(), ['night-theme', 'event-stages hltv-native night-theme', 'hltv-native'], 'an unknown theme class is ignored');
    await tell('day-theme');
    assert.deepEqual(await classes(), ['day-theme', 'day-theme event-stages hltv-native', 'hltv-native'], 'every element that carried the theme class has the new one; an unthemed root stays as it is');
    await tell('night-theme');
    assert.deepEqual(await classes(), ['night-theme', 'event-stages hltv-native night-theme', 'hltv-native'], 'and back');
  },
);
