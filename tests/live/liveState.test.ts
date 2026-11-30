/**
 * Static match page × live scorebot: mergeMatchMaps and summarizeScoreboard on
 * the real pages and the real frames of the 2026-11-29 captures, plus SYNTHETIC
 * phase cases for the situations the captures do not contain.
 *
 * The fixtures are gitignored local files: the REPLAY tests skip when absent.
 *
 * Where the frames come from (measured, not assumed):
 *  - scorebot-ab-2400898.jsonl, session "extension": the only real `score`
 *    frames of match 2400898 — map 1 de_ancient 16:13 after overtime, map 2
 *    de_cache live — and 156 `scoreboard` frames of map 2 (rounds 8-9, one
 *    bomb plant);
 *  - match-live2-2400898.passive.jsonl: the official page's socket, subscribed
 *    to OTHER matches for scores — three `score` frames (listIds 2400816,
 *    2400878, 2400905) — plus 43 `scoreboard` frames of 2400898 (round 7).
 */
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { mapDisplayName, mapScoreText, mergeMatchMaps, parseBestOf, summarizeScoreboard } from '../../src/hltv/liveState';
import { PlayerLive } from '../../src/hltv/liveState';
import { MatchDetail, ScoreFrame } from '../../src/hltv/types';
import { parseMatchPage } from '../../src/hltv/parse/matchPage';

const NOW = 1795967000000; // fixed "now" for every merge

const fixture = (...parts: string[]): string => resolve(process.cwd(), 'tests', 'fixtures', ...parts);

const missing = (ctx: { skip(message?: string): void }, file: string): boolean => {
  if (existsSync(file)) {
    return false;
  }
  ctx.skip(`fixture absent: ${file} (gitignored capture; re-run the capture script to recreate it)`);
  return true;
};

function page(ctx: { skip(message?: string): void }, name: string): MatchDetail | null {
  const file = fixture('html', `${name}.html`);
  if (missing(ctx, file)) {
    return null;
  }
  return parseMatchPage(readFileSync(file, 'utf8'), `https://www.hltv.org/matches/${name.split('-').pop()}/synthetic`);
}

type WireEvent = [string, unknown];

/** Inbound socket.io events of a passive recording (one WebSocket frame per record). */
function passiveEvents(ctx: { skip(message?: string): void }, file: string): WireEvent[] | null {
  if (missing(ctx, file)) {
    return null;
  }
  const events: WireEvent[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
    const record = JSON.parse(line) as { dir?: string; data?: string };
    if (record.dir === 'ws-in' && String(record.data ?? '').startsWith('42')) {
      events.push(JSON.parse(record.data!.slice(2)) as WireEvent);
    }
  }
  return events;
}

/** Inbound socket.io events of the extension session of the A/B recording (poll replies). */
function extensionEvents(ctx: { skip(message?: string): void }, file: string): WireEvent[] | null {
  if (missing(ctx, file)) {
    return null;
  }
  const events: WireEvent[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
    const record = JSON.parse(line) as { session?: string; kind?: string; body?: string };
    if (record.session !== 'extension' || record.kind !== 'poll') {
      continue;
    }
    for (const packet of record.body!.split('\x1e')) {
      if (packet.startsWith('42')) {
        events.push(JSON.parse(packet.slice(2)) as WireEvent);
      }
    }
  }
  return events;
}

const of = (events: WireEvent[], name: string): unknown[] => events.filter((e) => e[0] === name).map((e) => e[1]);

const A_B_RECORDING = fixture('scorebot', 'scorebot-ab-2400898.jsonl');
const PASSIVE_2400898 = fixture('scorebot', 'match-live2-2400898.passive.jsonl');
/** The official page's WebSocket stream while match 2400819 was on its third map: 72 scoreboard frames, no score frame of its own. */
const PASSIVE_2400819 = fixture('scorebot', 'match-live3-2400819.passive.jsonl');

/** A wire player exactly as summarizeScoreboard() must hand him back (field renaming aside, nothing added, nothing dropped). */
const asWirePlayer = (p: Record<string, unknown>): PlayerLive => ({
  dbId: p.dbId as number,
  steamId: p.steamId as string,
  name: p.name as string,
  nick: p.nick as string,
  hp: p.hp as number,
  alive: p.alive as boolean,
  money: p.money as number,
  kills: p.score as number,
  deaths: p.deaths as number,
  assists: p.assists as number,
  adr: p.damagePrRound as number,
  headshots: p.headshots as number,
  primaryWeapon: typeof p.primaryWeapon === 'string' ? p.primaryWeapon : null,
  kevlar: p.kevlar as boolean,
  helmet: p.helmet as boolean,
  defuseKit: p.hasDefusekit as boolean,
  equipmentValue: p.equipmentValue as number,
  kast: (p.advancedStats as Record<string, unknown>).kast as number,
  entryKills: (p.advancedStats as Record<string, unknown>).entryKills as number,
  entryDeaths: (p.advancedStats as Record<string, unknown>).entryDeaths as number,
  multiKillRounds: (p.advancedStats as Record<string, unknown>).multiKillRounds as number,
  oneOnXWins: (p.advancedStats as Record<string, unknown>).oneOnXWins as number,
  flashAssists: (p.advancedStats as Record<string, unknown>).flashAssists as number,
  trades: (p.advancedStats as Record<string, unknown>).trades as number,
});

// ---- SYNTHETIC builders: ids, teams and every number below are invented ----

