/**
 * Acceptance run inside a real VS Code — the Extension Development Host that
 * scripts/acceptance/run.cjs opens with --extensionTestsPath on the bundle of
 * this file. What the audit asks to be checked "in VS Code itself" runs here,
 * against the live site, in the real workbench and the real webview:
 *
 *   - the four tree views populate and no row reads "undefined" / "NaN";
 *     a live match card expands to its rows;
 *   - match pages BO1 / BO3 / BO5 / live / upcoming, two event pages (logos
 *     off, then on), results with "load more", a news article with media off
 *     and on, a page that cannot load;
 *   - every page is measured in the real webview (the page's own layout
 *     report, webviewCommon.ts) and captured by Playwright over the debug
 *     port: the window, the webview, and the whole page however long it is;
 *   - the light theme and a narrow window re-measure a page each;
 *   - the engine's status log of the run, the Cloudflare path included.
 *
 * The extension is driven through the development-time bridge
 * (src/dev/bridge.ts, `hltv._test.*`); the media toggles are clicked for real.
 * run.cjs writes acceptance.json next to this bundle: the flags.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

type Browser = import('playwright-core').Browser;
type Page = import('playwright-core').Page;
type Frame = import('playwright-core').Frame;

interface Flags {
  /** absolute directory of run.log, report.json and the captures */
  out: string;
  /** the workbench's DevTools port */
  port: number;
  /** playwright-core, as a path to require */
  playwright: string;
  /** measure the light theme too (a setting of this VS Code, of nobody else's) */
  themes: boolean;
  /** leave VS Code open at the end, debug port and all, for playwright-cli attach */
  keepOpen: boolean;
  /** nobody is there to click a Cloudflare check: give up on one instead of waiting */
  unattended: boolean;
  /** only the pages with media (an event, a news article): for chasing a defect */
  quick: boolean;
}

interface TreeRow {
  /** the TreeItem itself; the bridge hands it back for its children */
  node?: unknown;
  label: string;
  description: string;
  tooltip: string;
  contextValue?: string;
  url?: string;
  live?: boolean;
}

/** What a page answers to the shell's `__layout` request (webviewCommon.ts). */
interface LayoutReport {
  title: string;
  heading: string;
  loading: boolean;
  error: string;
  empty: string;
  notice: string;
  width: number;
  height: number;
  scrollWidth: number;
  scrollHeight: number;
  offenders: string[];
  themeClass: string;
  darkScheme: boolean;
  font: string;
  fontSize: string;
  fg: string;
  bg: string;
  slots: Record<string, number>;
  images: { total: number; remote: number; proxied: number; broken: number };
  toolbar: string[];
  liveStatus: string;
  textLength: number;
}

interface Measurement {
  /** "as opened", "media on", "logos on", "light", "narrow"… */
  state: string;
  report: LayoutReport;
  /** does the toolbar's title run into its buttons? */
  overlap: boolean;
}

interface PageCheck {
  name: string;
  kind: 'match' | 'event' | 'news';
  url: string;
  /** from the open to the page being on screen, ms */
  readyMs: number;
  error?: string;
  measurements: Measurement[];
  shots: string[];
}

interface ViewCheck {
  view: string;
  ms: number;
  rows: number;
  live: number;
  /** rows that open a page */
  withUrl: number;
  first: string[];
  errorRows: string[];
}

interface Report {
  startedAt: string;
  finishedAt?: string;
  vscode: string;
  extensionMode: string;
  language: string;
  /** the workbench when the run started: the colour theme kind, and the setting behind it */
  theme: { kind: string; setting: string };
  views: ViewCheck[];
  /** the first rows of every view, as the sidebar shows them */
  viewShots: string[];
  /** a live match card, expanded */
  card?: { row: string; labels: string[] };
  pages: PageCheck[];
  results?: { before: number; after: number; ms: number };
  engine?: { current: string | null; changes: { at: number; status: string; reason: string }[] };
  problems: string[];
  fatal?: string;
}

