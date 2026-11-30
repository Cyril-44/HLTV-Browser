/**
 * The REAL match pages (captures of a finished BO3, a finished BO1, an
 * upcoming BO3 with the veto simulation / community poll / map stats, a TBD
 * grand final and a live match) rendered by the real host code into headless
 * Chrome from file:// URLs:
 *
 *  - content per page state (one score everywhere, TBD names, labelled
 *    simulation / poll / map stats, stats filters kept);
 *  - layout: no horizontal page overflow at 360 / 480 / 768 / 1100 / 1440 in
 *    the dark and the light VS Code variable sets (wide tables scroll inside
 *    their own box), zero network requests, zero page errors;
 *  - screenshots under /tmp/hltv-audit/match/<page>-<theme>-<width>.png;
 *  - the live page, fed the real recorded host messages of match 2400898:
 *    connection states, retry, refreshing state, details toggle, map change,
 *    stale generations.
 *
 * The browser tests skip when the Chrome binary is not installed.
 */
import * as assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { after, test } from 'node:test';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { chromium, type Browser, type Page } from 'playwright-core';
import { engine } from '../../src/hltv/engine';
import { openMatchDetail } from '../../src/detail/matchPage';
import { summarizeScoreboard } from '../../src/hltv/liveState';
import { t } from '../../src/i18n';

const ROOT = process.cwd();
const FIX = (...p: string[]): string => path.resolve(ROOT, 'tests', 'fixtures', ...p);
const CHROME = '/home/cyril/chrome/linux-153.0.8010.47/chrome-linux64/chrome';
const SHOTS = '/tmp/hltv-audit/match';
/** The two variable sets of scripts/native-preview.ts (Dark+ / Light+). */
const DARK_VARS =
  ':root{--vscode-editor-background:#1e1e1e;--vscode-foreground:#cccccc;--vscode-descriptionForeground:#9d9d9d;--vscode-panel-border:#3c3c3c;--vscode-list-hoverBackground:#2a2d2e;--vscode-textLink-foreground:#3794ff;--vscode-charts-green:#89d185;--vscode-errorForeground:#f48771;--vscode-editor-font-family:monospace}';
const LIGHT_VARS =
  ':root{--vscode-editor-background:#ffffff;--vscode-foreground:#3b3b3b;--vscode-descriptionForeground:#717171;--vscode-panel-border:#cecece;--vscode-list-hoverBackground:#e8e8e8;--vscode-textLink-foreground:#006ab1;--vscode-charts-green:#388a34;--vscode-errorForeground:#e51400;--vscode-editor-font-family:monospace}';

interface Case {
  name: string;
  fixture: string;
  url: string;
  /** fed with the real recorded scorebot stream of match 2400898 */
  live?: boolean;
}
const CASES: Case[] = [
  { name: 'finished', fixture: 'match-done-2400605', url: '/matches/2400605/imperial-vs-parivision-pgl-major-singapore-2026-stage-2' },
  { name: 'bo1', fixture: 'match-done-bo1-2400601', url: '/matches/2400601/the-mongolz-vs-flyquest-pgl-major-singapore-2026-stage-2' },
  { name: 'upcoming', fixture: 'match-upcoming-2400672', url: '/matches/2400672/forze-reload-vs-lir-cct-2026-europe-series-15' },
  { name: 'tbd', fixture: 'match-tbd-2400796', url: '/matches/2400796/tbd-vs-tbd-pgl-major-singapore-2026' },
  { name: 'live', fixture: 'match-live2-2400898', url: '/matches/2400898/el-macaron-vs-desperategirls-cis-esports-league-cyberclash-women-season-1', live: true },
  // five map cards: the widest row a series has
  { name: 'bo5', fixture: 'match-done-bo5-2398757', url: '/matches/2398757/vitality-vs-mouz-esl-pro-league-season-24' },
  { name: 'bo5-full', fixture: 'match-done-bo5-2400549', url: '/matches/2400549/rbls-vs-famalico-master-league-portugal-season-19' },
  // live pages without a recording: the page's own state alone, the socket silent (what the user sees before the stream arrives)
  { name: 'live-map1', fixture: 'match-live3-2400703', url: '/matches/2400703/fnatic-vs-alliance-rog-journey-winter-2026' },
  { name: 'live-map3', fixture: 'match-live3-2400819', url: '/matches/2400819/spirit-academy-vs-lunacy-cct-2026-europe-series-16-closed-qualifier' },
];
const WIDTHS = [360, 480, 768, 1100, 1440];

type Posted = { type: string; generation?: number; [k: string]: unknown };
type FakePanel = vscode.WebviewPanel & { webview: { __posted: Posted[] } };