const SYNTHETIC_DETAIL: MatchDetail = {
  id: 1,
  url: 'https://www.hltv.org/matches/1/synthetic-a-vs-synthetic-b',
  team1: { id: 9001, name: 'Synthetic A' },
  team2: { id: 9002, name: 'Synthetic B' },
  startTime: 1000,
  event: { id: 55, name: 'SYNTHETIC Cup' },
  stage: '',
  format: 'Best of 3',
  live: true,
  seriesScore: '',
  vetoes: [],
  maps: [],
  statMaps: [],
  stats: {},
  lineups: [],
  pastMatches: [],
  scorebot: { url: 'https://scorebot-lb.hltv.org', id: 1, team1Id: 9001, team2Id: 9002, liveMap: null, playerPictures: {} },
  scorebotToken: null,
};

/** A page card: "13"/"7" scores, a stats link only once a map is complete. */
const card = (name: string, score1: string, score2: string, statsUrl = '', halves = ''): MatchDetail['maps'][number] => ({ name, score1, score2, halves, statsUrl });

/** One map of a `score` frame; team A (9001) is `a`, team B (9002) is `b`. */
const liveMap = (map: string, over: boolean, a: number, b: number, first?: ScoreFrame['mapScores'][string]['firstHalf'], second?: ScoreFrame['mapScores'][string]['secondHalf']) => ({
  map,
  mapOver: over,
  scores: { 9001: a, 9002: b },
  firstHalf: first ?? null,
  secondHalf: second ?? null,
});

/** A `score` frame: `mapScores` typed as the wire type, so a map may carry an overtime block too. */
const frame = (wins: Record<string, number>, mapScores: ScoreFrame['mapScores']): ScoreFrame => ({ listId: 1, wins, mapScores, forcedLive: false });

const brief = (state: { phase: string; seriesScore1: number; seriesScore2: number; currentMap: number | null }): string =>
  `${state.phase} ${state.seriesScore1}-${state.seriesScore2} current=${state.currentMap}`;

test('REPLAY: match 2400898 — the real score frame × the real page', (ctx) => {
  const detail = page(ctx, 'match-live2-2400898');
  const events = extensionEvents(ctx, A_B_RECORDING);
  if (!detail || !events) {
    return;
  }
  assert.equal(detail.live, true);
  assert.equal(detail.team1.name, 'El macaron');
  assert.deepEqual([detail.scorebot!.team1Id, detail.scorebot!.team2Id], [14164, 13386]);

  const frame2400898 = of(events, 'score').find((f) => (f as ScoreFrame).listId === 2400898) as ScoreFrame;
  assert.ok(frame2400898, 'the extension session carries a score frame of match 2400898');
  const board = summarizeScoreboard(of(events, 'scoreboard')[0]);
  const state = mergeMatchMaps(detail, frame2400898, { scoreboard: board }, NOW);

  // the frame's own numbers, by team id
  const m1 = frame2400898.mapScores['1'];
  const m2 = frame2400898.mapScores['2'];
  assert.deepEqual([m1.map, m1.mapOver, m1.scores], ['de_ancient', true, { 14164: 16, 13386: 13 }]);
  assert.deepEqual([m2.map, m2.mapOver, m2.scores], ['de_cache', false, { 14164: 5, 13386: 2 }]);
  assert.equal(Object.keys(frame2400898.mapScores).length, 2, 'only the maps that have started are listed');

  assert.equal(state.phase, 'live');
  assert.deepEqual([state.seriesScore1, state.seriesScore2], [1, 0]);
  assert.equal(state.currentMap, 2);
  assert.equal(state.live, true);
  assert.equal(state.updatedAt, NOW);
  assert.equal(state.maps.length, 3, 'the page supplies the ordered list of three');
  assert.deepEqual(state.maps[0], {
    ordinal: 1,
    name: 'Ancient',
    score1: 16,
    score2: 13,
    status: 'finished',
    halves: '5:7;7:5', // team 14164 was T in the first half (5:7) and CT in the second (7:5)
    overtime: '4:1',
    winner: 1,
    source: 'live',
  });
  assert.deepEqual(state.maps[1], {
    ordinal: 2,
    name: 'Cache',
    score1: 5,
    score2: 2,
    status: 'live',
    halves: '5:2;-:-', // first half still under way: 7 of 12 rounds
    winner: null,
    source: 'live',
  });
  assert.deepEqual(state.maps[2], { ordinal: 3, name: 'Mirage', score1: null, score2: null, status: 'pending', winner: null, source: 'static' });
  assert.deepEqual([mapScoreText(state.maps[0]), mapScoreText(state.maps[1]), mapScoreText(state.maps[2])], ['16 - 13', '5 - 2', '—']);

  // the page card agrees with the frame on the finished map
  assert.deepEqual([detail.maps[0].score1, detail.maps[0].score2, detail.maps[0].halves], ['16', '13', '(5:7;7:5)(4:1)']);

  // the second real frame, 42 s later: one more round for team A
  const later = of(events, 'score').filter((f) => (f as ScoreFrame).listId === 2400898)[1] as ScoreFrame;
  const laterState = mergeMatchMaps(detail, later, {}, NOW);
  assert.deepEqual([laterState.maps[1].score1, laterState.maps[1].score2, laterState.maps[1].halves], [5, 3, '5:3;-:-']);
  assert.equal(laterState.maps[0].score1, 16);
});

