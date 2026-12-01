/**
 * Sidebar data paths against today's real captures (tests/fixtures/html):
 * the list parsers against the ids counted from the page itself, the event
 * children (TBD rounds kept, a failed results load, "load more"), the sort
 * and the api cache rules. Everything runs offline — pages come from disk
 * through the engine stub, the scorebot through a scripted server — and a
 * test whose capture is absent is skipped, never failed.
 *
 * What the captures cannot show (a failed load, a full page of results) is
 * driven by SYNTHETIC rows (shape of src/hltv/types.ts): invented ids and
 * team names.
 */
import * as assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as cheerio from 'cheerio';
import * as vscode from 'vscode';
import { EventSummary, Match, ResultMatch } from '../../src/hltv/types';
import * as api from '../../src/hltv/api';
import { engine } from '../../src/hltv/engine';
import { parseMatchesPage } from '../../src/hltv/parse/matches';
import { parseResultsPage } from '../../src/hltv/parse/results';
import { scorebot } from '../../src/hltv/scorebot';
import { t } from '../../src/i18n';
import { MatchNode, sortMatches } from '../../src/views/common';
import { ResultNode } from '../../src/views/resultsView';
import { EventNode, EventsView } from '../../src/views/eventsView';
import { FakeScorebot, flush } from '../helpers/fake-scorebot';

// the views talk to the scorebot singleton: route it to a scripted server
// before anything can subscribe, so no test can reach the network
scorebot.setTransport(new FakeScorebot().transport);

const BASE = 'https://www.hltv.org';
const HTML_DIR = path.resolve(process.cwd(), 'tests', 'fixtures', 'html');

/** Why a test on these captures has to be skipped: the first of them not on this machine. */
const missing = (...names: string[]): string | false => {
  const absent = names.find((name) => !existsSync(path.join(HTML_DIR, name)));
  return absent ? `capture absent: tests/fixtures/html/${absent}` : false;
};

const page = (name: string): string => readFileSync(path.join(HTML_DIR, name), 'utf8');

/**
 * The engine for one test: every page comes from a capture by URL, anything
 * else fails the test instead of becoming a request.
 */
class Captured {
  /** every URL asked for, in order */
  readonly asked: string[] = [];

  constructor(private readonly pages: Record<string, string>) {}

  install(): this {
    engine.getHtml = async (url) => {
      this.asked.push(url);
      const file = this.pages[url];
      assert.ok(file, `no capture is mapped for ${url}`);
      return page(file);
    };
    return this;
  }
}

/** A team the page does not name yet, as the parser leaves it. */
const unnamed = (name: string): boolean => !name || name === '?' || /^tbd$/i.test(name.trim());

/** SYNTHETIC EventSummary. */
function event(id: number): EventSummary {
  return {
    id,
    url: `/events/${id}/synthetic-cup`,
    name: `SYNTHETIC Cup ${id}`,
    dateText: '',
    dateStart: null,
    prize: '',
    teamsCount: '',
    location: '',
    type: '',
    big: false,
    ongoing: true,
  };
}

/** SYNTHETIC Match row: ids, teams and event are invented. */
function match(id: number): Match {
  return {
    id,
    url: `/matches/${id}/synthetic-a-vs-synthetic-b`,
    team1: { id: 9001, name: 'Synthetic A' },
    team2: { id: 9002, name: 'Synthetic B' },
    event: { id: 55, name: 'SYNTHETIC Cup 55' },
    startTime: 1_700_000_000_000,
    format: 'bo3',
    stars: 0,
    live: false,
    lan: false,
  };
}

/** SYNTHETIC ResultMatch row. */
function result(id: number): ResultMatch {
  return {
    id,
    url: `/matches/${id}/synthetic-a-vs-synthetic-b`,
    team1: { id: 9001, name: 'Synthetic A' },
    team2: { id: 9002, name: 'Synthetic B' },
    score1: '2',
    score2: '0',
    event: { id: 55, name: 'SYNTHETIC Cup 55' },
    startTime: 1_700_000_000_000 + id,
    format: 'bo3',
    stars: 0,
  };
}