const EXTENSION = 'local.hltv-browser-vscode-extension';
const ORIGIN = 'https://www.hltv.org';
/** Finished BO1, BO3 and BO5 pages: on the site for good, whatever the schedule of the day. */
const FINISHED = [
  { name: 'match-bo1', url: `${ORIGIN}/matches/2400601/the-mongolz-vs-flyquest-pgl-major-singapore-2026-stage-2` },
  { name: 'match-bo3', url: `${ORIGIN}/matches/2400605/imperial-vs-parivision-pgl-major-singapore-2026-stage-2` },
  { name: 'match-bo5', url: `${ORIGIN}/matches/2398757/vitality-vs-mouz-esl-pro-league-season-24` },
];
const BAD_TEXT = /undefined|NaN|\[object|null/;
const ERROR_ROW = /could not load|无法|失败|error/i;
/** What nobody can do for the run in unattended mode: a Cloudflare check waits for a click. */
const UNATTENDED_CF_MS = 90_000;

const flags = JSON.parse(fs.readFileSync(path.join(__dirname, 'acceptance.json'), 'utf8')) as Flags;
fs.mkdirSync(flags.out, { recursive: true });
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let shotNumber = 0;
const shotFile = (name: string): string => path.join(flags.out, `shot-${String(++shotNumber).padStart(2, '0')}-${name.replace(/\s+/g, '-')}.png`);

const report: Report = {
  startedAt: new Date().toISOString(),
  vscode: vscode.version,
  extensionMode: '?',
  language: vscode.env.language,
  theme: { kind: String(vscode.window.activeColorTheme.kind), setting: String(vscode.workspace.getConfiguration().get('workbench.colorTheme')) },
  views: [],
  viewShots: [],
  pages: [],
  problems: [],
};

const log = (line: string): void => {
  const text = `${new Date().toISOString()} ${line}`;
  fs.appendFileSync(path.join(flags.out, 'run.log'), `${text}\n`);
  console.log(`[acceptance] ${text}`);
};

function command<T>(id: string, ...args: unknown[]): Promise<T> {
  return vscode.commands.executeCommand(id, ...args) as Promise<T>;
}

async function withTimeout<T>(what: string, work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what}: no answer within ${Math.round(ms / 1000)} s`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** One step of the run: a failure is recorded and the run goes on. */
async function step<T>(name: string, work: () => Promise<T>): Promise<T | undefined> {
  const started = Date.now();
  try {
    const value = await work();
    log(`ok   ${name} (${Date.now() - started} ms)`);
    return value;
  } catch (e) {
    const message = String((e as Error)?.message ?? e).split('\n')[0];
    log(`FAIL ${name}: ${message}`);
    report.problems.push(`${name}: ${message}`);
    return undefined;
  }
}

// ---- Playwright over the debug port: the workbench page and the webview shown in it ----

let browser: Browser | null = null;
let page: Page | null = null;

async function connect(): Promise<void> {
  const { chromium } = require(flags.playwright) as typeof import('playwright-core');
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${flags.port}`);
  page = browser.contexts().flatMap((context) => context.pages()).find((candidate) => candidate.url().includes('workbench.html')) ?? null;
  if (!page) {
    throw new Error('no workbench page on the debug port');
  }
  page.on('pageerror', (error) => log(`workbench page error (any frame): ${String((error as Error)?.stack ?? error).split('\n').slice(0, 6).join(' ⏎ ').slice(0, 1500)}`));
}

/** A fresh user data dir opens on the first-run dialogs: sign-in, then the theme tour. They cover the workbench. */
async function dismissWelcome(): Promise<void> {
  for (const label of ['Continue without Signing In', 'Get Started']) {
    const button = page!.getByRole('button', { name: label, exact: true });
    if (await button.count()) {
      await button.first().click();
      await sleep(700);
    }
  }
  if (await page!.locator('.dialog-box.block-file-access, .monaco-dialog-box').count()) {
    await page!.keyboard.press('Escape'); // anything else the first run asks
    await sleep(500);
  }
}

async function viewport(width: number, height: number): Promise<void> {
  await page!.setViewportSize({ width, height });
  await sleep(700); // the workbench relayouts, the webview follows
}

/**
 * The detail page on screen: the webview iframe whose document is one of the
 * shell's pages. A VS Code webview is nested — the outer frame is the host
 * document VS Code writes, the page lives in a frame inside it — and the
 * workbench has other webviews (chat, walkthroughs), which can come first.
 */
async function shownWebview(): Promise<{ handle: import('playwright-core').ElementHandle; frame: Frame } | null> {
  for (const handle of await page!.$$('iframe.webview')) {
    const box = await handle.boundingBox();
    const outer = await handle.contentFrame();
    if (!box || box.width < 50 || box.height < 50 || !outer) {
      continue;
    }
    for (const frame of [outer, ...outer.childFrames()]) {
      const ours = await frame.evaluate(() => !!document.querySelector('body > .toolbar')).catch(() => false);
      if (ours) {
        return { handle, frame };
      }
    }
  }
  return null;
}