test('REPLAY: the passive capture — real score frames of matches 2400816 / 2400878 / 2400905 × their real pages', (ctx) => {
  const events = passiveEvents(ctx, PASSIVE_2400898);
  if (!events) {
    return;
  }
  const frames = of(events, 'score') as ScoreFrame[];
  assert.deepEqual(
    frames.map((f) => f.listId).sort(),
    [2400816, 2400878, 2400905],
    'the official page subscribed to these ids for scores, not 2400898',
  );
  const pages: Record<number, string> = { 2400816: 'match-live-2400816', 2400878: 'match-live-2400878', 2400905: 'match-live-2400905' };
  for (const frame of frames) {
    const detail = page(ctx, pages[frame.listId]);
    if (!detail) {
      return;
    }
    assert.equal(detail.live, true);
    const [t1, t2] = [detail.scorebot!.team1Id!, detail.scorebot!.team2Id!];
    const state = mergeMatchMaps(detail, frame, {}, NOW);
    assert.equal(state.maps.length, detail.maps.length, `${frame.listId}: the page list is kept`);
    assert.deepEqual(
      state.maps.map((m) => m.name),
      detail.maps.map((m) => m.name),
      `${frame.listId}: frame and page agree on the maps in order`,
    );
    assert.equal(state.phase, 'live');
    assert.equal(state.live, true);
    for (const [ordinal, fm] of Object.entries(frame.mapScores)) {
      const m = state.maps[Number(ordinal) - 1];
      assert.deepEqual([m.score1, m.score2, m.source], [fm.scores[String(t1)], fm.scores[String(t2)], 'live']);
      assert.equal(m.status, fm.mapOver ? 'finished' : 'live');
      if (fm.mapOver) {
        assert.equal(m.winner, fm.scores[String(t1)] > fm.scores[String(t2)] ? 1 : 2);
        // the page card of a finished map says the same
        const pageCard = detail.maps[Number(ordinal) - 1];
        assert.deepEqual([Number(pageCard.score1), Number(pageCard.score2)], [fm.scores[String(t1)], fm.scores[String(t2)]]);
        assert.equal(pageCard.statsUrl.trim() !== '', true, 'a finished card links its stats');
        // halves by side → by team: the page prints them team1:team2 too
        const first = fm.firstHalf!;
        const teamPoints = (teamId: number): number => (first.ctTeamDbId === teamId ? first.ctScore : first.tScore);
        assert.equal(m.halves!.split(';')[0], `${teamPoints(t1)}:${teamPoints(t2)}`);
        assert.equal(pageCard.halves.replace(/[()\s]/g, '').split(';')[0], `${teamPoints(t1)}:${teamPoints(t2)}`);
      }
    }
    const wins = frame.wins as Record<string, number>;
    assert.deepEqual([state.seriesScore1, state.seriesScore2], [wins[String(t1)] ?? 0, wins[String(t2)] ?? 0]);
  }
  // what the three frames really say
  const byId = Object.fromEntries(frames.map((f) => [f.listId, f])) as Record<number, ScoreFrame>;
  assert.deepEqual(
    Object.values(byId[2400816].mapScores).map((m) => [m.map, m.mapOver, m.scores]),
    [
      ['de_mirage', true, { 11110: 13, 13991: 4 }],
      ['de_cache', false, { 11110: 11, 13991: 10 }],
    ],
  );
  assert.deepEqual(
    Object.values(byId[2400905].mapScores).map((m) => [m.map, m.mapOver, m.scores]),
    [['de_mirage', false, { 11312: 8, 13971: 11 }]],
  );
  assert.deepEqual(byId[2400905].wins, {}, 'no map won yet');
});

test('REPLAY: summarizeScoreboard on real scoreboard frames', (ctx) => {
  const passive = passiveEvents(ctx, PASSIVE_2400898);
  const extension = extensionEvents(ctx, A_B_RECORDING);
  if (!passive || !extension) {
    return;
  }
  const wire = of(passive, 'scoreboard')[0] as Record<string, unknown>;
  const snapshot = summarizeScoreboard(wire)!;
  assert.ok(snapshot);
  assert.deepEqual(
    [snapshot.mapName, snapshot.round, snapshot.roundState, snapshot.bombPlanted, snapshot.roundTimeRemainingMS, snapshot.clockIsBombTimer],
    ['de_cache', 7, 'started', false, 91866, false],
  );
  assert.deepEqual([snapshot.live, snapshot.frozen, snapshot.startingCtId, snapshot.startingTId, snapshot.regulationHalfLength, snapshot.overtimeHalfLength], [true, false, 14164, 13386, 12, 3]);
  // scores by side: CT = El macaron 4, T = DesperateGirls 2
  assert.deepEqual([snapshot.teams.ct.id, snapshot.teams.ct.name, snapshot.teams.ct.score], [14164, 'El macaron', 4]);
  assert.deepEqual([snapshot.teams.t.id, snapshot.teams.t.name, snapshot.teams.t.score], [13386, 'DesperateGirls', 2]);
  assert.deepEqual([snapshot.teams.ct.players.length, snapshot.teams.t.players.length], [5, 5]);

  // every player exactly as the frame has him — TERRORIST → t, CT → ct
  assert.deepEqual(snapshot.teams.t.players, (wire.TERRORIST as Record<string, unknown>[]).map(asWirePlayer));
  assert.deepEqual(snapshot.teams.ct.players, (wire.CT as Record<string, unknown>[]).map(asWirePlayer));
  const noPrimary = (wire.TERRORIST as Record<string, unknown>[]).concat(wire.CT as Record<string, unknown>[]).filter((p) => typeof p.primaryWeapon !== 'string');
  assert.ok(noPrimary.length >= 1, 'the frame has a player without a primary weapon');
  assert.equal([...snapshot.teams.t.players, ...snapshot.teams.ct.players].filter((p) => p.primaryWeapon === null).length, noPrimary.length, 'absent key → null, never a fabricated weapon');
  assert.deepEqual(snapshot.history.ct.firstHalf, (wire.ctMatchHistory as { firstHalf: unknown[] }).firstHalf);
  assert.deepEqual(snapshot.history.t.firstHalf, (wire.terroristMatchHistory as { firstHalf: unknown[] }).firstHalf);
  assert.equal(snapshot.history.ct.firstHalf.length, 6);
  assert.equal('overtime' in snapshot.history.ct, false, 'nothing invented for a half the wire did not send');

  // the extension session: a plant switches the clock to the bomb timer
  const boards = of(extension, 'scoreboard') as Record<string, unknown>[];
  const planted = boards.find((b) => b.bombPlanted === true)!;
  const plantedSnapshot = summarizeScoreboard(planted)!;
  assert.equal(plantedSnapshot.clockIsBombTimer, true);
  assert.ok(plantedSnapshot.roundTimeRemainingMS > 0 && plantedSnapshot.roundTimeRemainingMS <= 40000, `${plantedSnapshot.roundTimeRemainingMS}ms`);
  const ended = boards.find((b) => b.currentRoundState === 'ended')!;
  assert.deepEqual([summarizeScoreboard(ended)!.roundState, summarizeScoreboard(ended)!.roundTimeRemainingMS, summarizeScoreboard(ended)!.clockIsBombTimer], ['ended', 0, false]);
  const frozen = boards.find((b) => b.currentRoundState === 'freezePeriod')!;
  assert.deepEqual([summarizeScoreboard(frozen)!.roundState, summarizeScoreboard(frozen)!.roundTimeRemainingMS], ['freezePeriod', 0]);
  // the player order changes between frames: rows must be keyed by dbId
  const order = (b: Record<string, unknown>) => (b.TERRORIST as { dbId: number }[]).map((p) => p.dbId).join(',');
  assert.ok(boards.some((b) => order(b) !== order(boards[0])), 'TERRORIST order differs across frames of the capture');

  // not scoreboard frames
  assert.equal(summarizeScoreboard(null), null);
  assert.equal(summarizeScoreboard(undefined), null);
  assert.equal(summarizeScoreboard({ listId: 2400898, mapScores: {} }), null);
  assert.equal(summarizeScoreboard([1, 2, 3]), null);
  assert.equal(summarizeScoreboard({ TERRORIST: [] }), null, 'CT missing');
  assert.equal(summarizeScoreboard({ TERRORIST: [], CT: 'x' }), null);
});