/** SYNTHETIC ResultMatch rows numbered from `first`: one page of `count`. */
const resultPage = (first: number, count: number): ResultMatch[] => Array.from({ length: count }, (_, i) => result(first + i));

type Child = EventNode | MatchNode | ResultNode | vscode.TreeItem;

/** What each child of an event is: "match", "result", the "error" row or the "more" row. */
function kinds(children: ReadonlyArray<Child>): string[] {
  return children.map((n) => {
    if (n instanceof MatchNode) {
      return 'match';
    }
    if (n instanceof ResultNode) {
      return 'result';
    }
    const icon = n.iconPath instanceof vscode.ThemeIcon ? n.iconPath.id : String(n.iconPath);
    assert.ok(icon === 'error' || icon === 'more', `a plain row is an error or a "load more", not a "${icon}"`);
    return icon;
  });
}

const errorLabel = (msg: string): string => t('view.loadError', { msg });

/** The first event of the root list, expanded once. */
async function expandedEvent(view: EventsView): Promise<{ node: EventNode; children: Child[] }> {
  const [node] = (await view.getChildren()) as EventNode[];
  return { node, children: await view.getChildren(node) };
}

// ---------------------------------------------------------------------------
// parsers against the captures
// ---------------------------------------------------------------------------

// [capture, distinct data-match-id on it]
const MATCH_PAGES: [string, number][] = [
  ['matches.html', 175],
  ['event-matches-9304.html', 9],
  ['event-matches-9495.html', 29],
  ['event-matches-8302.html', 41],
];

for (const [file, expected] of MATCH_PAGES) {
  test(`parseMatchesPage: ${file} is exactly the page's distinct data-match-id set (${expected})`, { skip: missing(file) }, () => {
    const html = page(file);
    // counted here, independently of the parser
    const $ = cheerio.load(html);
    const inPage = new Set<string>();
    $('.match-wrapper[data-match-id]').each((_, el) => {
      inPage.add($(el).attr('data-match-id')!);
    });
    assert.equal(inPage.size, expected, 'the capture is the one this test was written against');

    const parsed = parseMatchesPage(html);
    const ids = parsed.map((m) => String(m.id));
    assert.deepEqual([...new Set(ids)].sort(), [...inPage].sort(), 'same id set');
    assert.equal(ids.length, inPage.size, 'and no id twice');
  });
}

test('parseResultsPage: results.html gives 100 distinct rows; a map abbreviation reads bo1 + map, bo3 stays bo3', { skip: missing('results.html') }, () => {
  const html = page('results.html');
  const results = parseResultsPage(html);
  assert.equal(new Set(results.map((r) => r.id)).size, 100);
  assert.equal(results.length, 100, 'the featured block repeats 24 rows: each is kept once');

  // the map column as the page writes it, per match id (counted here, independently of the parser)
  const written = new Map<string, string>();
  const $ = cheerio.load(html);
  $('.result-con').each((_, el) => {
    const id = /\/matches\/(\d+)\//.exec($(el).find('a.a-reset').first().attr('href') ?? '')![1];
    if (!written.has(id)) {
      written.set(id, $(el).find('.map-text').first().text().trim());
    }
  });
  const MAPS: Record<string, string> = { inf: 'Inferno', mrg: 'Mirage', nuke: 'Nuke', anc: 'Ancient', cch: 'Cache', anb: 'Anubis', d2: 'Dust2' };
  let bo1 = 0;
  let bo3 = 0;
  let defaults = 0;
  for (const r of results) {
    const text = written.get(String(r.id))!;
    if (MAPS[text]) {
      assert.equal(r.format, 'bo1', `match ${r.id}: "${text}" is one map, so a BO1`);
      assert.equal(r.map, MAPS[text]);
      bo1++;
    } else {
      assert.equal(r.format, text, `match ${r.id}: "${text}" is kept as written`);
      assert.equal(r.map, undefined, `match ${r.id}: "${text}" is not a map`);
    }
    if (text === 'bo3') {
      bo3++;
    }
    if (text === 'def') {
      // a win by default is a 0 - 1 without a map
      assert.equal(`${r.score1}-${r.score2}`, '0-1');
      defaults++;
    }
  }
  assert.ok(bo1 > 0 && bo3 > 0, 'the capture has BO1 and BO3 rows');
  assert.ok(defaults > 0, 'the capture has wins by default');
});