/** A live page: the stream takes a moment. Ten players on the board, or 30 s, whichever comes first. */
async function liveSettled(frame: Frame, name: string): Promise<void> {
  if (!(await frame.$('#liveSection'))) {
    return;
  }
  const up = (): Promise<boolean> => frame.evaluate(() => document.querySelectorAll('#playerTable tr.p-row').length >= 10);
  const started = Date.now();
  while (!(await up()) && Date.now() - started < 30_000) {
    await sleep(500);
  }
  const status = await frame.evaluate(() => document.getElementById('liveStatus')?.textContent ?? '');
  log(`     ${name}: live status "${status}", ${Date.now() - started} ms after the page was up`);
  if (!(await up())) {
    report.problems.push(`${name}: the live stream did not come up within 30 s (status "${status}")`);
  }
}

/**
 * The page's own layout report (webviewCommon.ts): the bridge posts the
 * `__layout` request to the open page and answers what the page sends the
 * extension host — the page's reply does not come back into the page.
 */
function measure(): Promise<LayoutReport> {
  return withTimeout('layout report', command<LayoutReport>('hltv._test.layout', {}, 15000), 20000);
}

/** Does the toolbar's title run into its buttons? They may wrap onto separate rows — only a shared row counts. */
function toolbarOverlaps(frame: Frame): Promise<boolean> {
  return frame.evaluate(() => {
    const title = document.querySelector('.toolbar .toolbar-title')?.getBoundingClientRect();
    const actions = document.querySelector('.toolbar .toolbar-actions')?.getBoundingClientRect();
    if (!title || !actions) {
      return false;
    }
    return title.right > actions.left + 1 && actions.right > title.left + 1 && title.bottom > actions.top + 1 && actions.bottom > title.top + 1;
  });
}

/** Waits until no media slot is loading any more, then a frame for the layout. */
async function slotsSettled(frame: Frame): Promise<void> {
  await frame.waitForFunction(() => !document.querySelector('.hltv-native .media-slot[data-state="loading"]'), undefined, { timeout: 30000 }).catch(() => log('media slots still loading after 30 s'));
  await sleep(500);
}

/** Captures what is on screen: the window, the webview alone, and the whole page however long it is. */
async function capture(name: string): Promise<string[]> {
  const files: string[] = [];
  const windowShot = shotFile(`${name}-window`);
  await page!.screenshot({ path: windowShot });
  files.push(windowShot);
  const shown = await shownWebview();
  if (!shown) {
    return files;
  }
  const webview = shotFile(`${name}-webview`);
  await shown.handle.screenshot({ path: webview });
  files.push(webview);
  const box = (await shown.handle.boundingBox())!;
  const full = await measure();
  if (full.scrollHeight + 8 <= box.height) {
    return files; // the page fits: the webview capture is the whole page
  }
  // give the window the height of the page, capture, give it its size back
  const before = page!.viewportSize() ?? { width: 1440, height: 900 };
  await viewport(before.width, Math.min(6000, full.scrollHeight + (before.height - Math.round(box.height)) + 8));
  const tall = await shownWebview();
  if (tall) {
    const file = shotFile(`${name}-full`);
    await tall.handle.screenshot({ path: file });
    files.push(file);
  }
  await viewport(before.width, before.height);
  return files;
}

// ---- pages ----

function judge(name: string, state: string, layout: LayoutReport, overlap: boolean): void {
  const where = `${name} [${state}]`;
  if (layout.scrollWidth > layout.width) {
    report.problems.push(`${where}: the page scrolls sideways (${layout.scrollWidth} > ${layout.width}): ${layout.offenders.join(', ')}`);
  } else if (layout.offenders.length) {
    report.problems.push(`${where}: elements stick out of the page: ${layout.offenders.join(', ')}`);
  }
  if (overlap) {
    report.problems.push(`${where}: the toolbar title runs into its buttons`);
  }
  if (layout.images.remote > 0) {
    report.problems.push(`${where}: ${layout.images.remote} <img> point at a remote url — the media proxy or the CSP is bypassed`);
  }
  if (layout.images.broken > 0) {
    report.problems.push(`${where}: ${layout.images.broken} images did not render`);
  }
}