test('REPLAY: match 2400819 on its third map — the official page\'s 72 scoreboard frames: every player as the wire has him, the round clock, the page state from the board alone', (ctx) => {
  const events = passiveEvents(ctx, PASSIVE_2400819);
  const detail = events ? page(ctx, 'match-live3-2400819') : null;
  if (!events || !detail) {
    return;
  }
  const boards = of(events, 'scoreboard') as Record<string, unknown>[];
  assert.ok(boards.length >= 60, `${boards.length} scoreboard frames`);
  // the only score frames on this socket belong to another match the page keeps a score strip for
  assert.deepEqual(new Set((of(events, 'score') as ScoreFrame[]).map((f) => f.listId)), new Set([2400703]), 'never this match: its state comes from the board');

  const snapshots = boards.map((b) => summarizeScoreboard(b)!);
  assert.ok(snapshots.every(Boolean), 'every frame is a scoreboard');
  const [t1, t2] = [detail.scorebot!.team1Id!, detail.scorebot!.team2Id!];
  const dbIds = (s: (typeof snapshots)[number]): string => [...s.teams.ct.players, ...s.teams.t.players].map((p) => p.dbId).sort().join(',');
  assert.equal(dbIds(snapshots[0]), [...boards[0].CT as { dbId: number }[], ...boards[0].TERRORIST as { dbId: number }[]].map((p) => p.dbId).sort().join(','));
  boards.forEach((wire, i) => {
    const s = snapshots[i];
    assert.deepEqual(s.teams.ct.players, (wire.CT as Record<string, unknown>[]).map(asWirePlayer), `frame ${i}: CT side`);
    assert.deepEqual(s.teams.t.players, (wire.TERRORIST as Record<string, unknown>[]).map(asWirePlayer), `frame ${i}: T side`);
    assert.equal(s.mapName, detail.scorebot!.liveMap, 'the map the page declares live');
    assert.deepEqual([s.teams.ct.id, s.teams.t.id].sort(), [t1, t2].sort(), 'the two teams of the page');
    assert.equal(dbIds(s), dbIds(snapshots[0]), 'the same ten players in every frame, whatever their wire order');
    assert.deepEqual([s.teams.ct.score, s.teams.t.score], [wire.counterTerroristScore, wire.terroristScore]);
    assert.equal(s.bombPlanted, false, 'no plant during the capture');
    assert.equal(s.clockIsBombTimer, false);
    // the clock: the round (≤ 1:55) while the round runs, nothing while it is frozen or over
    if (s.roundState === 'started') {
      assert.ok(s.roundTimeRemainingMS > 0 && s.roundTimeRemainingMS <= 115000, `frame ${i}: ${s.roundTimeRemainingMS}ms on the clock`);
    } else {
      assert.equal(s.roundTimeRemainingMS, 0, `frame ${i}: ${s.roundState}`);
    }
  });
  // what the 75 s really held: round 15 running, won by the CT side, then its freeze period
  const states = [...new Set(snapshots.map((s) => s.roundState))];
  assert.deepEqual(states, ['started', 'ended', 'freezePeriod']);
  assert.deepEqual([...new Set(snapshots.map((s) => s.round))], [15]);
  const scoreAt = (i: number): string => `${snapshots[i].teams.ct.score}:${snapshots[i].teams.t.score}`;
  assert.deepEqual([...new Set(snapshots.map((_, i) => scoreAt(i)))], ['10:4', '11:4'], 'CT 10 : 4 T, then the round that made it 11 : 4');

  // the last frame: Lunacy (CT) armed, Spirit Academy (T) dead and stripped of their weapons
  const last = snapshots[snapshots.length - 1];
  const wireLast = boards[boards.length - 1];
  assert.deepEqual([last.teams.ct.name, last.teams.t.name, last.startingCtId, last.startingTId], ['Lunacy', 'Spirit Academy', t1, t2], 'Spirit Academy started on the CT side');
  for (const side of ['ct', 't'] as const) {
    last.teams[side].players.forEach((p, j) => {
      const wire = (wireLast[side === 'ct' ? 'CT' : 'TERRORIST'] as Record<string, unknown>[])[j];
      if (p.alive) {
        assert.ok(p.primaryWeapon && p.hp > 0 && p.kevlar, `${p.nick}: an alive player has his weapon, health and armour`);
      } else {
        assert.deepEqual([p.primaryWeapon, p.hp, p.equipmentValue, p.kevlar, p.helmet], [null, 0, 0, false, false], `${p.nick}: the wire omits a dead player's weapon`);
      }
      assert.equal('primaryWeapon' in wire, p.primaryWeapon !== null);
    });
  }
  assert.ok(last.teams.ct.players.some((p) => p.defuseKit), 'a CT carries a defuse kit');
  assert.ok(new Set(last.teams.ct.players.map((p) => p.primaryWeapon)).size >= 3, 'several weapons on the winning side');

  // the page state from the board alone: two finished maps from the page cards, the live one from the board, by team,
  // its halves from the board's second-half records. No score frame of this match arrived, so the flag "a frame
  // contributed" stays false while the phase is live.
  const state = mergeMatchMaps(detail, null, { scoreboard: last }, NOW);
  assert.deepEqual([state.phase, state.live, state.currentMap], ['live', false, 3]);
  assert.deepEqual(
    state.maps.map((m) => [m.name, m.score1, m.score2, m.status, m.winner]),
    [
      ['Dust2', 13, 10, 'finished', 1],
      ['Mirage', 5, 13, 'finished', 2],
      ['Ancient', 4, 11, 'live', null],
    ],
  );
  assert.deepEqual([state.seriesScore1, state.seriesScore2], [1, 1]);
  assert.deepEqual([state.maps[2].halves, state.maps[2].source], ['4:8;0:3', 'live']);

  // the same through a score event that has not caught up (the page card's 4 : 8 is what a late frame would say)
  const trailing: ScoreFrame = {
    listId: 2400819,
    wins: { 7900: 1, 14124: 1 },
    forcedLive: false,
    mapScores: {
      1: { map: 'de_dust2', mapOver: true, scores: { 7900: 13, 14124: 10 }, firstHalf: null, secondHalf: null },
      2: { map: 'de_mirage', mapOver: true, scores: { 7900: 5, 14124: 13 }, firstHalf: null, secondHalf: null },
      3: { map: 'de_ancient', mapOver: false, scores: { 7900: 4, 14124: 8 }, firstHalf: null, secondHalf: null },
    },
  };
  const late = mergeMatchMaps(detail, trailing, { scoreboard: last }, NOW).maps[2];
  assert.deepEqual([late.score1, late.score2, late.halves, late.source], [4, 11, '4:8;0:3', 'live'], 'the board counts further than the frame: its count is shown');
  // a board that is not ahead changes nothing — nor does one still counting the warmup of a map with no round yet
  const firstBoard = summarizeScoreboard(of(events, 'scoreboard')[0] as Record<string, unknown>)!;
  const withScore = (b: typeof firstBoard, ct: number, t: number): typeof firstBoard => ({ ...b, teams: { ...b.teams, ct: { ...b.teams.ct, score: ct }, t: { ...b.teams.t, score: t } } });
  const behind = mergeMatchMaps(detail, trailing, { scoreboard: withScore(firstBoard, 7, 3) }, NOW).maps[2];
  assert.deepEqual([behind.score1, behind.score2, behind.source], [4, 8, 'live'], 'fewer rounds than the frame counts: the frame stands');
  const warmup = mergeMatchMaps(detail, { ...trailing, mapScores: { ...trailing.mapScores, 3: { ...trailing.mapScores[3]!, scores: { 7900: 0, 14124: 0 } } } }, { scoreboard: withScore(firstBoard, 3, 2) }, NOW).maps[2];
  assert.deepEqual([warmup.score1, warmup.score2, warmup.source], [0, 0, 'live'], 'no round won yet: the warmup score of the board is not a map score');
});