test('parseResultsPage: an event page names its event in the filter header, its rows carry it', { skip: missing('results-event-9304.html') }, () => {
  const results = parseResultsPage(page('results-event-9304.html'));
  assert.equal(results.length, 24);
  for (const r of results) {
    assert.deepEqual([r.event.id, r.event.name], [9304, 'PGL Major Singapore 2026 Stage 2']);
  }
});

// ---------------------------------------------------------------------------
// sort
// ---------------------------------------------------------------------------

const nativeSort = Array.prototype.sort;

/**
 * An Array.prototype.sort that is NOT stable: equal elements come back in
 * reverse list order unless the comparator orders them itself (a stable sort
 * of the reversed list).
 */
function unstableSort(this: unknown[], compare?: (a: unknown, b: unknown) => number): unknown[] {
  const sorted: unknown[] = Reflect.apply(nativeSort, [...this].reverse(), [compare]);
  this.splice(0, this.length, ...sorted);
  return this;
}

test('sortMatches: live first, then by start time, unknown times last, equal keys in list order', () => {
  const row = (id: number, startTime: number | null, live = false): Match => ({ ...match(id), startTime, live });
  const ids = (list: Match[]): number[] => list.map((m) => m.id);
  const input = [row(1, 300), row(2, null), row(3, 100), row(4, 100), row(5, null), row(6, 200, true), row(7, null, true)];
  const expected = [6, 7, 3, 4, 1, 2, 5];
  const check = (): void => {
    assert.deepEqual(ids(sortMatches(input)), expected);
    assert.deepEqual(ids(input), [1, 2, 3, 4, 5, 6, 7], 'the input is left in its order');
    // equal keys follow the list, not the id
    assert.deepEqual(ids(sortMatches([row(4, 100), row(3, 100)])), [4, 3]);
    assert.deepEqual(ids(sortMatches([row(5, null), row(2, null)])), [5, 2]);
  };
  check();
  // the order of equal rows is the comparator's own doing, not the engine's
  // sort being stable: same result under an unstable one
  Array.prototype.sort = unstableSort as unknown as typeof nativeSort;
  try {
    assert.deepEqual([3, 1, 2].sort((a, b) => 0), [2, 1, 3], 'sanity: the stand-in sort really is unstable');
    check();
  } finally {
    Array.prototype.sort = nativeSort;
  }
});

// ---------------------------------------------------------------------------
// events view
// ---------------------------------------------------------------------------

test('events view: every TBD-vs-TBD round of the CCT 9495 capture is a child, labelled "TBD - TBD"', { skip: missing('event-matches-9495.html') }, async () => {
  api.clearAllCaches();
  new Captured({ [`${BASE}/events/9495/matches`]: 'event-matches-9495.html' }).install();
  const view = new EventsView(async () => [event(9495)], api.getEventMatches, async () => []);
  try {
    const html = page('event-matches-9495.html');
    const parsed = parseMatchesPage(html);
    const bothUnnamed = (m: Match): boolean => unnamed(m.team1.name) && unnamed(m.team2.name);
    const tbd = parsed.filter(bothUnnamed).length;
    assert.ok(tbd > 0, 'the capture has unnamed rounds at all');
    // the only rows the view may leave out: no id, no link and no teams
    const expected = parsed.filter((m) => m.id || m.url || !bothUnnamed(m)).map((m) => m.id).sort((a, b) => a - b);
    const hubTitle = cheerio.load(html)('.event-hub-title').first().text().trim();

    const { children } = await expandedEvent(view);
    await flush();
    const shown = children.filter((n): n is MatchNode => n instanceof MatchNode);
    assert.equal(shown.length, children.length, 'an event without results lists its matches and nothing else');
    assert.deepEqual(
      shown.map((n) => n.match.id).sort((a, b) => a - b),
      expected,
      'no match is dropped',
    );
    assert.equal(shown.filter((n) => bothUnnamed(n.match)).length, tbd, 'every unnamed round is among them');
    for (const n of shown) {
      assert.ok(!String(n.label).includes('?'), `"${n.label}" reads as two teams`);
      // the page names the event once, in its header, and numbers it on every row
      assert.deepEqual([n.match.event.id, n.match.event.name], [9495, hubTitle], 'the row names its event');
      if (bothUnnamed(n.match)) {
        assert.equal(n.label, 'TBD - TBD');
        // shown as TBD, not turned into a team
        assert.deepEqual([n.match.team1.id, n.match.team2.id], [null, null]);
      }
    }
  } finally {
    view.dispose();
  }
  assert.deepEqual(scorebot.subscribedMatchIds(), [], 'the live row of the capture was released');
});

