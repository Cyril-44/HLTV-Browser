/**
 * End-to-end replays of a REAL scorebot recording through the real code:
 * recorded polls → ScorebotMatchSession (default transport, engine stubbed)
 * → MatchDetailPage host logic → the real webview HTML in headless Chrome →
 * the DOM the user would see. Skips when the capture or the browser is absent.
 *
 *  - the page: one merged score everywhere, keyed scoreboard rows with the
 *    weapon of every player, every kill / assist / flag of the recording;
 *  - the host: `ready` handshake, refresh generations, failed load, reconnect,
 *    dispose.
 */
import * as assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as vscode from 'vscode';
import { chromium, type Browser, type Page } from 'playwright-core';
import { engine } from '../../src/hltv/engine';
import { openMatchDetail } from '../../src/detail/matchPage';
import { t } from '../../src/i18n';
import { LogItem, ScoreFrame } from '../../src/hltv/types';
import { summarizeScoreboard } from '../../src/hltv/liveState';
import { readyForMatch } from '../helpers/fake-scorebot';

const ROOT = process.cwd();
const FIX = (...p: string[]): string => path.resolve(ROOT, 'tests', 'fixtures', ...p);
const MATCH_PATH = '/matches/2400898/el-macaron-vs-desperategirls-cis-esports-league-cyberclash-women-season-1';
const CHROME = '/home/cyril/chrome/linux-153.0.8010.47/chrome-linux64/chrome';

interface Rec {
  t: number;
  session?: string;
  kind?: string;
  status?: number;
  body?: string;
}

type Posted = { type: string; generation?: number; [k: string]: unknown };

const available = existsSync(FIX('html', 'match-live2-2400898.html')) && existsSync(FIX('scorebot', 'scorebot-ab-2400898.jsonl'));
const SKIP = !available ? 'capture missing' : undefined;

/** One socket.io event of a recorded long-poll, in wire order. */
interface Packet {
  name: string;
  payload: unknown;
}