test('SYNTHETIC: phases without a frame — upcoming, warmup, unknown, static finished', () => {
  const pending = { ...SYNTHETIC_DETAIL, maps: [card('Ancient', '-', '-'), card('Cache', '-', '-'), card('Mirage', '-', '-')] };
  // upcoming: no scoreboard, nothing started, start time in the future
  const upcoming = mergeMatchMaps({ ...pending, live: false, scorebot: null, startTime: NOW + 3600_000 }, null, {}, NOW);
  assert.equal(brief(upcoming), 'upcoming 0-0 current=1');
  assert.deepEqual(upcoming.maps.map((m) => m.status), ['pending', 'pending', 'pending']);
  // same page once the start time passed with nothing played: nothing claims it is live
  assert.equal(brief(mergeMatchMaps({ ...pending, live: false, scorebot: null, startTime: NOW }, null, {}, NOW)), 'unknown 0-0 current=1');
  // HLTV runs a scoreboard but no map has a point yet: a warmup, not "pending"
  assert.equal(brief(mergeMatchMaps(pending, null, {}, NOW)), 'warmup 0-0 current=1');
  assert.deepEqual(mergeMatchMaps(pending, null, {}, NOW).maps.map((m) => m.status), ['pending', 'pending', 'pending'], 'without evidence a 0-0 map is pending');

  // static finished: the page prints the final header ("1 : 2") and every map is over
  const finished: MatchDetail = {
    ...SYNTHETIC_DETAIL,
    live: false,
    scorebot: null,
    seriesScore: '1 : 2',
    maps: [card('Ancient', '13', '7', '/stats/a', '(7:5;6:2)'), card('Cache', '9', '13', '/stats/b', '(4:8;5:5)'), card('Mirage', '11', '13', '/stats/c', '(6:6;5:8)')],
  };
  const state = mergeMatchMaps(finished, null, {}, NOW);
  assert.equal(brief(state), 'finished 1-2 current=null');
  assert.equal(state.live, false);
  assert.deepEqual(state.maps[0], { ordinal: 1, name: 'Ancient', score1: 13, score2: 7, status: 'finished', halves: '7:5;6:2', winner: 1, source: 'static' });
  assert.deepEqual([state.maps[1].winner, state.maps[2].winner], [2, 2]);
});