test('events view: PGL Major Stage 2 (9304) lists its 9 matches and 24 results from the captures, without a "load more" row', { skip: missing('event-matches-9304.html', 'results-event-9304.html') }, async () => {
  api.clearAllCaches();
  const captured = new Captured({
    [`${BASE}/events/9304/matches`]: 'event-matches-9304.html',
    [`${BASE}/results?event=9304`]: 'results-event-9304.html',
  }).install();
  const view = new EventsView(async () => [event(9304)], api.getEventMatches, api.getEventResults);
  try {
    const { node, children } = await expandedEvent(view);
    assert.deepEqual(kinds(children), [...Array<string>(9).fill('match'), ...Array<string>(24).fill('result')]);
    assert.deepEqual(captured.asked, [`${BASE}/events/9304/matches`, `${BASE}/results?event=9304`]);
    assert.equal(node.resultsComplete, true, '24 rows are not a full page: nothing is offered behind them');

    const results = children.filter((n): n is ResultNode => n instanceof ResultNode);
    const eventName = cheerio.load(page('results-event-9304.html'))('.filter-event-name a').first().text().trim();
    assert.ok(eventName.length > 0);
    assert.ok(results.every((n) => n.result.event.id === 9304 && n.result.event.name === eventName), 'every row names its event');
    assert.ok(results.some((n) => n.result.format === 'bo1' && n.result.map), 'the BO1 rows carry their map');
    assert.ok(results.some((n) => String(n.description).includes('BO1 · ')), 'and say so: BO1 · <MAP>');
  } finally {
    view.dispose();
  }
});

test('events view: a failed results load costs the results alone — one error row — and the next expand recovers', async () => {
  let resultsFail = true;
  let matchesFail = false;
  let resultsCalls = 0;
  const view = new EventsView(
    async () => [event(55)],
    async () => {
      if (matchesFail) {
        throw new Error('synthetic outage (matches)');
      }
      return [match(10), match(11)];
    },
    async () => {
      resultsCalls++;
      if (resultsFail) {
        throw new Error('synthetic outage (results)');
      }
      return resultPage(1, 2);
    },
  );
  try {
    const [node] = (await view.getChildren()) as EventNode[];
    const resultsError = errorLabel('Error: synthetic outage (results)');
    const matchesError = errorLabel('Error: synthetic outage (matches)');

    const first = await view.getChildren(node);
    assert.deepEqual(kinds(first), ['match', 'match', 'error']);
    assert.equal(first.filter((n) => n.label === resultsError).length, 1, 'the matches are listed, and exactly one error row stands for the results');
    assert.equal(resultsCalls, 1);

    // collapse and expand again: the loader works now
    resultsFail = false;
    const second = await view.getChildren(node);
    assert.deepEqual(kinds(second), ['match', 'match', 'result', 'result']);
    assert.ok(!second.some((n) => n.label === resultsError), 'the error row is gone');
    assert.equal(resultsCalls, 2);

    // the other way round: the matches failing costs the matches alone
    matchesFail = true;
    const third = await view.getChildren(node);
    assert.deepEqual(kinds(third), ['error', 'result', 'result']);
    assert.equal(third[0].label, matchesError);
    assert.equal(resultsCalls, 2, 'a section that is loaded is not requested again by an expand');
  } finally {
    view.dispose();
  }
});