/** Measures the webview on screen and records it under `state` of the page. */
async function measureState(check: PageCheck, state: string): Promise<{ layout: LayoutReport; frame: Frame }> {
  const shown = await shownWebview();
  if (!shown) {
    throw new Error(`${check.name}: no webview is on screen`);
  }
  const layout = await measure();
  const overlap = await toolbarOverlaps(shown.frame);
  check.measurements.push({ state, report: layout, overlap });
  judge(check.name, state, layout, overlap);
  log(
    `     ${check.name} [${state}] ${layout.width}x${layout.height}, page ${layout.scrollWidth}x${layout.scrollHeight}, ${layout.fontSize} ${layout.font.slice(0, 50)}, slots ${JSON.stringify(layout.slots)}, images ${JSON.stringify(layout.images)}, offenders ${layout.offenders.length}, "${layout.heading}"${layout.error ? `, error "${layout.error.slice(0, 80)}"` : ''}${layout.notice ? `, notice "${layout.notice.slice(0, 80)}"` : ''}`,
  );
  return { layout, frame: shown.frame };
}

/** Waits for the page of the last panel opened: the loading shell gives way to the page, or an error block. */
async function waitReady(name: string, maxMs: number): Promise<LayoutReport> {
  const started = Date.now();
  for (;;) {
    try {
      const current = await withTimeout('layout', command<LayoutReport>('hltv._test.layout', {}, 4000), 5000);
      if (!current.loading) {
        return current;
      }
    } catch {
      // the panel is being replaced by the page just now: ask again
    }
    if (Date.now() - started > maxMs) {
      throw new Error(`${name}: still loading after ${Math.round(maxMs / 1000)} s`);
    }
    await sleep(700);
  }
}

async function openPage(name: string, kind: 'match' | 'event' | 'news', url: string, opts: { expectError?: boolean } = {}): Promise<PageCheck> {
  const check: PageCheck = { name, kind, url, readyMs: 0, measurements: [], shots: [] };
  report.pages.push(check);
  await command('hltv._test.closeAll'); // one page at a time, built for the theme of this moment
  const opened = Date.now();
  await command('hltv._test.open', kind, url);
  const first = await waitReady(name, 150_000);
  check.readyMs = Date.now() - opened;
  await sleep(1000); // fonts, the last frame, the first live messages
  const shown = await shownWebview();
  if (kind === 'match' && shown) {
    await liveSettled(shown.frame, name);
  }
  await measureState(check, 'as opened');
  check.shots.push(...(await capture(name)));
  if (opts.expectError) {
    if (!first.error && !first.empty && first.textLength < 400) {
      report.problems.push(`${name}: a page that cannot load shows neither an error block nor an empty state ("${first.error}", ${first.textLength} characters)`);
    }
  } else if (first.error) {
    report.problems.push(`${name}: the page shows an error block: ${first.error.slice(0, 120)}`);
  } else if (first.empty) {
    report.problems.push(`${name}: the page shows the empty state: ${first.empty.slice(0, 120)}`);
  }
  return check;
}

/** Clicks one of the page's media toggles for real, waits for what it asked for, measures. */
async function toggle(check: PageCheck, selector: string, state: string, opts: { optional?: boolean } = {}): Promise<void> {
  const shown = await shownWebview();
  if (!shown || !(await shown.frame.$(selector))) {
    if (opts.optional) {
      log(`     ${check.name}: no "${selector}" on this page — nothing to load here, skipped`);
      return;
    }
    throw new Error(`${check.name}: no "${selector}" on this page`);
  }
  await shown.frame.click(selector, { timeout: 5000 });
  await slotsSettled(shown.frame);
  const before = check.measurements.at(-1)?.report.images.total ?? 0;
  const { layout } = await measureState(check, state);
  if (layout.images.total <= before) {
    report.problems.push(`${check.name} [${state}]: media on, and not one image appeared (${layout.images.total} before ${before}; slots ${JSON.stringify(layout.slots)})`);
  }
  if ((layout.slots.idle ?? 0) > 0 || (layout.slots.loading ?? 0) > 0) {
    report.problems.push(`${check.name} [${state}]: media on, and slots are still idle or loading (${JSON.stringify(layout.slots)})`);
  }
  check.shots.push(...(await capture(`${check.name}-${state}`)));
}