test('SYNTHETIC: with a frame — majority finished, 1-1 not finished, quiet stream never finished', () => {
  const detail = { ...SYNTHETIC_DETAIL, maps: [card('Ancient', '-', '-'), card('Cache', '-', '-'), card('Mirage', '-', '-')] };
  // 2-0 of a BO3 with the third map never played: a majority, finished
  const twoZero = mergeMatchMaps(detail, frame({ 9001: 2, 9002: 0 }, { 1: liveMap('de_ancient', true, 13, 7), 2: liveMap('de_cache', true, 13, 9) }), {}, NOW);
  assert.equal(brief(twoZero), 'finished 2-0 current=null');
  assert.deepEqual(twoZero.maps.map((m) => [m.status, m.source]), [['finished', 'live'], ['finished', 'live'], ['pending', 'static']]);

  // 1-1 with two maps over is NOT finished: the series goes on
  const oneOne = mergeMatchMaps(detail, frame({ 9001: 1, 9002: 1 }, { 1: liveMap('de_ancient', true, 16, 13), 2: liveMap('de_cache', true, 9, 13) }), {}, NOW);
  assert.equal(brief(oneOne), 'intermission 1-1 current=3');
  assert.deepEqual(oneOne.maps.map((m) => m.winner), [1, 2, null]);
  // … the live scoreboard still sitting on the map that just ended
  const onEnded = { ...summarizeScoreboard({ TERRORIST: [], CT: [] })!, mapName: 'de_cache', roundState: 'ended' };
  assert.equal(mergeMatchMaps(detail, frame({ 9001: 1, 9002: 1 }, { 1: liveMap('de_ancient', true, 16, 13), 2: liveMap('de_cache', true, 9, 13) }), { scoreboard: onEnded }, NOW).phase, 'map-finished');

  // a quiet stream proves nothing: one map over long ago, the rest never started
  const quiet = mergeMatchMaps(detail, frame({ 9001: 1, 9002: 0 }, { 1: liveMap('de_ancient', true, 13, 7) }), {}, NOW + 365 * 24 * 3600 * 1000);
  assert.equal(brief(quiet), 'intermission 1-0 current=2');
  assert.deepEqual(quiet.maps.map((m) => m.status), ['finished', 'pending', 'pending']);

  // every map of a known best-of over ends it even without a majority count
  const allOver = mergeMatchMaps({ ...detail, format: 'Best of 2' }, frame({}, { 1: liveMap('de_ancient', true, 13, 7), 2: liveMap('de_cache', true, 9, 13) }), {}, NOW);
  assert.equal(brief(allOver), 'finished 1-1 current=null');
  // unknown format: neither a majority nor a completable best-of → nothing decides it
  assert.equal(mergeMatchMaps({ ...detail, format: 'Showmatch' }, frame({ 9001: 2, 9002: 0 }, { 1: liveMap('de_ancient', true, 13, 7), 2: liveMap('de_cache', true, 13, 9) }), {}, NOW).phase, 'intermission');

  // the page says over (final header) — accepted without a frame, overruled by a
  // frame that still has a map in progress
  const pageOver = { ...SYNTHETIC_DETAIL, live: false, seriesScore: '2 : 1', maps: [card('Ancient', '13', '7', '/s'), card('Cache', '7', '13', '/s'), card('Mirage', '-', '-')] };
  assert.equal(mergeMatchMaps(pageOver, null, {}, NOW).phase, 'finished', '1-1 on the cards, the header has the last word');
  const inProgress = frame({ 9001: 1, 9002: 1 }, { 1: liveMap('de_ancient', true, 13, 7), 2: liveMap('de_cache', true, 7, 13), 3: liveMap('de_mirage', false, 3, 3) });
  assert.equal(mergeMatchMaps(pageOver, inProgress, {}, NOW).phase, 'live');
  const noLongerPlaying = frame({ 9001: 1, 9002: 1 }, { 1: liveMap('de_ancient', true, 13, 7), 2: liveMap('de_cache', true, 7, 13) });
  assert.equal(mergeMatchMaps(pageOver, noLongerPlaying, {}, NOW).phase, 'finished', 'a stale frame without a map in progress does not contradict the header');
  // a header without a score claims nothing
  const unfinishedPage = { ...pageOver, seriesScore: '', maps: [card('Ancient', '13', '7', '/s'), card('Cache', '-', '-')] };
  assert.equal(mergeMatchMaps(unfinishedPage, null, {}, NOW).phase, 'intermission', 'one map over, one to come');
});