test('events view: both lists failing on the first expand gives an error row for each', async () => {
  const view = new EventsView(
    async () => [event(55)],
    async () => {
      throw new Error('synthetic outage (matches)');
    },
    async () => {
      throw new Error('synthetic outage (results)');
    },
  );
  try {
    const { children } = await expandedEvent(view);
    assert.deepEqual(
      children.map((n) => n.label),
      [errorLabel('Error: synthetic outage (matches)'), errorLabel('Error: synthetic outage (results)')],
    );
  } finally {
    view.dispose();
  }
});

test('events view: a full page of results offers "load more" — never fetched unprompted — and it appends the next offset', async () => {
  const offsets: number[] = [];
  let failOnce = false;
  const loader = async (_eventId: number, offset: number): Promise<ResultMatch[]> => {
    offsets.push(offset);
    if (offset === 0) {
      return resultPage(1, api.RESULTS_PAGE_SIZE);
    }
    if (failOnce) {
      failOnce = false;
      throw new Error('synthetic outage');
    }
    return resultPage(101, 41);
  };
  const view = new EventsView(async () => [event(55)], async () => [], loader);
  try {
    const [node] = (await view.getChildren()) as EventNode[];
    const first = await view.getChildren(node);
    assert.deepEqual(kinds(first), [...Array<string>(100).fill('result'), 'more']);
    assert.deepEqual(offsets, [0], 'the pages behind the first are not fetched on their own');

    const more = first[100];
    assert.equal(more.label, t('view.loadMore'));
    assert.equal(more.contextValue, 'hltv-card');
    assert.equal(more.command?.command, 'hltv.loadMoreEventResults');
    // VS Code copies command arguments: only the event id — a plain number —
    // arrives intact, the view finds its live node by it
    assert.deepEqual(more.command?.arguments, [55]);
    assert.equal(node.resultsComplete, false, 'a full page may be followed by another');

    const rendered: unknown[] = [];
    view.onDidChangeTreeData((element) => rendered.push(element));

    // the click runs through the command the view registered; the request fails
    failOnce = true;
    await vscode.commands.executeCommand('hltv.loadMoreEventResults', more.command!.arguments![0]);
    assert.deepEqual(offsets, [0, 100], 'the page after the first was asked for');
    assert.ok(rendered.length === 1 && rendered[0] === node, 'the event is rendered again');
    const afterFailure = await view.getChildren(node);
    assert.deepEqual(kinds(afterFailure), [...Array<string>(100).fill('result'), 'error']);
    assert.equal(afterFailure[100].label, errorLabel('Error: synthetic outage'));
    assert.deepEqual(afterFailure[100].command, more.command, 'the error row is what retries');
    assert.deepEqual(offsets, [0, 100], 'and rendering it asks for nothing on its own');

    // clicked again: the page arrives, and a short one closes the list
    await vscode.commands.executeCommand('hltv.loadMoreEventResults', more.command!.arguments![0]);
    assert.deepEqual(offsets, [0, 100, 100]);
    const second = await view.getChildren(node);
    assert.deepEqual(kinds(second), Array<string>(141).fill('result'));
    assert.ok(second[0] === first[0], 'the rows already shown keep their cards');
    assert.equal((second[100] as ResultNode).result.id, 101);
    assert.equal(node.resultsComplete, true);
  } finally {
    view.dispose();
  }
  // the command went with the view
  await vscode.commands.executeCommand('hltv.loadMoreEventResults', 55);
  assert.deepEqual(offsets, [0, 100, 100]);
});