const captures = existsSync(FIX('html', 'match-live2-2400898.html')) && existsSync(FIX('scorebot', 'scorebot-ab-2400898.jsonl'));
const NO_CHROME = !existsSync(CHROME) && `chrome not installed at ${CHROME}`;
const SKIP = captures ? NO_CHROME : 'captures missing';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The real host code renders the page; the live case walks the real recording once. */
async function renderHost(c: Case): Promise<{ html: string; posted: Posted[] }> {
  const pageHtml = readFileSync(FIX('html', `${c.fixture}.html`), 'utf8');
  (engine as unknown as { getHtml: () => Promise<string> }).getHtml = async () => pageHtml;
  if (c.live) {
    const script = readFileSync(FIX('scorebot', 'scorebot-ab-2400898.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { session?: string; kind?: string; status?: number; body?: string })
      .filter((r) => r.session === 'extension');
    let pos = 0;
    (engine as unknown as { contextFetch: (url: string, init?: { method?: string }) => Promise<unknown> }).contextFetch = async (url: string, init?: { method?: string }) => {
      while (pos < script.length) {
        const rec = script[pos++];
        if (rec.kind === 'handshake' && !init && !url.includes('sid=')) {
          return { status: rec.status, body: rec.body };
        }
        if (rec.kind === 'post' && init?.method === 'POST') {
          return { status: rec.status, body: 'ok' };
        }
        if (rec.kind === 'poll' && !init) {
          return { status: rec.status, body: rec.body };
        }
        pos--;
        break;
      }
      return new Promise(() => undefined);
    };
  } else {
    // no recording for this page: a live page's socket stays silent — never the real engine
    (engine as unknown as { contextFetch: () => Promise<unknown> }).contextFetch = () => new Promise(() => undefined);
  }
  for (const panel of vscode.window.__panels.splice(0)) {
    panel.dispose();
  }
  openMatchDetail(c.url);
  const panel = vscode.window.__panels[vscode.window.__panels.length - 1] as FakePanel;
  const posted = panel.webview.__posted;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && (!/class="match-page"/.test(panel.webview.html) || (c.live && posted.filter((m) => m.type === 'scoreboard').length < 150))) {
    await sleep(15);
  }
  assert.match(panel.webview.html, /class="match-page"/, `${c.name}: the page rendered`);
  const html = panel.webview.html;
  const messages = [...posted];
  panel.dispose();
  return { html, posted: messages };
}

// ---- browser plumbing ----

let browser: Browser | null = null;
let dir = '';
let counter = 0;
after(async () => {
  await browser?.close();
});

interface Opened {
  page: Page;
  errors: string[];
  foreign: string[];
  posted: () => Promise<unknown[]>;
}

async function open(html: string, width: number, theme: 'dark' | 'light', messages: Posted[] = []): Promise<Opened> {
  if (!browser) {
    browser = await chromium.launch({ headless: true, executablePath: CHROME, args: ['--no-sandbox'] });
    dir = mkdtempSync(path.join(os.tmpdir(), 'hltv-match-ui-'));
  }
  const file = path.join(dir, `p${counter++}.html`);
  writeFileSync(file, html.replace('<head>', `<head><style>${theme === 'dark' ? DARK_VARS : LIGHT_VARS}</style>`));
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  await context.addInitScript(() => {
    const w = window as unknown as { __posted: unknown[]; acquireVsCodeApi: () => unknown };
    w.__posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: unknown): void => void w.__posted.push(m) });
  });
  const page = await context.newPage();
  const errors: string[] = [];
  const foreign: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e).slice(0, 200)));
  page.on('console', (m) => {
    if (m.type() === 'error') {
      errors.push(m.text().slice(0, 200));
    }
  });
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith('file:')) {
      return route.continue();
    }
    foreign.push(url);
    return route.abort();
  });
  await page.goto(`file://${file}`, { waitUntil: 'load' });
  for (let i = 0; i < messages.length; i += 40) {
    await page.evaluate((ms: Posted[]) => ms.forEach((m) => window.postMessage(m, '*')), messages.slice(i, i + 40) as unknown as Posted[]);
  }
  await settle(page);
  return {
    page,
    errors,
    foreign,
    posted: () => page.evaluate(() => (window as unknown as { __posted: unknown[] }).__posted),
  };
}

const settle = (page: Page): Promise<unknown> => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const text = (page: Page, sel: string): Promise<string> => page.evaluate((s) => (document.querySelector(s)?.textContent ?? '').trim(), sel);
const texts = (page: Page, sel: string): Promise<string[]> => page.evaluate((s) => Array.from(document.querySelectorAll(s)).map((el) => (el.textContent ?? '').trim()), sel);
const cards = (page: Page): Promise<{ name: string; score: string; badge: string; cls: string; sub: string }[]> =>
  page.evaluate(() =>
    Array.from(document.querySelectorAll('#mapCards .map-card')).map((el) => ({
      name: el.querySelector('.nm')?.textContent ?? '',
      score: el.querySelector('.map-card-score')?.textContent ?? '',
      badge: el.querySelector('.badge')?.hasAttribute('hidden') ? '' : (el.querySelector('.badge')?.textContent ?? ''),
      cls: el.className,
      sub: el.querySelector('.map-card-sub')?.hasAttribute('hidden') ? '' : (el.querySelector('.map-card-sub')?.textContent ?? ''),
    })),
  );