/** Switches the colour theme; the built-in themes were renamed over versions, so the id is tried, not assumed. */
async function setTheme(kindWanted: 'light' | 'dark'): Promise<void> {
  const kind = kindWanted === 'light' ? vscode.ColorThemeKind.Light : vscode.ColorThemeKind.Dark;
  const ids = kindWanted === 'light' ? ['Default Light Modern', 'Light Modern', 'Light 2026'] : ['Default Dark Modern', 'Dark Modern', 'Dark 2026'];
  for (const id of ids) {
    await vscode.workspace.getConfiguration().update('workbench.colorTheme', id, vscode.ConfigurationTarget.Global);
    for (let i = 0; i < 50 && vscode.window.activeColorTheme.kind !== kind; i++) {
      await sleep(100);
    }
    if (vscode.window.activeColorTheme.kind === kind) {
      report.theme.setting = id;
      // the variables flow and a page that follows the switch flips at once; the workbench's own
      // chrome repaints late on a virtual display, and a capture taken too early shows it stale
      await sleep(2500);
      return;
    }
  }
  throw new Error(`no ${kindWanted} theme among ${ids.join(', ')}: the theme did not switch`);
}

// ---- the views ----

/** The rows of a view, waited for while logging what the engine goes through. */
async function treeOf(view: string, maxMs: number): Promise<{ rows: TreeRow[]; ms: number }> {
  const started = Date.now();
  const pending = command<{ rows: TreeRow[] }>('hltv._test.tree', view);
  let lastStatus = '';
  let verifyingSince = 0;
  for (;;) {
    const settled = await Promise.race([pending.then((result) => ({ result }), (e: Error) => ({ failure: e.message })), sleep(2000).then(() => null)]);
    if (settled) {
      if ('failure' in settled) {
        throw new Error(settled.failure);
      }
      return { rows: settled.result.rows, ms: Date.now() - started };
    }
    const { current } = await command<{ current: string | null }>('hltv._test.engineStatus');
    if (current !== lastStatus) {
      lastStatus = current ?? '';
      log(`     waiting for ${view}: engine ${lastStatus}`);
    }
    if (lastStatus === 'verifying') {
      verifyingSince ||= Date.now();
      if (flags.unattended && Date.now() - verifyingSince > UNATTENDED_CF_MS) {
        throw new Error(`${view}: a Cloudflare check is open in the engine's browser window and nobody is there to click it`);
      }
    }
    if (Date.now() - started > maxMs) {
      throw new Error(`${view}: no rows within ${Math.round(maxMs / 1000)} s (engine ${lastStatus})`);
    }
  }
}

function viewCheck(view: string, rows: TreeRow[], ms: number): ViewCheck {
  const check: ViewCheck = {
    view,
    ms,
    rows: rows.length,
    live: rows.filter((row) => row.live).length,
    withUrl: rows.filter((row) => row.url).length,
    first: rows.slice(0, 6).map((row) => `${row.label}${row.description ? ` · ${row.description}` : ''}`),
    errorRows: rows.filter((row) => ERROR_ROW.test(row.label) && !row.url).map((row) => row.label),
  };
  if (rows.length === 0) {
    report.problems.push(`${view}: no rows`);
  }
  for (const errorRow of check.errorRows) {
    report.problems.push(`${view}: error row "${errorRow}"`);
  }
  for (const row of rows) {
    for (const text of [row.label, row.description, row.tooltip]) {
      if (BAD_TEXT.test(text)) {
        report.problems.push(`${view}: a row reads "${text.slice(0, 100)}"`);
      }
    }
  }
  return check;
}

// ---- the run ----