test('events view: loadMoreResults takes the event id, the live node, or a plain copy of it; anything else is a no-op', async () => {
  const offsets: number[] = [];
  const loader = async (_eventId: number, offset: number): Promise<ResultMatch[]> => {
    offsets.push(offset);
    return resultPage(1 + offset, api.RESULTS_PAGE_SIZE);
  };
  const view = new EventsView(async () => [event(55), event(56)], async () => [], loader);
  try {
    const root = (await view.getChildren()) as EventNode[];
    const [node, other] = root;
    await view.getChildren(node);
    await view.getChildren(other);
    assert.deepEqual(offsets, [0, 0]);

    // not this event's, or nothing at all
    await view.loadMoreResults(999);
    await view.loadMoreResults(undefined as unknown as EventNode);
    assert.deepEqual(offsets, [0, 0]);

    await view.loadMoreResults(56);
    assert.deepEqual(offsets, [0, 0, 100], 'by id: the event asked for');
    assert.equal(other.results.length, 200);

    // what a command hands over for a node: a plain copy, its own object gone
    const copy: unknown = JSON.parse(JSON.stringify(node));
    assert.ok(!(copy instanceof EventNode), 'sanity: the copy is not the node');
    await view.loadMoreResults(copy as EventNode);
    assert.deepEqual(offsets, [0, 0, 100, 100]);
    assert.equal(node.results.length, 200, 'the pages landed on the live node');
    assert.equal((copy as EventNode).results.length, 100, 'not on the copy');
  } finally {
    view.dispose();
  }
});

test('events view: a short results page (41 rows) closes the list, with no "load more" row', async () => {
  let calls = 0;
  const loader = async (): Promise<ResultMatch[]> => {
    calls++;
    return resultPage(1, 41);
  };
  const view = new EventsView(async () => [event(55)], async () => [], loader);
  try {
    const { node, children } = await expandedEvent(view);
    assert.deepEqual(kinds(children), Array<string>(41).fill('result'));
    assert.equal(node.resultsComplete, true);
    assert.equal(calls, 1);
    await view.loadMoreResults(node);
    assert.equal(calls, 1, 'behind a short page nothing is asked for');
  } finally {
    view.dispose();
  }
});

// ---------------------------------------------------------------------------
// api
// ---------------------------------------------------------------------------

test('api.getSiteCss: a failed stylesheet fetch is not remembered; Refresh drops one that succeeded', async () => {
  let sheet = '';
  engine.getText = async () => sheet;
  api.clearAllCaches();
  const urls = [`${BASE}/a.css`, `${BASE}/b.css`];

  await assert.rejects(api.getSiteCss(urls), /no stylesheet could be loaded/);
  sheet = 'body{}';
  assert.equal(await api.getSiteCss(urls), 'body{}\nbody{}', 'the next load goes through, no module restart needed');
  sheet = 'body{color:red}';
  assert.equal(await api.getSiteCss(urls), 'body{}\nbody{}', 'loaded once per session');

  await api.clearAllCaches();
  assert.equal(await api.getSiteCss(urls), 'body{color:red}\nbody{color:red}', 'Refresh makes the next load fetch again');
});

test('api.getSiteCss: the sheets load one after another in cascade order, all of them; a missing one fails the whole set and only it is refetched', async () => {
  const asked: string[] = [];
  let inFlight = 0;
  let busiest = 0;
  // SYNTHETIC: the main layout sheet is unreachable while the icon sheet is not
  let layoutSheetDown = true;
  engine.getText = async (url) => {
    asked.push(url);
    busiest = Math.max(busiest, ++inFlight);
    await new Promise<void>((resolve) => setImmediate(resolve));
    inFlight--;
    return layoutSheetDown && url.endsWith('/layout.css') ? '' : `/* ${url} */`;
  };
  api.clearAllCaches();
  const urls = ['/icons.css', '/layout.css', '/third.css', '/fourth.css'].map((p) => BASE + p);

  // the incomplete set is reported as such and is not what the cache remembers
  const partial = await api.getSiteStylesheets(urls);
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.missing, [`${BASE}/layout.css`]);
  assert.equal(partial.css, `/* ${BASE}/icons.css */\n/* ${BASE}/third.css */\n/* ${BASE}/fourth.css */`);
  assert.deepEqual(asked, urls, 'in cascade order, all of them — no fixed cut-off');
  assert.equal(busiest, 1, 'one navigation at a time');
  // the strict view refuses the incomplete set, and asks for the missing sheet again (nothing was cached)
  await assert.rejects(api.getSiteCss(urls), /stylesheet not loaded: .*layout\.css/);
  assert.deepEqual(asked.slice(4), [`${BASE}/layout.css`]);

  // a Retry loads the missing sheet only; the set is complete and cached
  layoutSheetDown = false;
  assert.equal(await api.getSiteCss(urls), urls.map((u) => `/* ${u} */`).join('\n'));
  assert.deepEqual(asked.slice(5), [`${BASE}/layout.css`], 'only the missing sheet is refetched');
  assert.equal(await api.getSiteCss(urls), urls.map((u) => `/* ${u} */`).join('\n'), 'loaded once per session');
  assert.equal(asked.length, 6);
});