test(
  'match pages: content of each page state — one score everywhere, TBD names, labelled simulation / poll / map stats, stats filters kept',
  { skip: SKIP, timeout: 120000 },
  async () => {
    // ---- finished BO3 (Imperial 1 : 2 PARIVISION) ----
    {
      const { html, posted } = await renderHost(CASES[0]);
      assert.ok(!posted.some((m) => m.type === 'scoreboard'), 'a finished match opens no live socket');
      const { page, errors, foreign } = await open(html, 768, 'dark');
      assert.equal(await text(page, '.toolbar-title h1'), 'Imperial vs PARIVISION');
      assert.equal(await text(page, '#seriesScore'), '1 : 2');
      assert.deepEqual(await texts(page, '.series-team'), ['Imperial', 'PARIVISION']);
      assert.equal(await text(page, '.series-cap'), t('match.seriesMaps'));
      assert.equal(await text(page, '#phaseBadge'), t('match.phase.finished'));
      assert.equal(await page.locator('#liveSection').count(), 0, 'no live section on a finished match');
      assert.equal(await page.locator('.badge-live').count(), 0, 'no LIVE badge on a finished match');
      assert.equal(await page.locator('#currentMap').isHidden(), true, 'no current map once the series is over');
      const c = await cards(page);
      assert.deepEqual(
        c.map((x) => [x.name, x.score, x.badge, x.cls]),
        [
          ['Dust2', '13 - 7', t('match.badge.final'), 'map-card is-finished'],
          ['Cache', '7 - 13', t('match.badge.final'), 'map-card is-finished'],
          ['Inferno', '11 - 13', t('match.badge.final'), 'map-card is-finished'],
        ],
      );
      assert.deepEqual(
        c.map((x) => x.sub),
        ['8:4 · 5:3✓ Imperial', '6:6 · 1:7✓ PARIVISION', '7:5 · 4:8✓ PARIVISION'],
        'halves and the winner of every map',
      );
      // the only numbers that read as a score on the page agree with the header and the cards
      assert.ok(!/1 - 2|2 - 1/.test(await text(page, '.map-cards')), 'the series score never appears as a map score');
      // stats: Both / T / CT, map filter, eco toggle — as before
      assert.equal(await page.locator('#statsArea table').count(), 2, 'both teams, overall');
      assert.equal(await page.locator('#statsArea tbody tr').count(), 10);
      assert.equal((await texts(page, '#statsArea thead th.num'))[0], 'K-D', 'numeric headers carry .num');
      await page.click('.side-btn[data-side="ct"]');
      assert.equal(await page.locator('#statsArea tbody tr').count(), 10, 'CT tables rendered client-side');
      await page.click('.map-btn[data-map="245230"]');
      assert.equal(await page.locator('#statsArea tbody tr').count(), 10);
      assert.equal(await page.locator('.map-btn.active').getAttribute('data-map'), '245230');
      await page.click('#ecoBtn');
      assert.equal(await page.evaluate(() => document.body.classList.contains('eco')), true);
      assert.equal(await page.locator('#statsArea td.eco').first().isVisible(), true, 'eco-adjusted columns on');
      assert.equal(await page.locator('#statsArea td.trad').first().isVisible(), false, 'traditional columns off');
      assert.equal(await page.locator('.side-btn.active').getAttribute('data-side'), 'ct', 'the side filter survived every other click');
      assert.equal(await page.locator('.veto-list li').count(), 7, 'the real veto as its own ordered list');
      assert.equal(await page.locator('.sub-team').count(), 2, 'recent matches of each side');
      assert.ok((await text(page, '.match-page')).includes(t('match.h2hNone')), 'the teams never met');
      assert.equal(await page.locator('.h2h-sum').count(), 0, 'no zero banner next to "never met"');
      assert.deepEqual(errors, []);
      assert.deepEqual(foreign, []);
      await page.context().close();
    }

    // ---- finished BO1 (The MongolZ 13 : 8 FlyQuest): the header is the map score ----
    {
      const { html } = await renderHost(CASES[1]);
      const { page, errors, foreign } = await open(html, 768, 'light');
      assert.equal(await text(page, '#seriesScore'), '13 : 8');
      assert.equal(await text(page, '.series-cap'), t('match.seriesMapScore'));
      const c = await cards(page);
      assert.equal(c.length, 1);
      assert.deepEqual([c[0].name, c[0].score, c[0].sub], ['Inferno', '13 - 8', `9:3 · 4:5✓ The MongolZ`]);
      assert.equal(await text(page, '#phaseBadge'), t('match.phase.finished'));
      assert.equal(await page.locator('.h2h-sum').count(), 1, 'they met before: the wins banner shows');
      assert.equal(await page.locator('.match-page section:has(.h2h-sum) tbody tr').count(), 3);
      assert.deepEqual(errors, []);
      assert.deepEqual(foreign, []);
      await page.context().close();
    }

    // ---- upcoming BO3 with veto simulation, community poll and map stats ----
    {
      const { html } = await renderHost(CASES[2]);
      const { page, errors, foreign } = await open(html, 768, 'dark');
      assert.equal(await text(page, '#seriesScore'), '— : —', 'nothing played: no score, and no "0 : 0"');
      assert.equal(await text(page, '#phaseBadge'), t('match.phase.upcoming'));
      assert.equal(await page.locator('.badge-live').count(), 0, 'no LIVE badge on an upcoming match');
      assert.equal(await page.locator('#liveSection').count(), 0);
      assert.equal(await page.locator('#currentMap').isHidden(), true);
      const c = await cards(page);
      assert.deepEqual(
        c.map((x) => [x.name, x.score, x.badge, x.cls]),
        [
          ['TBD', '—', t('match.badge.tbd'), 'map-card is-pending'],
          ['TBD', '—', t('match.badge.tbd'), 'map-card is-pending'],
          ['TBD', '—', t('match.badge.tbd'), 'map-card is-pending'],
        ],
      );
      assert.equal(await page.locator('.veto-list').count(), 0, 'no real veto yet');
      assert.equal(await page.locator('#statsArea').count(), 0, 'no stats before the match');
      // veto simulation: labelled for what it is
      const sim = page.locator('.match-page section', { has: page.locator('.sim-alt') });
      assert.equal(await sim.locator('.section-title').textContent(), `${t('match.vetoSimulation')} ${t('match.simSub')}`);
      assert.equal(await sim.locator('.sim-tab').count(), 2, 'one tab per team that may start the veto');
      assert.equal(await sim.locator('.sim-tab').nth(0).textContent(), t('match.starts', { team: 'FORZE Reload', p: 48 }));
      assert.equal(await sim.locator('.sim-tab').nth(1).textContent(), t('match.starts', { team: 'Lir', p: 52 }));
      assert.equal(await sim.locator('.sim-alt[data-alt="0"]').isVisible(), true);
      assert.equal(await sim.locator('.sim-alt[data-alt="1"]').isHidden(), true);
      assert.ok((await text(page, '.sim-alt[data-alt="0"]')).includes('FORZE Reload removes Inferno'));
      assert.ok((await text(page, '.sim-alt[data-alt="0"]')).includes('49% of simulations'));
      await page.click('.sim-tab[data-alt="1"]');
      assert.equal(await sim.locator('.sim-alt[data-alt="1"]').isVisible(), true, 'the second simulated veto');
      assert.ok((await text(page, '.sim-alt[data-alt="1"]')).includes('Lir removes Dust2'));
      const chances = await texts(page, '.chance-row');
      assert.ok(chances.some((row) => row.startsWith('Cache') && row.endsWith('86 %')), `map chances list Cache 86 %: ${chances.slice(0, 3).join(' | ')}`);
      assert.equal(await page.locator('.chance-row').count(), 7);
      // community poll
      const poll = page.locator('.poll');
      assert.equal(await poll.getAttribute('role'), 'img');
      assert.deepEqual(await texts(page, '.poll-row .num'), ['76.9 %', '23.1 %']);
      assert.deepEqual(await texts(page, '.poll-row > span:first-child'), ['FORZE Reload', 'Lir']);
      const widths = await page.evaluate(() => Array.from(document.querySelectorAll('.poll-bar i')).map((i) => (i as HTMLElement).style.width));
      assert.deepEqual(widths, ['76.9%', '23.1%'], 'the bar is proportional to the two shares');
      assert.equal(await text(page, '.match-page section:has(.poll) .section-sub'), t('match.pollSub'));
      // map stats: three tabs, both teams, "—" where the page shows "-"
      const stats = page.locator('.match-page section', { has: page.locator('.ms-panel') });
      assert.equal(await stats.locator('.ms-tab').count(), 3);
      assert.equal(await stats.locator('.ms-tab').nth(0).textContent(), t('match.metricWin'));
      assert.equal(await stats.locator('.ms-panel[data-metric="win"]').isVisible(), true);
      assert.equal(await stats.locator('.ms-panel[data-metric="ban"]').isHidden(), true);
      assert.equal(await stats.locator('.ms-panel tbody tr').count(), 7 * 3, 'one row per map in each of the three tabs');
      const win = await texts(page, '.ms-panel[data-metric="win"] tbody tr');
      assert.equal(win[0], 'Cache74 %3167 %3', 'the Win % tab carries the captured numbers of the first row');
      await page.click('.ms-tab[data-metric="ban"]');
      assert.equal(await stats.locator('.ms-panel[data-metric="ban"]').isVisible(), true);
      assert.equal(await stats.locator('.ms-panel[data-metric="win"]').isHidden(), true);
      const ban = await texts(page, '.ms-panel[data-metric="ban"] tbody tr');
      assert.ok(ban.some((row) => row.includes('98 %')), 'the Ban % tab carries the captured numbers');
      assert.ok((await texts(page, '.ms-panel .muted')).some((x) => x === '—'), 'a missing percentage prints "—"');
      assert.deepEqual(errors, []);
      assert.deepEqual(foreign, []);
      await page.context().close();
    }

    // ---- the TBD grand final: both names are empty in the DOM ----
    {
      const { html } = await renderHost(CASES[3]);
      const { page, errors, foreign } = await open(html, 768, 'dark');
      assert.equal(await text(page, '.toolbar-title h1'), 'TBD vs TBD', 'the toolbar title names both slots');
      assert.deepEqual(await texts(page, '.series-team'), ['TBD', 'TBD']);
      assert.equal(await text(page, '#seriesScore'), '— : —');
      assert.equal(await text(page, '#phaseBadge'), t('match.phase.upcoming'));
      const c = await cards(page);
      assert.equal(c.length, 5, 'a BO5 lists five maps');
      assert.ok(c.every((x) => x.name === 'TBD' && x.score === '—' && x.badge === t('match.badge.tbd')));
      assert.equal(await page.locator('.badge-live').count(), 0);
      assert.ok((await text(page, '.match-meta')).includes('Best of 5'), 'the format is printed');
      assert.deepEqual(errors, []);
      assert.deepEqual(foreign, []);
      await page.context().close();
    }

    // ---- finished BO5 grand final (Vitality 3 : 0 MOUZ): five cards, two of them never played ----
    {
      const { html, posted } = await renderHost(CASES[5]);
      assert.ok(!posted.some((m) => m.type === 'scoreboard'), 'a finished match opens no live socket');
      const { page, errors, foreign } = await open(html, 768, 'dark');
      assert.equal(await text(page, '.toolbar-title h1'), 'Vitality vs MOUZ');
      assert.equal(await text(page, '#seriesScore'), '3 : 0');
      assert.equal(await text(page, '#phaseBadge'), t('match.phase.finished'));
      const c = await cards(page);
      assert.deepEqual(
        c.map((x) => [x.name, x.score, x.badge]),
        [
          ['Cache', '13 - 8', t('match.badge.final')],
          ['Inferno', '13 - 7', t('match.badge.final')],
          ['Dust2', '16 - 12', t('match.badge.final')],
          ['Mirage', '—', t('match.badge.notPlayed')],
          ['Nuke', '—', t('match.badge.notPlayed')],
        ],
        'the fourth map and the leftover are listed as not played',
      );
      assert.deepEqual(
        c.map((x) => x.sub),
        ['7:5 · 6:3✓ Vitality', '9:3 · 4:4✓ Vitality', `7:5 · 5:7 · ${t('match.overtime', { score: '4:0' })}✓ Vitality`, '', ''],
        'halves, the overtime, and the winner of every played map',
      );
      assert.equal(await page.locator('.map-btn').count(), 4, 'All maps + the three played ones');
      assert.equal(await page.locator('.veto-list li').count(), 7);
      assert.deepEqual(errors, []);
      assert.deepEqual(foreign, []);
      await page.context().close();
    }

    // ---- a live BO3 on its third map, before the stream arrives: the page's own state under "Connecting…" ----
    {
      const { html } = await renderHost(CASES[8]);
      const { page, errors, foreign } = await open(html, 768, 'dark');
      assert.equal(await text(page, '.toolbar-title h1'), 'Spirit Academy vs Lunacy');
      assert.equal(await text(page, '#seriesScore'), '1 : 1', 'two finished maps: one each');
      assert.equal(await text(page, '#phaseBadge'), t('match.phase.live'));
      assert.equal(await text(page, '#liveStatus'), t('match.conn.connecting'));
      assert.equal(await text(page, '#cmMap'), `${t('match.mapOf', { n: 3 })} · Ancient`);
      assert.equal(await text(page, '#cmScore'), '4 : 8', 'the current map card carries the score the page prints');
      assert.equal(await text(page, '#cmBadge'), t('match.phase.live'));
      const c = await cards(page);
      assert.deepEqual(
        c.map((x) => [x.name, x.score, x.badge]),
        [
          ['Dust2', '13 - 10', t('match.badge.final')],
          ['Mirage', '5 - 13', t('match.badge.final')],
          ['Ancient', '4 - 8', t('match.phase.live')],
        ],
      );
      assert.deepEqual(errors, []);
      assert.deepEqual(foreign, []);
      await page.context().close();
    }
  },
);