async function main(): Promise<void> {
  const extension = vscode.extensions.getExtension(EXTENSION);
  if (!extension) {
    throw new Error(`${EXTENSION} is not loaded`);
  }
  await extension.activate();
  // the bridge is what tells a development host (or a test run) from an installed extension (src/dev/bridge.ts)
  const bridge = (await vscode.commands.getCommands()).filter((id) => id.startsWith('hltv._test.'));
  report.extensionMode = bridge.length ? `development or test (${bridge.length} hltv._test.* commands)` : 'an installed extension';
  if (!bridge.length) {
    throw new Error('an installed extension: the hltv._test.* bridge is registered in a development host only');
  }
  log(`VS Code ${vscode.version}, language ${report.language}, theme kind ${report.theme.kind} ("${report.theme.setting}")`);

  await connect();
  await dismissWelcome();
  // a fresh workbench opens the chat in a side bar: the page gets the width a user would give it
  await command('workbench.action.closeAuxiliaryBar');
  await command('workbench.action.closePanel');
  await viewport(1440, 900);
  await command('workbench.view.extension.hltv');
  await sleep(500);

  // ---- the views; the first load is the one Cloudflare may hold up ----
  const views: [string, string][] = [
    ['hltv.matches', 'matches'],
    ['hltv.results', 'results'],
    ['hltv.events', 'events'],
    ['hltv.news', 'news'],
  ];
  const rowsOf: Record<string, TreeRow[]> = {};
  for (const [view, name] of views) {
    const first = Object.keys(rowsOf).length === 0;
    const rows = await step(`${name} view`, async () => {
      let tree = await treeOf(view, first ? 12 * 60_000 : 4 * 60_000);
      // a view that was already loading when asked answers with its placeholder row: wait for the rows
      const started = Date.now();
      while (tree.rows.length === 1 && /load more|loading/i.test(tree.rows[0].label) && Date.now() - started < 120_000) {
        await sleep(1000);
        tree = { rows: (await command<{ rows: TreeRow[] }>('hltv._test.tree', view)).rows, ms: tree.ms };
      }
      const check = viewCheck(view, tree.rows, tree.ms);
      report.views.push(check);
      log(`     ${check.rows} rows, ${check.live} live, ${check.withUrl} open a page; first: ${check.first.slice(0, 3).join(' | ').slice(0, 240)}`);
      return tree.rows;
    });
    rowsOf[view] = rows ?? [];
    await command(`${view}.focus`);
    await sleep(700);
    const file = shotFile(`${name}-view`);
    await page!.screenshot({ path: file });
    report.viewShots.push(file);
  }

  // ---- a live match card expands to its rows: the sidebar's own live state ----
  const liveRow = rowsOf['hltv.matches'].find((row) => row.live && row.url);
  if (liveRow) {
    await step('live card', async () => {
      const { rows } = await withTimeout('card rows', command<{ rows: TreeRow[] }>('hltv._test.tree', 'hltv.matches', liveRow.node), 90_000);
      report.card = { row: liveRow.label, labels: rows.map((row) => row.label) };
      for (const row of rows) {
        if (BAD_TEXT.test(row.label)) {
          report.problems.push(`live card of ${liveRow.label}: a row reads "${row.label.slice(0, 100)}"`);
        }
      }
      log(`     card of ${liveRow.label}: ${report.card.labels.slice(0, 8).join(' | ').slice(0, 300)}`);
    });
  } else {
    log('no live match in the list right now: the live page is skipped');
  }

  // ---- match pages ----
  const upcoming = rowsOf['hltv.matches'].find((row) => !row.live && row.url);
  const targets = [
    ...(liveRow && !flags.quick ? [{ name: 'match-live', url: liveRow.url! }] : []),
    ...(upcoming && !flags.quick ? [{ name: 'match-upcoming', url: upcoming.url! }] : []),
    ...(flags.quick ? [] : FINISHED),
  ];
  for (const target of targets) {
    await step(target.name, async () => {
      await openPage(target.name, 'match', target.url);
    });
  }

  // ---- event pages: a big one and a small one, logos off (as opened) then on ----
  const BIG = /major|iem|blast|esl|pro league|bounty|rivals/i;
  const eventRows = rowsOf['hltv.events'].filter((row) => row.url);
  const big = eventRows.find((row) => BIG.test(row.label)) ?? eventRows[0];
  const small = eventRows.find((row) => row !== big && !BIG.test(row.label)) ?? eventRows.find((row) => row !== big);
  for (const [name, row] of [
    ['event-big', big],
    ['event-small', small],
  ] as [string, TreeRow | undefined][]) {
    if (!row?.url) {
      log(`${name}: no such event in the list, skipped`);
      continue;
    }
    await step(name, async () => {
      const check = await openPage(name, 'event', row.url!);
      await toggle(check, '#logoToggle', 'logos on', { optional: true });
    });
  }

  // ---- results: "load more" appends ----
  await step('results: load more', async () => {
    const before = rowsOf['hltv.results'].length;
    const started = Date.now();
    await command('hltv.loadMoreResults');
    let after = before;
    for (let i = 0; i < 90 && after <= before; i++) {
      await sleep(1000);
      after = (await command<{ rows: TreeRow[] }>('hltv._test.tree', 'hltv.results')).rows.length;
    }
    report.results = { before, after, ms: Date.now() - started };
    log(`     ${before} → ${after} rows in ${Date.now() - started} ms`);
    if (after <= before) {
      report.problems.push(`results: "load more" added nothing (${before} rows before, ${after} after)`);
    }
  });

  // ---- a news article: media off (as opened), then on ----
  const article = rowsOf['hltv.news'].find((row) => row.url);
  if (article?.url) {
    await step('news article', async () => {
      const check = await openPage('news', 'news', article.url!);
      await toggle(check, '#mediaToggle', 'media on');
    });
  }

  // ---- a page that cannot load ----
  await step('error state', async () => {
    await openPage('match-missing', 'match', `${ORIGIN}/matches/999999999/none`, { expectError: true });
  });

  // ---- the light theme, and a narrow window ----
  if (flags.themes && !flags.quick) {
    await step('light theme', async () => {
      // the article is open while the theme changes: the page has to follow in place
      await openPage('news-before-switch', 'news', article?.url ?? `${ORIGIN}/news`);
      await setTheme('light');
      const followed = await measure();
      // prefers-color-scheme follows the OS, not the VS Code theme: the page's class is what tells
      log(`     the open news page after the switch: class "${followed.themeClass}"`);
      if (followed.themeClass !== 'day-theme') {
        report.problems.push(`news: after the switch to the light theme the page is still "${followed.themeClass}"`);
      }
      await capture('news-light');
      // pages opened in the light theme are built with it
      await openPage('match-bo3-light', 'match', FINISHED[1].url);
      if (big?.url) {
        const check = await openPage('event-big-light', 'event', big.url);
        await toggle(check, '#logoToggle', 'logos on', { optional: true });
        // and a page that is open while the theme changes back follows as well — the event page did not, before
        await setTheme('dark');
        const back = await measure();
        log(`     the open event page after the switch back: class "${back.themeClass}"`);
        if (back.themeClass !== 'night-theme') {
          report.problems.push(`event: after the switch back to the dark theme the page is still "${back.themeClass}"`);
        }
        check.shots.push(...(await capture('event-big-dark-after-switch')));
      }
    });
    await step('narrow window', async () => {
      // the sidebar away, a 420 px window: about 400 px for the page, the narrowest a panel gets
      const narrow: { name: string; kind: 'match' | 'event' | 'news'; url: string }[] = [
        { name: 'match-bo3', kind: 'match', url: FINISHED[1].url },
        ...(big?.url ? [{ name: 'event-big', kind: 'event' as const, url: big.url }] : []),
        ...(article?.url ? [{ name: 'news', kind: 'news' as const, url: article.url }] : []),
      ];
      await command('workbench.action.toggleSidebarVisibility');
      await viewport(420, 900);
      for (const target of narrow) {
        const check = await openPage(`${target.name}-narrow`, target.kind, target.url);
        if (target.kind === 'event') {
          await toggle(check, '#logoToggle', 'logos on', { optional: true });
        }
        if (target.kind === 'news') {
          await toggle(check, '#mediaToggle', 'media on');
        }
      }
      await viewport(1440, 900);
      await command('workbench.view.extension.hltv');
    });
  }

  // ---- the engine, start to end ----
  const engine = await command<NonNullable<Report['engine']>>('hltv._test.engineStatus');
  report.engine = engine;
  const statuses = engine.changes.map((change) => change.status);
  log(`engine: ${statuses.join(' → ')}`);
  if (!statuses.includes('ready')) {
    report.problems.push(`engine: never ready (${statuses.join(' → ')})`);
  }
}

export function run(): Promise<void> {
  return main()
    .catch((e: unknown) => {
      report.fatal = String((e as Error)?.stack ?? e).split('\n').slice(0, 4).join('\n');
      log(`FATAL ${report.fatal}`);
    })
    .then(async () => {
      // a kept-open instance ends in the light theme: what is on screen can then be looked at
      if (flags.keepOpen) {
        await setTheme('light').catch(() => undefined);
      }
      report.finishedAt = new Date().toISOString();
      fs.writeFileSync(path.join(flags.out, 'report.json'), JSON.stringify(report, null, 2));
      log(`DONE ${report.pages.length} pages, ${report.views.length} views, ${report.problems.length} problem(s)`);
      if (flags.keepOpen) {
        return new Promise<void>(() => undefined); // settling would close the development host
      }
      // run() settling is what closes the development host: the Playwright connection goes first
      await browser?.close().catch(() => undefined);
      return undefined;
    });
}