test('SYNTHETIC: started or not — a 0-0 map is pending without evidence, live with it; warmup vs live', () => {
  const detail = { ...SYNTHETIC_DETAIL, maps: [card('Ancient', '-', '-'), card('Cache', '-', '-'), card('Mirage', '-', '-')] };
  const first = (over: boolean) => frame({ 9001: over ? 1 : 0, 9002: 0 }, { 1: liveMap('de_ancient', over, 0, 0) });
  // in the frame = started, even at 0-0
  let state = mergeMatchMaps(detail, first(false), {}, NOW);
  assert.deepEqual(state.maps.map((m) => m.status), ['live', 'pending', 'pending']);
  assert.deepEqual([state.maps[0].score1, state.maps[0].score2, state.maps[0].name, state.maps[0].source], [0, 0, 'Ancient', 'live']);
  assert.equal(brief(state), 'warmup 0-0 current=1', 'no round won yet and no scoreboard: a warmup');
  // the live scoreboard past round 0 on that map: it is being played
  const board = { ...summarizeScoreboard({ TERRORIST: [], CT: [] })!, mapName: 'de_ancient', round: 1, roundState: 'started' };
  assert.equal(mergeMatchMaps(detail, first(false), { scoreboard: board }, NOW).phase, 'live');
  assert.equal(mergeMatchMaps(detail, first(false), { scoreboard: { ...board, round: 0 } }, NOW).phase, 'warmup');
  // a round won: live without any hint
  assert.equal(mergeMatchMaps(detail, frame({}, { 1: liveMap('de_ancient', false, 1, 0) }), {}, NOW).phase, 'live');
  // the scoreboard on a map the frame does not list yet (score frames lag a round): started
  state = mergeMatchMaps(detail, frame({ 9001: 1, 9002: 0 }, { 1: liveMap('de_ancient', true, 13, 7) }), { scoreboard: { ...board, mapName: 'de_cache' } }, NOW);
  assert.deepEqual(state.maps.map((m) => m.status), ['finished', 'live', 'pending']);
  assert.equal(state.currentMap, 2);
  // without a frame, HLTV's own scoreboard at page load is the evidence
  const withLiveMap = { ...detail, scorebot: { ...SYNTHETIC_DETAIL.scorebot!, liveMap: 'de_cache' } };
  assert.deepEqual(mergeMatchMaps(withLiveMap, null, {}, NOW).maps.map((m) => m.status), ['pending', 'live', 'pending']);
  // … but never against a frame: a map the frame does not list has not started
  assert.deepEqual(mergeMatchMaps(withLiveMap, first(false), {}, NOW).maps.map((m) => m.status), ['live', 'pending', 'pending']);
});

test('SYNTHETIC: map list — frame maps append, names cross-check, unknown team ids stay null', () => {
  // the page was fetched before the veto: TBA cards take the frame's names
  const tba = { ...SYNTHETIC_DETAIL, maps: [card('TBA', '-', '-'), card('TBA', '-', '-')] };
  let state = mergeMatchMaps(tba, frame({ 9001: 1, 9002: 0 }, { 1: liveMap('de_ancient', true, 13, 7), 2: liveMap('de_cache', false, 4, 4), 3: liveMap('de_mirage', false, 0, 0) }), {}, NOW);
  assert.deepEqual(
    state.maps.map((m) => [m.ordinal, m.name, m.source]),
    [
      [1, 'Ancient', 'live'],
      [2, 'Cache', 'live'],
      [3, 'Mirage', 'live'],
    ],
    'a map only the frame knows is appended (the wire lists started maps only)',
  );
  // a card naming another map than the frame: the frame is the newer truth
  const crossed = { ...SYNTHETIC_DETAIL, maps: [card('Ancient', '-', '-'), card('Nuke', '-', '-'), card('Mirage', '-', '-')] };
  state = mergeMatchMaps(crossed, frame({ 9001: 1, 9002: 0 }, { 1: liveMap('de_ancient', true, 13, 7), 2: liveMap('de_cache', false, 4, 4) }), {}, NOW);
  assert.deepEqual(state.maps.map((m) => m.name), ['Ancient', 'Cache', 'Mirage']);
  assert.equal(state.maps[2].status, 'pending');
  // nothing static at all: the frame alone
  state = mergeMatchMaps({ ...SYNTHETIC_DETAIL, maps: [] }, frame({ 9001: 1, 9002: 0 }, { 1: liveMap('de_ancient', true, 13, 7), 2: liveMap('de_cache', false, 4, 4) }), {}, NOW);
  assert.equal(state.maps.length, 2);
  // unknown team ids: scores stay null (never 0), winners are counted from nothing
  const anonymous = { ...SYNTHETIC_DETAIL, scorebot: null, team1: { id: null, name: '?' }, team2: { id: null, name: '?' } };
  state = mergeMatchMaps(anonymous, frame({ 9001: 1, 9002: 0 }, { 1: liveMap('de_ancient', true, 13, 7) }), {}, NOW);
  assert.deepEqual([state.maps[0].score1, state.maps[0].score2, state.maps[0].winner, state.seriesScore1], [null, null, null, 0]);
  assert.equal(state.maps[0].status, 'finished', 'over is over, whoever won');
});