test(
  'match pages: layout — no horizontal page overflow at 360 … 1440 in dark and light, nothing cut, no page error, no network request',
  { skip: SKIP, timeout: 240000 },
  async () => {
    const rendered: Record<string, { html: string; posted: Posted[] }> = {};
    for (const c of CASES) {
      rendered[c.name] = await renderHost(c);
    }
    if (!existsSync(SHOTS)) {
      mkdirSync(SHOTS, { recursive: true });
    }
    for (const theme of ['dark', 'light'] as const) {
      for (const width of WIDTHS) {
        for (const c of CASES) {
          const { html, posted } = rendered[c.name];
          const { page, errors, foreign } = await open(html, width, theme, c.live ? posted : []);
          const layout = await page.evaluate(() => {
            const doc = document.documentElement;
            // anything sticking out of the page to the right
            const limit = window.innerWidth + 1;
            const offenders = Array.from(document.querySelectorAll('body *'))
              .filter((el) => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.right > limit && !el.closest('.table-scroll') && !el.closest('.logbox') && !el.closest('#roundHistory');
              })
              .slice(0, 5)
              .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]} right=${Math.round(el.getBoundingClientRect().right)}`);
            const scrollables = Array.from(document.querySelectorAll('.table-scroll')).map((el) => ({ w: el.clientWidth, sw: el.scrollWidth }));
            return { scrollWidth: doc.scrollWidth, innerWidth: window.innerWidth, offenders, scrollables, bodyWidth: document.body.getBoundingClientRect().width };
          });
          assert.ok(layout.scrollWidth <= layout.innerWidth, `${c.name} ${theme} ${width}: the page does not scroll sideways (${layout.scrollWidth} > ${layout.innerWidth})`);
          assert.deepEqual(layout.offenders, [], `${c.name} ${theme} ${width}: nothing sticks out of the page`);
          assert.ok(layout.bodyWidth <= width, `${c.name} ${theme} ${width}: the body fits the viewport`);
          if (width === 360 && (c.live || c.name === 'finished')) {
            const box = layout.scrollables.find((s) => s.sw > s.w);
            assert.ok(box, `${c.name} ${theme} ${width}: the wide table scrolls inside its own box, not the page`);
          }
          assert.deepEqual(errors, [], `${c.name} ${theme} ${width}: no page error`);
          assert.deepEqual(foreign, [], `${c.name} ${theme} ${width}: no network request`);
          await page.screenshot({ path: path.join(SHOTS, `${c.name}-${theme}-${width}.png`), fullPage: true });
          await page.context().close();
        }
      }
    }
  },
);

test(
  'live page: connection states and the retry button, refreshing state, details toggle, map change clears the per-map state, stale generations are ignored',
  { skip: SKIP, timeout: 120000 },
  async () => {
    const { html, posted } = await renderHost(CASES[4]);
    const { page, errors, foreign, posted: fromPage } = await open(html, 768, 'dark', posted);
    const gen = posted.find((m) => m.type === 'score')!.generation!;
    const lastScore = posted.filter((m) => m.type === 'score').slice(-1)[0] as Posted & { view: Record<string, unknown> };
    const lastBoardMsg = posted.filter((m) => m.type === 'scoreboard').slice(-1)[0];
    assert.equal(await text(page, '#seriesScore'), '1 : 0');
    assert.equal(await text(page, '#liveStatus'), t('match.conn.live'));
    assert.equal(await page.locator('#connNotice').isHidden(), true);
    assert.equal(await page.locator('#sbHint').isHidden(), true, 'the waiting hint goes once the table is up');
    assert.deepEqual(await fromPage(), [{ type: 'ready' }], 'the page only announced itself');

    // ---- a message of another generation is not for this page ----
    await page.evaluate((m) => window.postMessage(m, '*'), { ...lastScore, generation: gen + 7, view: { ...lastScore.view, series: '7 : 7' } });
    await settle(page);
    assert.equal(await text(page, '#seriesScore'), '1 : 0', 'a stale generation changed nothing');
    const ahead = { ...lastScore, view: { ...lastScore.view, series: '2 : 0' } };
    await page.evaluate((m) => window.postMessage(m, '*'), ahead);
    await settle(page);
    assert.equal(await text(page, '#seriesScore'), '2 : 0', 'a score of this generation updates the header in place');
    const sameCard = page.locator('#mapCards .map-card[data-ordinal="2"]');
    await sameCard.evaluate((el) => ((el as unknown as { __id: number }).__id = 42));
    await page.evaluate((m) => window.postMessage(m, '*'), lastScore);
    await settle(page);
    assert.equal(await text(page, '#seriesScore'), '1 : 0');
    assert.equal(await sameCard.evaluate((el) => (el as unknown as { __id: number }).__id), 42, 'the card element survived the update');

    // ---- details toggle: the advanced columns ----
    assert.equal(await page.locator('.sb-table.show-adv').count(), 0);
    assert.equal(await page.locator('#playerTable td[data-col="kast"]').first().isVisible(), false);
    await page.click('#sbDetails');
    assert.equal(await page.locator('#sbDetails').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#playerTable td[data-col="kast"]').first().isVisible(), true, 'KAST & co. revealed');
    assert.equal(await page.locator('#playerTable td[data-col="trades"]').first().isVisible(), true);
    assert.equal(await page.locator('#playerTable td[data-col="weapon"]').first().isVisible(), true, 'the base columns stay');
    await page.click('#sbDetails');
    assert.equal(await page.locator('#playerTable td[data-col="kast"]').first().isVisible(), false);

    // ---- connection states ----
    const status = async (state: string, extra: Record<string, unknown> = {}): Promise<void> => {
      await page.evaluate((m) => window.postMessage(m, '*'), { type: 'status', generation: gen, state, updatedAt: null, retries: 0, ...extra });
      await settle(page);
    };
    await status('reconnecting', { retries: 3 });
    assert.equal(await text(page, '#liveStatus'), t('match.conn.reconnecting', { n: 3 }));
    assert.equal(await page.locator('#connNotice').isHidden(), false, 'a visible warning while the stream is down');
    assert.ok((await text(page, '#connNotice')).includes(t('match.conn.notice')));
    assert.equal(await page.locator('#connNotice .btn-primary').count(), 1, 'with the retry button');
    await status('stale', { updatedAt: Date.now() - 60000 });
    assert.ok((await text(page, '#liveStatus')).startsWith(t('match.conn.stale', { time: '' }).replace(/\s+$/, '')), 'stale shows the time of the last update');
    await status('disconnected');
    assert.equal(await text(page, '#liveStatus'), t('match.conn.offline'));
    assert.equal(await page.locator('#liveStatus').evaluate((el) => el.classList.contains('is-offline')), true);
    const sent = await fromPage();
    await page.click('#reconnectBtn');
    assert.deepEqual((await fromPage()).slice(sent.length), [{ type: 'reconnectLive' }], 'Retry asks the host for a new socket');
    await status('live');
    assert.equal(await page.locator('#connNotice').isHidden(), true, 'the warning goes when data flows again');
    assert.equal(await text(page, '#liveStatus'), t('match.conn.live'));
    await status('connecting');
    assert.equal(await page.locator('#connNotice').isHidden(), true, 'a fresh connection is not warned about at once');

    // ---- refreshing: the page stays, marked as refreshing, until the new one lands ----
    await page.evaluate(() => window.postMessage({ type: 'refreshing' }, '*'));
    await settle(page);
    assert.equal(await page.locator('#btnRefresh').isDisabled(), true, 'the refresh button is disabled meanwhile');
    assert.equal(await page.evaluate(() => document.body.classList.contains('is-refreshing')), true);
    assert.equal(await page.locator('#seriesScore').count(), 1, 'the old content stays on screen');
    assert.equal(await text(page, '#liveStatus'), t('match.refreshing'));

    // ---- a new map: nothing of the previous map leaks ----
    const board = (over: Record<string, unknown>): Posted => ({ type: 'scoreboard', generation: gen, at: Date.now(), board: { ...(lastBoardMsg.board as Record<string, unknown>), ...over } });
    const outcome = (type: string, roundOrdinal: number): { type: string; roundOrdinal: number; survivingPlayers: number } => ({ type, roundOrdinal, survivingPlayers: type === 'lost' ? 0 : 2 });
    const cache = board({
      mapName: 'de_cache',
      round: 3,
      roundState: 'started',
      bombPlanted: false,
      clockIsBombTimer: false,
      roundTimeRemainingMS: 60000,
      history: {
        ct: { firstHalf: [outcome('CTs_Win', 1), outcome('lost', 2), outcome('CTs_Win', 3)], secondHalf: [] },
        t: { firstHalf: [outcome('lost', 1), outcome('Terrorists_Win', 2), outcome('lost', 3)], secondHalf: [] },
      },
    });
    await page.evaluate((m) => window.postMessage(m, '*'), cache);
    await settle(page);
    assert.equal(await text(page, '#rlRound'), t('match.roundOf', { n: 3 }));
    assert.equal(await text(page, '#rlState'), t('match.round.live'));
    assert.match(await text(page, '#roundClock'), /^[01]:\d\d$/, 'the round clock runs');
    assert.equal(await page.locator('#roundHistory .rh-w').count(), 3, 'three rounds on the strip');
    assert.equal(await page.locator('#roundHistory td:not(.rh-gap)').count(), 3 + 6, 'a number cell and one cell per team for each round');
    await page.evaluate((m) => window.postMessage(m, '*'), board({ bombPlanted: true, clockIsBombTimer: true, roundTimeRemainingMS: 30000 }));
    await settle(page);
    assert.equal(await page.locator('#rlBomb').isHidden(), false, 'the plant is announced');
    assert.ok(/^0:(29|30)$/.test(await text(page, '#roundClock')), `the clock counts the bomb down (${await text(page, '#roundClock')})`);
    await page.evaluate((m) => window.postMessage(m, '*'), board({ bombPlanted: false }));
    await settle(page);
    assert.equal(await page.locator('#rlBomb').isHidden(), true, 'the plant badge goes with the next round');
    // the next map: an empty strip, no clock, the freeze of its first round
    const mirage = board({
      mapName: 'de_mirage',
      round: 0,
      roundState: 'freezePeriod',
      clockIsBombTimer: false,
      roundTimeRemainingMS: 0,
      history: { ct: { firstHalf: [], secondHalf: [] }, t: { firstHalf: [], secondHalf: [] } },
    });
    await page.evaluate((m) => window.postMessage(m, '*'), mirage);
    await settle(page);
    assert.equal(await page.locator('#roundHistory .rh-w').count(), 0, 'the previous map rounds are gone');
    assert.equal(await page.locator('#roundHistory td').count(), 0);
    assert.equal(await text(page, '#rlRound'), t('match.roundOf', { n: 1 }), 'the freeze announces the round about to begin');
    assert.equal(await text(page, '#rlState'), t('match.round.freeze'));
    assert.equal(await text(page, '#roundClock'), '', 'nothing to count during the freeze');
    assert.equal(await page.locator('#rlBomb').isHidden(), true);
    assert.equal(await page.locator('#playerTable tr.p-row').count(), 10, 'the same ten players on the new map');
    assert.equal(await page.locator('#playerTable tr.p-row[data-pid]').count(), 10);
    assert.deepEqual(errors, []);
    assert.deepEqual(foreign, []);
    await page.context().close();
  },
);

test(
  'round history after the side switch: the real board of match 2400819 (map 3, second half) gives every team its own first half',
  { skip: SKIP, timeout: 60000 },
  async (ctx) => {
    const file = FIX('scorebot', 'match-live3-2400819.passive.jsonl');
    if (!existsSync(file)) {
      ctx.skip(`scorebot recording absent: ${file} (gitignored capture; re-run the capture script to recreate it)`);
      return;
    }
    // the last board the official page received: Spirit Academy 4 : 11 Lunacy, round 15 — Spirit Academy started CT and play T now
    const frames = (readFileSync(file, 'utf8').split('\n').filter(Boolean) as string[]).map((line) => JSON.parse(line) as { dir: string; data?: string });
    const wires = frames
      .filter((f) => f.dir === 'ws-in' && f.data?.startsWith('42'))
      .map((f) => JSON.parse(f.data!.slice(2)) as [string, Record<string, unknown>])
      .filter(([name]) => name === 'scoreboard')
      .map(([, payload]) => payload);
    const wire = wires[wires.length - 1];
    const board = summarizeScoreboard(wire)!;
    assert.deepEqual([board.teams.t.name, board.teams.ct.name, board.teams.t.score, board.teams.ct.score, board.startingCtId], ['Spirit Academy', 'Lunacy', 4, 11, 7900]);

    const { html, posted } = await renderHost(CASES[8]);
    // the page embeds the generation it was rendered for (DATA.gen) and drops every message of another one
    const gen = Number(/"gen":(\d+)/.exec(html)![1]);
    const { page, errors, foreign } = await open(html, 768, 'dark', posted);
    await page.evaluate((m) => window.postMessage(m, '*'), { type: 'scoreboard', generation: gen, board, at: Date.now() });
    await settle(page);

    // what the page must print, straight from the wire: a team's own arrays (the ones under its CURRENT side),
    // its side in a half from where it started — the first half is the one the old reading swapped
    interface Outcome {
      type: string;
      roundOrdinal: number;
      survivingPlayers: number;
    }
    const historyOf = (side: 'ct' | 't'): { firstHalf: Outcome[]; secondHalf: Outcome[] } => board.history[side];
    const expectedRow = (team: string, own: { firstHalf: Outcome[]; secondHalf: Outcome[] }, sides: [string, string]): { team: string; cells: { won: boolean; title: string }[] } => {
      const rounds = [...own.firstHalf, ...own.secondHalf];
      return {
        team,
        cells: rounds.map((r, i) => {
          const vars = { n: i + 1, team, side: sides[i < own.firstHalf.length ? 0 : 1], k: r.survivingPlayers };
          return r.type === 'lost'
            ? { won: false, title: t('match.roundLostTip', vars) }
            : { won: true, title: t('match.roundWonTip', { ...vars, type: r.type.replace(/_/g, ' ') }) };
        }),
      };
    };
    const spirit = expectedRow('Spirit Academy', historyOf('t'), ['CT', 'T']);
    const lunacy = expectedRow('Lunacy', historyOf('ct'), ['T', 'CT']);
    assert.deepEqual([spirit.cells.filter((c) => c.won).length, lunacy.cells.filter((c) => c.won).length], [4, 11], '4 : 11 — and 4 + 11 = the 15 rounds the board has counted');

    const printed = await page.evaluate(() =>
      [...document.querySelectorAll('#roundHistory tr')].slice(1).map((tr) => ({
        team: tr.querySelector('.rh-team')?.textContent ?? '',
        cells: [...tr.querySelectorAll('td:not(.rh-gap)')].map((td) => ({ won: td.classList.contains('rh-w'), title: td.getAttribute('title') ?? '' })),
      })),
    );
    assert.deepEqual(printed, [spirit, lunacy], 'team 1 on the first row, team 2 on the second, every round as the wire has it');
    assert.deepEqual(errors, []);
    assert.deepEqual(foreign, []);
    await page.screenshot({ path: path.join(SHOTS, 'live-map3-real-board-dark-768.png'), fullPage: true });
    await page.context().close();
  },
);