function recording(): { script: Rec[]; packets: Packet[] } {
  const records = readFileSync(FIX('scorebot', 'scorebot-ab-2400898.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Rec);
  const script = records.filter((r) => r.session === 'extension');
  const packets: Packet[] = [];
  for (const r of script) {
    if (r.kind !== 'poll') {
      continue;
    }
    for (const packet of (r.body ?? '').split('\x1e')) {
      if (!packet.startsWith('42')) {
        continue;
      }
      const [name, payload] = JSON.parse(packet.slice(2)) as [string, unknown];
      packets.push({ name, payload });
    }
  }
  return { script, packets };
}

interface WirePlayer {
  dbId: number;
  nick: string;
  name: string;
  primaryWeapon?: string;
  alive: boolean;
  hp: number;
  money: number;
  damagePrRound: number;
  kevlar: boolean;
  helmet: boolean;
  hasDefusekit: boolean;
}

interface Outcome {
  type: string;
}

type RawBoard = Record<string, unknown> & {
  TERRORIST: WirePlayer[];
  CT: WirePlayer[];
  ctTeamId: number;
  startingCt: number;
  startingT: number;
  currentRound: number;
  counterTerroristScore: number;
  terroristScore: number;
  ctMatchHistory: { firstHalf: Outcome[]; secondHalf: Outcome[] };
  terroristMatchHistory: { firstHalf: Outcome[]; secondHalf: Outcome[] };
};

interface Truth {
  kills: { eventId: number; headShot: boolean }[];
  assists: Map<number, string>;
  lastScore: ScoreFrame & { mapScores: Record<string, { map: string; mapOver: boolean; scores: Record<string, number> }> };
  lastBoard: RawBoard;
  team1Id: number;
  team2Id: number;
}

/** Independent truth, read from the recording and the capture only (no src code involved). */
function truth(packets: Packet[]): Truth {
  const kills: Truth['kills'] = [];
  const assists = new Map<number, string>();
  const logOf = (payload: unknown): { log: LogItem[] } => (typeof payload === 'string' ? JSON.parse(payload) : (payload as { log: LogItem[] }));
  for (const { name, payload } of packets) {
    if (name !== 'log') {
      continue;
    }
    for (const it of logOf(payload).log) {
      if ('Kill' in it) {
        const k = it.Kill as { eventId: number; headShot: boolean };
        kills.push({ eventId: k.eventId, headShot: Boolean(k.headShot) });
      }
      if ('Assist' in it) {
        const a = it.Assist as { killEventId: number; assisterNick: string };
        assists.set(a.killEventId, a.assisterNick);
      }
    }
  }
  const scores = packets.filter((p) => p.name === 'score').map((p) => p.payload as Truth['lastScore']);
  const boards = packets.filter((p) => p.name === 'scoreboard').map((p) => p.payload as RawBoard);
  const html = readFileSync(FIX('html', 'match-live2-2400898.html'), 'utf8');
  const attr = (name: string): number => {
    const m = new RegExp(`data-${name}="(\\d+)"`).exec(html);
    assert.ok(m, `the capture carries data-${name}`);
    return Number(m[1]);
  };
  return { kills, assists, lastScore: scores[scores.length - 1], lastBoard: boards[boards.length - 1], team1Id: attr('team1-id'), team2Id: attr('team2-id') };
}

/** Engine stubs: the page comes from the capture, the socket from the recording (replayable from the start). */
function stubEngine(pageHtml: string, script: Rec[]): { cursor: () => number; restart: () => void; calls: string[]; posts: string[] } {
  const stub = { pos: 0, calls: [] as string[], posts: [] as string[] };
  (engine as unknown as { getHtml: () => Promise<string> }).getHtml = async () => pageHtml;
  (engine as unknown as { contextFetch: (url: string, init?: { method?: string; body?: string }) => Promise<unknown> }).contextFetch = async (url, init) => {
    stub.calls.push(`${init?.method ?? 'GET'} ${url.includes('sid=') ? 'poll' : 'handshake'}`);
    while (stub.pos < script.length) {
      const rec = script[stub.pos++];
      const isHandshake = rec.kind === 'handshake';
      const isPost = rec.kind === 'post';
      if (isHandshake && !init && !url.includes('sid=')) {
        return { status: rec.status, body: rec.body };
      }
      if (isPost && init?.method === 'POST') {
        stub.posts.push(init.body ?? '');
        return { status: rec.status, body: 'ok' };
      }
      if (!isHandshake && !isPost && !init) {
        return { status: rec.status, body: rec.body };
      }
      // a record of another kind than the call asks for: the session's order differs from the file's
      stub.pos--;
      break;
    }
    return new Promise(() => undefined); // recording exhausted: the stream goes silent
  };
  return {
    cursor: () => stub.pos,
    restart: () => {
      stub.pos = 0;
    },
    calls: stub.calls,
    posts: stub.posts,
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(predicate: () => boolean, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !predicate()) {
    await sleep(15);
  }
  assert.ok(predicate(), 'the condition arrived in time');
}

type FakePanel = vscode.WebviewPanel & { webview: { __posted: Posted[]; __send: (msg: unknown) => void } };
const lastPanel = (): FakePanel => vscode.window.__panels[vscode.window.__panels.length - 1] as FakePanel;

/** Panels of an earlier test must not be reused by this one (one panel per match url). */
function disposeLeftovers(): void {
  for (const panel of vscode.window.__panels.splice(0)) {
    panel.dispose();
  }
}

/** Let every queued message be handled and the animation-frame flush run. */
const settle = (page: Page): Promise<unknown> => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

interface DomCard {
  ordinal: number;
  cls: string;
  name: string;
  score: string;
  badge: string;
  badgeHidden: boolean;
  sub: string;
}
interface DomRow {
  pid: number;
  weapon: string;
  hp: string;
  state: string;
  dead: boolean;
  money: string;
  adr: string;
  gear: string;
}
interface Dom {
  series: string;
  phase: string;
  phaseCls: string;
  cards: DomCard[];
  current: { hidden: boolean; map: string; score: string; round: string };
  teamHeads: string[];
  rows: DomRow[];
  hist: { team: string; won: string[]; lost: number; tips: string[] }[];
  status: string;
  statusCls: string;
  noticeHidden: boolean;
  logLines: number;
  killLines: number;
  hsTags: number;
  stamped: number;
  killTexts: { id: string | null; text: string; flags: string[] }[];
}

const killIds = (dom: Dom): number[] => dom.killTexts.flatMap((line) => line.id === null ? [] : [Number(line.id)]);

const readDom = (page: Page): Promise<Dom> =>
  page.evaluate(() => {
    const txt = (sel: string): string => (document.querySelector(sel)?.textContent ?? '').trim();
    const all = (sel: string): Element[] => Array.from(document.querySelectorAll(sel));
    const cards = all('#mapCards .map-card').map((el) => ({
      ordinal: Number(el.getAttribute('data-ordinal')),
      cls: el.className,
      name: el.querySelector('.nm')?.textContent ?? '',
      score: el.querySelector('.map-card-score')?.textContent ?? '',
      badge: el.querySelector('.badge')?.textContent ?? '',
      badgeHidden: el.querySelector('.badge')?.hasAttribute('hidden') ?? true,
      sub: el.querySelector('.map-card-sub')?.textContent ?? '',
    }));
    const rows = all('#playerTable tr.p-row').map((r) => ({
      pid: Number(r.getAttribute('data-pid')),
      weapon: r.querySelector('[data-col="weapon"]')?.textContent ?? '',
      hp: r.querySelector('[data-col="hp"]')?.textContent ?? '',
      state: r.querySelector('[data-col="state"]')?.textContent ?? '',
      dead: r.classList.contains('is-dead'),
      money: r.querySelector('[data-col="money"]')?.textContent ?? '',
      adr: r.querySelector('[data-col="adr"]')?.textContent ?? '',
      gear: r.querySelector('[data-col="gear"]')?.textContent ?? '',
    }));
    const hist = all('#roundHistory tr')
      .filter((tr) => tr.querySelector('.rh-team'))
      .map((tr) => ({
      team: tr.querySelector('.rh-team')?.textContent ?? '',
      won: Array.from(tr.querySelectorAll('td.rh-w')).map((td) => td.textContent ?? ''),
      lost: tr.querySelectorAll('td.rh-x').length,
      tips: Array.from(tr.querySelectorAll('td[title]')).slice(0, 2).map((td) => td.getAttribute('title') ?? ''),
    }));
    const box = document.getElementById('logbox');
    const lines = box ? Array.from(box.children) : [];
    return {
      series: txt('#seriesScore'),
      phase: txt('#phaseBadge'),
      phaseCls: document.querySelector('#phaseBadge')?.className ?? '',
      cards,
      current: {
        hidden: document.getElementById('currentMap')?.hasAttribute('hidden') ?? true,
        map: txt('#cmMap'),
        score: txt('#cmScore'),
        round: txt('#cmRound'),
      },
      teamHeads: all('#playerTable tr.team-head').map((tr) =>
        [tr.querySelector('.sb-team-name'), tr.querySelector('.side-badge'), tr.querySelector('.sb-alive'), tr.querySelector('.sb-score')]
          .map((el) => (el?.textContent ?? '').trim())
          .join(' '),
      ),
      rows,
      hist,
      status: txt('#liveStatus'),
      statusCls: document.querySelector('#liveStatus')?.className ?? '',
      noticeHidden: document.getElementById('connNotice')?.hasAttribute('hidden') ?? true,
      logLines: lines.length,
      killLines: lines.filter((el) => el.hasAttribute('data-id')).length,
      hsTags: lines.filter((el) => /\(HS/.test(el.textContent ?? '')).length,
      stamped: lines.filter((el) => /^\*?\[\d+:\d\d\] /.test(el.textContent ?? '')).length,
      killTexts: lines.map((el) => ({ id: el.getAttribute('data-id'), text: el.textContent ?? '', flags: Array.from(el.querySelectorAll('.log-f i')).map((i) => i.textContent ?? '') })),
    };
  });

test('REPLAY: the real recording of match 2400898 — one merged score, keyed scoreboard rows with weapons, every kill on its own line', { skip: SKIP ?? (existsSync(CHROME) ? false : 'Chrome for Testing missing'), timeout: 90000 }, async () => {
  const { script, packets } = recording();
  const fact = truth(packets);
  const headshots = fact.kills.filter((k) => k.headShot).length;
  const t1 = String(fact.team1Id);
  const t2 = String(fact.team2Id);
  const wire = fact.lastScore.mapScores;
  const lastPlayers = [...fact.lastBoard.CT, ...fact.lastBoard.TERRORIST];
  const liveMapScore = `${wire['2'].scores[t1]} : ${wire['2'].scores[t2]}`;

  const token = 'synthetic-replay-token';
  const pageHtml = readFileSync(FIX('html', 'match-live2-2400898.html'), 'utf8')
    .replace(/data-scorebot-token="[^"]*"/, `data-scorebot-token="${token}"`);
  const stub = stubEngine(pageHtml, script);
  disposeLeftovers();
  openMatchDetail(MATCH_PATH);
  const panel = lastPanel();
  const posted = panel.webview.__posted;
  await until(() => stub.cursor() >= script.length && posted.some((m) => m.type === 'status' && m.state === 'live'));
  let browser: Browser | null = null;
  try {
    assert.equal(stub.posts[2], readyForMatch(2400898, token), 'the live match subscription uses the token parsed from the page');
    // ---- host: the backlog is rendered once, every Kill event is one line ----
    const firstReset = posted.findIndex((m) => m.type === 'log' && m.reset);
    assert.ok(firstReset > 0, 'the backlog was posted');
    assert.equal(posted.filter((m) => m.type === 'log' && m.reset).length, 1, 'one replay per socket');
    const liveKills = posted.filter((m) => m.type === 'log').flatMap((m) => (m.lines as { type?: string; id?: number }[])).filter((l) => l.type === 'kill');
    assert.equal(liveKills.length, fact.kills.length, 'host: one kill line per Kill event of the whole stream, none swallowed');
    assert.equal(new Set(liveKills.map((l) => l.id)).size, fact.kills.length, 'host: kill lines are unique by eventId');

    // ---- host: ONE structured score message, carrying the merged state ----
    const scores = posted.filter((m) => m.type === 'score');
    assert.ok(scores.length >= 2, 'a score message per score frame of the recording');
    const last = scores[scores.length - 1];
    assert.deepEqual(
      {
        series: `${last.seriesScore1} : ${last.seriesScore2}`,
        maps: (last.maps as { score1: number | null; score2: number | null; status: string; name: string }[]).map((m) => [m.name, m.score1, m.score2, m.status]),
      },
      {
        series: `${fact.lastScore.wins[t1]} : ${fact.lastScore.wins[t2]}`,
        maps: [
          ['Ancient', wire['1'].scores[t1], wire['1'].scores[t2], 'finished'],
          ['Cache', wire['2'].scores[t1], wire['2'].scores[t2], 'live'],
          ['Mirage', null, null, 'pending'],
        ],
      },
      'the merged state is the last score frame over the real page',
    );
    assert.equal(last.currentMap, 2);
    assert.equal(last.phase, 'live');
    assert.ok(scores.every((m, i) => i === 0 || (m.generation as number) >= (scores[i - 1].generation as number)), 'generation never goes back');

    // ---- host: the `ready` handshake resends everything that arrived before the page was up ----
    const before = posted.length;
    panel.webview.__send({ type: 'ready' });
    const snapshot = posted.slice(before);
    assert.deepEqual(snapshot.map((m) => m.type), ['status', 'score', 'scoreboard', 'log'], 'status, score, last scoreboard, buffered log');
    assert.equal(snapshot[0].state, 'live');
    assert.deepEqual((snapshot[1].view as { series: string }).series, '1 : 0');
    const replayed = snapshot[3].lines as { type?: string }[];
    assert.equal(snapshot[3].reset, true);
    assert.equal(replayed.filter((l) => l.type === 'kill').length, fact.kills.length, 'the replay carries every kill of the stream, not the tail of the last batch');
    assert.equal(replayed.filter((l) => l.type === 'assist-merged').length, 0, 'one pass pairs every assist on its kill line');

    // ---- the real page in Chrome ---------------------------------------------
    const dir = mkdtempSync(path.join(os.tmpdir(), 'hltv-replay-'));
    const file = path.join(dir, 'page.html');
    writeFileSync(file, panel.webview.html);
    browser = await chromium.launch({ headless: true, executablePath: CHROME, args: ['--no-sandbox'] });
    const page = await browser.newPage({ viewport: { width: 1100, height: 1400 } });
      const pageErrors: string[] = [];
      page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 200)));
      const foreign: string[] = [];
      await page.route('**/*', (route) => {
        const url = route.request().url();
        if (url.startsWith('file:')) {
          return route.continue();
        }
        foreign.push(url);
        return route.abort();
      });
      const fromPage: unknown[] = [];
      await page.exposeFunction('__webviewPosted', (m: unknown): void => {
        fromPage.push(m);
      });
      await page.addInitScript(() => {
        (window as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({ postMessage: (m: unknown) => (window as unknown as { __webviewPosted: (m: unknown) => void }).__webviewPosted(m) });
      });
      await page.goto('file://' + file);
      await settle(page);
      assert.deepEqual(fromPage, [{ type: 'ready' }], 'a booting page announces itself once');

      await page.evaluate((m) => window.postMessage(m, '*'), posted[firstReset]);
      await settle(page);
      const history = await readDom(page);
      assert.deepEqual(
        killIds(history),
        fact.kills.slice(0, history.killLines).map((kill) => kill.eventId),
        'the recorded history starts with the newest kill at the top',
      );

      const live = posted.slice(0, before);
      for (const msg of live) {
        await page.evaluate((m) => window.postMessage(m, '*'), msg);
      }
      await settle(page);
      let dom = await readDom(page);

      assert.deepEqual(pageErrors, [], 'no uncaught error in the page script');
      assert.deepEqual(foreign, [], 'the page made no network request');
      assert.equal(dom.series, `${fact.lastScore.wins[t1]} : ${fact.lastScore.wins[t2]}`, 'header series score = the frame wins: 1 : 0');
      assert.equal(dom.series, '1 : 0');
      assert.equal(dom.phase, t('match.phase.live'));
      assert.match(dom.phaseCls, /badge-live$/);

      // one score everywhere: cards, current-map block and team headers show the same numbers
      assert.equal(dom.cards.length, 3, 'exactly three map cards');
      assert.deepEqual(
        dom.cards.map((c) => [c.ordinal, c.name, c.score, c.cls, c.badgeHidden ? '' : c.badge]),
        [
          [1, 'Ancient', `${wire['1'].scores[t1]} - ${wire['1'].scores[t2]}`, 'map-card is-finished', t('match.badge.final')],
          [2, 'Cache', `${wire['2'].scores[t1]} - ${wire['2'].scores[t2]}`, 'map-card is-live', t('match.phase.live')],
          [3, 'Mirage', '—', 'map-card is-pending', t('match.badge.next')],
        ],
      );
      assert.equal(dom.cards[0].score, '16 - 13');
      assert.equal(dom.cards[1].score, '5 - 3', 'the recording ends with round 9 of Cache under way at 5 - 3');
      assert.equal(dom.cards[0].sub, `5:7 · 7:5 · ${t('match.overtime', { score: '4:1' })}✓ El macaron`, 'halves, overtime and the winner on the finished map');
      assert.equal(dom.current.hidden, false);
      assert.equal(dom.current.score, liveMapScore, 'the current-map block shows the live map score');
      assert.equal(dom.current.map, `${t('match.mapOf', { n: 2 })} · Cache`);
      assert.equal(dom.current.round, `${t('match.roundOf', { n: fact.lastBoard.currentRound })} · ${t('match.round.live')}`);
      assert.equal(dom.teamHeads.length, 2, 'both team blocks of the scoreboard');
      const team1IsCt = fact.lastBoard.ctTeamId === fact.team1Id;
      const names = team1IsCt ? ['El macaron', 'DesperateGirls'] : ['DesperateGirls', 'El macaron'];
      const sides = team1IsCt ? ['CT', 'T'] : ['T', 'CT'];
      const alive = team1IsCt ? [fact.lastBoard.CT, fact.lastBoard.TERRORIST] : [fact.lastBoard.TERRORIST, fact.lastBoard.CT];
      const [s1, s2] = liveMapScore.split(' : ');
      assert.deepEqual(
        dom.teamHeads,
        [0, 1].map((i) => `${names[i]} ${sides[i]} ${t('match.aliveOf', { alive: alive[i].filter((p) => p.alive).length, n: 5 })} ${i === 0 ? s1 : s2}`),
        'team headers: name, side, players alive, and the SAME round score as the cards',
      );

      // the scoreboard: ten rows keyed by player, each with the weapon of the LAST frame
      assert.equal(dom.rows.length, 10, 'ten player rows');
      for (const p of lastPlayers) {
        const row = dom.rows.find((r) => r.pid === p.dbId);
        assert.ok(row, `a row for ${p.nick} (${p.dbId})`);
        assert.equal(row.weapon, p.primaryWeapon ?? '', `weapon of ${p.nick} is the wire name as it is`);
        assert.equal(row.state, p.alive ? t('match.alive') : t('match.dead'));
        assert.equal(row.dead, !p.alive);
        assert.equal(row.hp, p.alive ? String(p.hp) : '—');
        assert.equal(row.money, String(p.money));
        assert.equal(row.adr, p.damagePrRound.toFixed(1));
        const gear = [p.kevlar ? t('match.gearKev') : '', p.helmet ? t('match.gearHelm') : '', p.hasDefusekit ? t('match.gearKit') : ''].filter(Boolean).join(' ');
        assert.equal(row.gear, gear);
      }
      // the wire order of the last frame: the rows follow it (it changes twice in the recording)
      assert.deepEqual(
        dom.rows.map((r) => r.pid),
        lastPlayers.map((p) => p.dbId),
        'rows follow the player order of the newest frame',
      );
      assert.ok(dom.rows.some((r) => r.weapon === ''), 'dead players carry no weapon on the wire: nothing is invented');

      // the connection: live, no warning
      assert.equal(dom.status, t('match.conn.live'));
      assert.match(dom.statusCls, /is-live$/);
      assert.equal(dom.noticeHidden, true);

      // the round history: one row per TEAM, mapped through startingCtId
      assert.equal(dom.hist.length, 2, 'one strip row per team');
      const starterCtRow = fact.lastBoard.startingCt === fact.team1Id ? 0 : 1;
      assert.equal(dom.hist[starterCtRow].team, fact.lastBoard.startingCt === fact.team1Id ? 'El macaron' : 'DesperateGirls');
      const winsOf = (teamId: number): number => {
        const b = fact.lastBoard;
        const halves = teamId === b.startingCt ? [b.ctMatchHistory.firstHalf, b.terroristMatchHistory.secondHalf] : [b.terroristMatchHistory.firstHalf, b.ctMatchHistory.secondHalf];
        return halves.flat().filter((r) => r.type !== 'lost').length;
      };
      assert.equal(dom.hist[0].won.length + dom.hist[0].lost, 8, 'eight rounds on the strip');
      assert.equal(dom.hist[starterCtRow].won.length, winsOf(fact.lastBoard.startingCt), 'the started-CT team shows the rounds it won');
      assert.equal(dom.hist[1 - starterCtRow].won.length, winsOf(fact.lastBoard.startingT), 'the started-T team shows the rounds it won');
      assert.equal(
        dom.hist[0].won.length + dom.hist[1].won.length,
        fact.lastBoard.counterTerroristScore + fact.lastBoard.terroristScore,
        'letters on the strip = rounds on the scoreboard',
      );
      assert.ok(dom.hist[0].tips[0].startsWith(t('match.roundOf', { n: 1 })), 'every cell says which round and team it is');

      // the kill log
      const liveLogLines = live.filter((m) => m.type === 'log').flatMap((m) => (m.lines as { type?: string }[]) ?? []);
      assert.equal(dom.killLines, fact.kills.length, 'page: every Kill event has its own line');
      const newestFirst = fact.kills.map((kill) => kill.eventId).sort((a, b) => b - a);
      assert.deepEqual(killIds(dom), newestFirst, 'live kills go above the history');
      assert.equal(dom.hsTags, headshots, 'page: every headshot kill carries the HS tag');
      assert.equal(dom.logLines, liveLogLines.filter((l) => l.type !== 'assist-merged').length, 'page: one DOM line per rendered line');
      assert.ok(dom.stamped > 0, 'live lines carry the clock stamp');
      for (const [killEventId, nick] of fact.assists) {
        const line = dom.killTexts.find((k) => k.id === String(killEventId));
        if (!line) {
          continue; // an assist whose kill is older than the box cap
        }
        assert.ok(line.text.includes(' + ' + nick), `assist ${nick} sits on kill ${killEventId}: "${line.text}"`);
      }
      const flagged = dom.killTexts.find((k) => k.flags.length >= 2);
      assert.ok(flagged, 'the recording has a kill with several flags');
      assert.ok(flagged.text.includes(`(${flagged.flags.join('/')})`), 'the flag tags sit on the kill line in their fixed order');
      assert.ok(!/\[ /.test(dom.killTexts.map((k) => k.text).join('\n')), 'the weapon bracket is exactly "[weapon]"');

      mkdirSync('/tmp/hltv-audit/replay', { recursive: true });
      await page.screenshot({ path: '/tmp/hltv-audit/replay/match-replay.png', fullPage: true });

      // ---- performance: the same rows survive 100 more frames, rendered once per flush ----
      const again = live.filter((m) => m.type === 'scoreboard').slice(-100);
      await page.evaluate(() => {
        (window as unknown as { __rows: Element[] }).__rows = Array.from(document.querySelectorAll('#playerTable tr.p-row'));
      });
      const flushes = await page.evaluate(async (msgs: Posted[]) => {
        // every animation-frame flush shows up as one batch of DOM changes
        const table = document.getElementById('playerTable')!;
        let batches = 0;
        const obs = new MutationObserver((records) => {
          if (records.length) {
            batches++;
          }
        });
        obs.observe(table, { characterData: true, childList: true, subtree: true, attributes: true });
        for (const m of msgs) {
          window.postMessage(m, '*');
        }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        obs.disconnect();
        return batches;
      }, again as unknown as Posted[]);
      const kept = await page.evaluate(() => {
        const prev = (window as unknown as { __rows: Element[] }).__rows;
        const now = Array.from(document.querySelectorAll('#playerTable tr.p-row'));
        return { same: prev.length === 10 && now.length === 10 && prev.every((el, i) => el === now[i]), order: now.map((r) => Number(r.getAttribute('data-pid'))) };
      });
      assert.equal(kept.same, true, 'the ten row elements are the very same objects after 100 more frames');
      assert.deepEqual(
        kept.order,
        lastPlayers.map((p) => p.dbId),
      );
      assert.ok(flushes <= 3, `100 frames in one burst are coalesced into a couple of renders, not 100 (DOM batches: ${flushes})`);
      dom = await readDom(page);
      for (const p of lastPlayers) {
        const row = dom.rows.find((r) => r.pid === p.dbId)!;
        assert.equal(row.money, String(p.money), `money of ${p.nick} is the last frame's value`);
        assert.equal(row.adr, p.damagePrRound.toFixed(1), `ADR of ${p.nick} is the last frame's value`);
        assert.equal(row.weapon, p.primaryWeapon ?? '');
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(foreign, []);

      // ---- the `ready` snapshot on a page that already shows everything: same DOM ----
      for (const msg of snapshot) {
        await page.evaluate((m) => window.postMessage(m, '*'), msg);
      }
      await settle(page);
      const after = await readDom(page);
      assert.deepEqual(after.cards, dom.cards, 'cards unchanged by the snapshot');
      assert.deepEqual(after.rows, dom.rows, 'scoreboard unchanged by the snapshot');
      assert.deepEqual(after.teamHeads, dom.teamHeads, 'team headers unchanged by the snapshot');
      assert.equal(after.killLines, dom.killLines, 'the replayed log has every kill again');
      assert.deepEqual(killIds(after), newestFirst, 'a ready snapshot preserves newest-first order');
      assert.equal(after.hsTags, headshots);
      assert.equal(after.logLines, dom.logLines, 'and exactly as many lines as the live pass');
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(foreign, []);
  } finally {
    await browser?.close();
    panel.dispose();
  }
});

test('REPLAY: host lifecycle — a refresh closes the old socket first, generations never mix, a failed load shows the retry block', { skip: SKIP, timeout: 30000 }, async () => {
  const { script } = recording();
  const pageHtml = readFileSync(FIX('html', 'match-live2-2400898.html'), 'utf8');
  const stub = stubEngine(pageHtml, script);
  disposeLeftovers();
  openMatchDetail(MATCH_PATH);
  const panel = lastPanel();
  const posted = panel.webview.__posted;
  const boardOf = (gen: number): boolean => posted.some((m) => m.type === 'scoreboard' && m.generation === gen);
  await until(() => stub.cursor() >= script.length && boardOf(1));
  assert.ok(!posted.some((m) => m.type === 'refreshing'), 'a first load shows the skeleton, not a refreshing state');
  assert.match(panel.webview.html, /"gen":1,/);

  // ---- two refresh requests back to back: only the newest generation may land ----
  stub.restart();
  const before = posted.length;
  panel.webview.__send({ type: 'refreshPage' });
  panel.webview.__send({ type: 'refreshPage' });
  await until(() => posted.filter((m) => m.type === 'refreshing').length === 2 && boardOf(3));
  await until(() => stub.cursor() >= script.length);
  await sleep(80);
  const after = posted.slice(before);
  assert.equal(after.filter((m) => m.type === 'refreshing').length, 2, 'each refresh tells the old page it is refreshing');
  assert.ok(!after.some((m) => m.type === 'scoreboard' && m.generation !== 3), 'no scoreboard of a superseded generation after a refresh');
  assert.ok(!after.some((m) => m.generation === 2), 'the generation that lost the race posted nothing');
  assert.match(panel.webview.html, /"gen":3,/, 'the page on screen is the newest generation');
  assert.equal(posted.filter((m) => m.type === 'log' && m.reset).length, 2, 'one backlog replay per socket: two sockets so far, two replays');
  assert.ok(after.findIndex((m) => m.type === 'refreshing') < after.findIndex((m) => m.generation === 3), 'the old page learns of the refresh before the new one speaks');

  // ---- a refresh that fails: the old page was kept until the error block replaced it ----
  (engine as unknown as { getHtml: () => Promise<string> }).getHtml = async () => {
    throw new Error('boom: network down');
  };
  const failing = posted.length;
  panel.webview.__send({ type: 'refreshPage' });
  // (the shell's stylesheet names .error-state on every page: wait for the block itself)
  await until(() => /class="error-state" role="alert"/.test(panel.webview.html));
  assert.equal(posted.length, failing + 1, 'a failed load posts exactly one message: the refreshing state');
  assert.equal(posted[posted.length - 1].type, 'refreshing');
  assert.match(panel.webview.html, /class="error-state" role="alert"/);
  assert.match(panel.webview.html, /data-action="retry"/, 'the error block offers a retry');
  assert.match(panel.webview.html, /boom: network down/);
  assert.ok(!/match-page/.test(panel.webview.html), 'the error block replaced the page');

  // ---- retry from the error block (generation 5: 1 first, 2 + 3 the double refresh, 4 the failure): skeleton, then the page ----
  stub.restart();
  (engine as unknown as { getHtml: () => Promise<string> }).getHtml = async () => pageHtml;
  panel.webview.__send({ type: 'refreshPage' });
  await until(() => boardOf(5) && stub.cursor() >= script.length);
  assert.match(panel.webview.html, /"gen":5,/);
  assert.equal(posted[posted.length - 1].generation, 5);
  panel.dispose();
});

test('REPLAY: host lifecycle — reconnectLive opens exactly one fresh socket; a disposed panel does nothing any more', { skip: SKIP, timeout: 30000 }, async () => {
  const { script } = recording();
  const pageHtml = readFileSync(FIX('html', 'match-live2-2400898.html'), 'utf8');
  const stub = stubEngine(pageHtml, script);
  disposeLeftovers();
  openMatchDetail(MATCH_PATH);
  const panel = lastPanel();
  const posted = panel.webview.__posted;
  await until(() => stub.cursor() >= script.length && posted.some((m) => m.type === 'scoreboard'));
  const gen = posted.find((m) => m.type === 'score')!.generation;

  // three clicks on Retry while the first reconnect is still under way
  stub.restart();
  const handshakes = (): number => stub.calls.filter((c) => c.endsWith('handshake')).length;
  const handshakesBefore = handshakes();
  panel.webview.__send({ type: 'reconnectLive' });
  panel.webview.__send({ type: 'reconnectLive' });
  panel.webview.__send({ type: 'reconnectLive' });
  await until(() => stub.cursor() >= script.length && posted.filter((m) => m.type === 'log' && m.reset).length === 2);
  await sleep(50);
  assert.equal(handshakes(), handshakesBefore + 1, 'exactly one new socket for three requests');
  assert.equal(posted.filter((m) => m.type === 'log' && m.reset).length, 2, 'the fresh socket replays the backlog once');
  assert.ok(posted.filter((m) => m.generation !== undefined).every((m) => m.generation === gen), 'a reconnect keeps the page generation: the page was never reloaded');

  // ---- dispose: nothing is posted and nothing is started any more ----
  const count = posted.length;
  const calls = stub.calls.length;
  panel.dispose();
  stub.restart();
  panel.webview.__send({ type: 'reconnectLive' });
  panel.webview.__send({ type: 'refreshPage' });
  panel.webview.__send({ type: 'ready' });
  await sleep(150);
  assert.equal(posted.length, count, 'a disposed panel posts nothing');
  assert.equal(stub.calls.length, calls, 'and opens no socket');
});

test('REPLAY: on the real wire the score event of a round end precedes the scoreboard that shows it', { skip: SKIP }, () => {
  // The premise the page relies on: a score frame is never older than the
  // scoreboard frame next to it, so the cards never lag a round behind the
  // team headers. Read straight from the recording through summarizeScoreboard.
  const { packets } = recording();
  const bare = (m: string): string => m.toLowerCase().replace(/^de_/, '');
  let frame: ScoreFrame | null = null;
  let ahead = 0;
  let behind = 0;
  let boards = 0;
  for (const { name, payload } of packets) {
    if (name === 'score') {
      frame = payload as ScoreFrame;
    } else if (name === 'scoreboard') {
      const board = summarizeScoreboard(payload);
      if (!frame || !board || board.teams.ct.id === null) {
        continue;
      }
      boards++;
      const fm = Object.values(frame.mapScores).find((m) => bare(m.map) === bare(board.mapName));
      const known = fm ? Object.values(fm.scores).reduce((a, b) => a + b, 0) : -1;
      const total = board.teams.ct.score + board.teams.t.score;
      if (total > known) {
        ahead++;
      } else if (total < known) {
        behind++;
      }
    }
  }
  assert.ok(boards >= 100);
  assert.equal(ahead, 0, 'the scoreboard is never ahead of the score frame on this wire');
  assert.ok(behind <= 1, `only the frame buffered before the score event may still be behind (${behind})`);
});