test('api.getSiteCss: an empty stylesheet list is never "complete"', async () => {
  api.clearAllCaches();
  const none = await api.getSiteStylesheets([]);
  assert.deepEqual(none, { css: '', complete: false, missing: [] });
  await assert.rejects(api.getSiteCss([]), /no stylesheet could be loaded/);
});

test('api.getSiteCss: with a cache directory a sheet is read from the site once — later sessions take it from disk', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hltv-css-'));
  api.setCacheDir(path.join(dir, 'css'));
  let asked = 0;
  engine.getText = async (url) => {
    asked++;
    return `/* ${url} */`;
  };
  const urls = [`${BASE}/icons-4.7.0.css`, `${BASE}/layout-2b4580.css`];
  try {
    api.clearAllCaches();
    assert.equal(await api.getSiteCss(urls), urls.map((u) => `/* ${u} */`).join('\n'));
    assert.equal(asked, 2, 'first session: both sheets from the site');

    api.clearAllCaches(); // what a new session starts from
    assert.equal(await api.getSiteCss(urls), urls.map((u) => `/* ${u} */`).join('\n'));
    assert.equal(asked, 2, 'next session: both from disk, nothing requested');
    assert.equal(readdirSync(path.join(dir, 'css')).length, 2, 'one file per sheet');
  } finally {
    api.clearAllCaches();
    api.setCacheDir(null);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('api.getNewsDetail returns the stylesheet URLs parsed from the page in document order', async () => {
  const url = '/news/1/synthetic';
  api.clearDetailCache(url);
  engine.getHtml = async (requested) => {
    assert.equal(requested, BASE + url);
    return `<link href='/first.css' rel='stylesheet'>
      <link rel='stylesheet' href='//resources.hltv.org/second.css'>
      <link rel='alternate' href='/ignore.css'>
      <article class='newsitem'><h1>HLTV news</h1></article>`;
  };
  const detail = await api.getNewsDetail(url);
  assert.equal(detail.title, 'HLTV news');
  assert.deepEqual(detail.cssUrls, [`${BASE}/first.css`, 'https://resources.hltv.org/second.css']);
});

test('api.getEventResults: /results?event=<id>[&offset=<n>], one cache entry per (event, offset)', { skip: missing('results-event-9304.html', 'results-offset-100.html') }, async () => {
  api.clearAllCaches();
  const captured = new Captured({
    [`${BASE}/results?event=9304`]: 'results-event-9304.html',
    [`${BASE}/results?event=9304&offset=100`]: 'results-offset-100.html',
  }).install();
  const first = await api.getEventResults(9304);
  const second = await api.getEventResults(9304, 100);
  assert.equal(first.length, 24);
  assert.equal(second.length, 100);
  assert.deepEqual(captured.asked, [`${BASE}/results?event=9304`, `${BASE}/results?event=9304&offset=100`]);

  await Promise.all([api.getEventResults(9304), api.getEventResults(9304, 100), api.getEventResults(9304, 100)]);
  assert.equal(captured.asked.length, 2, 'each page is fetched once');

  await api.clearAllCaches();
  await api.getEventResults(9304);
  assert.equal(captured.asked.length, 3, 'Refresh forgets them');
});