test('SYNTHETIC: halves by side → by team, overtime, unstarted half, static fallback', () => {
  const detail = { ...SYNTHETIC_DETAIL, maps: [card('Ancient', '-', '-', '', '(7:5;6:2)')] };
  // team A started CT: 7:2 first half, then T: 6:3 second half
  const f = frame({ 9001: 1, 9002: 0 }, {
    1: liveMap('de_ancient', true, 13, 5, { ctTeamDbId: 9001, ctScore: 7, tTeamDbId: 9002, tScore: 2 }, { ctTeamDbId: 9002, ctScore: 3, tTeamDbId: 9001, tScore: 6 }),
  });
  let state = mergeMatchMaps(detail, f, {}, NOW);
  assert.equal(state.maps[0].halves, '7:2;6:3');
  assert.equal('overtime' in state.maps[0], false);
  // team B started CT: the same numbers the other way round
  const swapped = frame({}, {
    1: liveMap('de_ancient', true, 5, 13, { ctTeamDbId: 9002, ctScore: 7, tTeamDbId: 9001, tScore: 2 }, { ctTeamDbId: 9001, ctScore: 3, tTeamDbId: 9002, tScore: 6 }),
  });
  assert.equal(mergeMatchMaps(detail, swapped, {}, NOW).maps[0].halves, '2:7;3:6');
  // second half not started: 0:0 prints -:- while the first half is incomplete, 0:0 once it is complete
  const during = (roundsPlayed: number) => {
    const a = Math.ceil(roundsPlayed / 2);
    const b = roundsPlayed - a;
    return frame({}, { 1: liveMap('de_ancient', false, a, b, { ctTeamDbId: 9001, ctScore: a, tTeamDbId: 9002, tScore: b }, { ctTeamDbId: 9002, ctScore: 0, tTeamDbId: 9001, tScore: 0 }) });
  };
  assert.equal(mergeMatchMaps(detail, during(7), {}, NOW).maps[0].halves, '4:3;-:-');
  assert.equal(mergeMatchMaps(detail, during(12), {}, NOW).maps[0].halves, '6:6;0:0');
  // overtime: a separate string once points were scored in it
  const overtime = frame({}, {
    1: { ...liveMap('de_ancient', true, 16, 13, { ctTeamDbId: 9001, ctScore: 7, tTeamDbId: 9002, tScore: 5 }, { ctTeamDbId: 9002, ctScore: 5, tTeamDbId: 9001, tScore: 7 }), overtime: { ctTeamDbId: 9001, ctScore: 4, tTeamDbId: 9002, tScore: 1 } } as unknown as ScoreFrame['mapScores'][string],
  });
  const withOvertime = mergeMatchMaps(detail, overtime, {}, NOW).maps[0];
  assert.deepEqual([withOvertime.halves, withOvertime.overtime, withOvertime.winner], ['7:5;7:5', '4:1', 1]);
  // a frame without halves falls back to the page card
  assert.equal(mergeMatchMaps(detail, frame({}, { 1: liveMap('de_ancient', true, 13, 5) }), {}, NOW).maps[0].halves, '7:5;6:2');
});

test('SYNTHETIC: the page alone — what counts as a finished map', () => {
  const over = (score1: string, score2: string, statsUrl = ''): boolean => {
    const state = mergeMatchMaps({ ...SYNTHETIC_DETAIL, maps: [card('Ancient', score1, score2, statsUrl)] }, null, {}, NOW);
    return state.maps[0].status === 'finished';
  };
  assert.equal(over('13', '7'), true);
  assert.equal(over('13', '11'), true);
  assert.equal(over('16', '13'), true, 'overtime final');
  assert.equal(over('19', '16'), true, 'double overtime final');
  assert.equal(over('12', '12'), false, 'going to overtime');
  assert.equal(over('15', '12'), false, 'mid-overtime');
  assert.equal(over('17', '15'), false, 'mid-overtime');
  assert.equal(over('4', '8'), false, 'in progress — the card already carries won/lost classes');
  assert.equal(over('-', '-'), false);
  // a default win has no decisive score: only the stats link tells it is complete
  assert.equal(over('1', '0'), false);
  assert.equal(over('1', '0', '/stats/matches/mapstatsid/1/a-vs-b'), true);
  assert.equal(over('4', '8', '/stats/matches/mapstatsid/1/a-vs-b'), true, 'the stats link alone proves it');
  // MR15 shapes (older matches reachable from the results list) — reasoned, not captured:
  // 16 to win in regulation, 4 points past 15:15 in overtime
  assert.deepEqual(
    [['16', '14'], ['16', '13'], ['15', '14'], ['19', '15'], ['19', '16'], ['18', '16'], ['17', '16'], ['18', '15'], ['22', '19'], ['21', '19']].map(([a, b]) => over(a, b)),
    [true, true, false, true, true, false, false, false, true, false],
  );
});

test('SYNTHETIC: parseBestOf, mapScoreText, mapDisplayName', () => {
  assert.deepEqual(
    ['Best of 3 (Online)', 'Best of 5 (LAN)', 'Best of 1 (LAN)', 'bo3', 'BO5', 'Best of 1'].map(parseBestOf),
    [3, 5, 1, 3, 5, 1],
  );
  assert.deepEqual(['', 'Showmatch', 'Best of'].map(parseBestOf), [null, null, null]);
  assert.equal(mapScoreText({ score1: 13, score2: 7 }), '13 - 7');
  assert.equal(mapScoreText({ score1: 4, score2: null }), '4 - —');
  assert.equal(mapScoreText({ score1: null, score2: null }), '—');
  assert.equal(mapScoreText({ score1: null, score2: null }, '?'), '?');
  assert.equal(mapScoreText({ score1: null, score2: 2 }, 'x'), 'x - 2');
  assert.deepEqual(['de_ancient', 'de_cache', 'dust2', 'de_', ''].map(mapDisplayName), ['Ancient', 'Cache', 'Dust2', '', '']);
});
