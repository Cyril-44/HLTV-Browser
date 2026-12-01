/**
 * Kill-log formatting: the real scorebot stream of two matches played through
 * the formatter, plus SYNTHETIC unit cases for the batch orders the recordings
 * happen not to contain.
 *
 *  - match 2400898, the extension session (A/B capture: 21 poll replies = one
 *    newest-first backlog of 689 items + 20 live batches, one map);
 *  - match 2400819, the official page's WebSocket stream (a 2811-item backlog
 *    covering three maps with their warmups and restarts, then one-item batches).
 *
 * The recordings are gitignored local files: these tests skip when they are absent.
 * Every count below is recomputed from the file, never hard-coded.
 */
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { KillLogFormatter, LogLine, formatLogItem, formatLogItems, normalizeReplay } from '../../src/hltv/liveLog';
import { LogItem } from '../../src/hltv/types';
import { t as tr } from '../../src/i18n';

interface Recorded {
  session: string;
  kind: 'handshake' | 'post' | 'poll';
  status: number;
  body: string;
}

interface Stream {
  /** log batches in arrival order; the first one is the newest-first backlog */
  batches: LogItem[][];
  /** every item, the backlog flipped so that the whole list is oldest-first */
  items: LogItem[];
}

const typeOf = (item: LogItem): string => String(Object.keys(item)[0] ?? '');
const valueOf = (item: LogItem): Record<string, unknown> => Object.values(item)[0] as Record<string, unknown>;

/** The `log` batches of socket.io packets: `42["log","{…}"]` either bare (a WebSocket frame) or behind a length prefix (a polling reply). */
function logBatchesOf(payload: string): LogItem[][] {
  const batches: LogItem[][] = [];
  for (const packet of payload.split('\x1e')) {
    if (!packet.startsWith('42') || /^\d+$/.test(packet)) {
      continue; // length prefixes, pings, the upgrade probe
    }
    const [name, body] = JSON.parse(packet.slice(2)) as [string, unknown];
    if (name !== 'log') {
      continue;
    }
    const parsed = typeof body === 'string' ? JSON.parse(body) : body;
    const items = (parsed as { log?: unknown } | null)?.log;
    if (Array.isArray(items)) {
      batches.push(items as LogItem[]);
    }
  }
  return batches;
}

/** Two real matches, two transports: the extension's own polling session of match 2400898 (464 kills), and the official page's WebSocket stream of match 2400819 (1878 kills over three maps, warmups and restarts included). */
interface Recording {
  file: string;
  load: () => Stream | null;
}
const ofBatches = (batches: LogItem[][]): Stream => {
  const [backlog, ...live] = batches;
  return { batches, items: [...[...backlog].reverse(), ...live.flat()] };
};
const RECORDINGS: Recording[] = [
  {
    file: resolve(process.cwd(), 'tests', 'fixtures', 'scorebot', 'scorebot-ab-2400898.jsonl'),
    load: (): Stream | null => {
      if (!existsSync(RECORDINGS[0].file)) {
        return null;
      }
      const records = (readFileSync(RECORDINGS[0].file, 'utf8').split('\n').filter(Boolean) as string[]).map((line) => JSON.parse(line) as Recorded);
      const batches: LogItem[][] = [];
      for (const record of records) {
        if (record.session === 'extension' && record.kind === 'poll') {
          batches.push(...logBatchesOf(record.body));
        }
      }
      return ofBatches(batches);
    },
  },
  {
    file: resolve(process.cwd(), 'tests', 'fixtures', 'scorebot', 'match-live3-2400819.passive.jsonl'),
    load: (): Stream | null => {
      const file = RECORDINGS[1].file;
      if (!existsSync(file)) {
        return null;
      }
      type Frame = { dir: string; url: string; body?: string | null; data?: string };
      const frames = (readFileSync(file, 'utf8').split('\n').filter(Boolean) as string[]).map((line) => JSON.parse(line) as Frame);
      const batches: LogItem[][] = [];
      for (const frame of frames) {
        if (frame.dir === 'ws-in' && frame.data) {
          batches.push(...logBatchesOf(frame.data)); // the stream after the upgrade: one packet per frame
        } else if (frame.dir === 'in' && frame.url.includes('socket.io') && frame.body) {
          batches.push(...logBatchesOf(frame.body)); // what arrived over polling before the upgrade
        }
      }
      return ofBatches(batches);
    },
  },
];

/** Skips the test when its recording is absent; from the call on, the stream is one. */
function skipWithoutRecording(ctx: { skip(message?: string): void }, stream: Stream | null, file: string): asserts stream is Stream {
  if (stream) {
    return;
  }
  ctx.skip(`scorebot recording absent: ${file} (gitignored capture; re-run the capture script to recreate it)`);
}

/** What the page does with the formatter: replay once, then every live batch, the round counter carried over. */
function render(batches: LogItem[][], format: (items: LogItem[], startRound: number) => LogLine[]): LogLine[] {
  const lines: LogLine[] = [];
  let roundSeq = 0;
  batches.forEach((items, index) => {
    const out = format(index === 0 ? normalizeReplay(items) : items, index === 0 ? 0 : roundSeq);
    roundSeq = out.length ? out[out.length - 1].round ?? roundSeq : roundSeq;
    lines.push(...out);
  });
  return lines;
}

test('REPLAY: match 2400898, the extension session — every kill, every assist on its own kill, every flag, every separator', (ctx) => {
  replayRecordedLog(ctx, RECORDINGS[0]);
});

test('REPLAY: match 2400819, the official page — every kill, every assist on its own kill, every flag, every separator', (ctx) => {
  replayRecordedLog(ctx, RECORDINGS[1]);
});

function replayRecordedLog(ctx: { skip(message?: string): void }, recording: Recording): void {
  const stream = recording.load();
  skipWithoutRecording(ctx, stream, recording.file);
  const { batches, items } = stream;
  assert.ok(batches.length > 1 && items.length > 500, `${items.length} items in ${batches.length} batches`);
  const of = (type: string): LogItem[] => items.filter((item) => typeOf(item) === type);
  const kills = of('Kill');
  const assists = of('Assist');
  assert.ok(kills.length > 400 && assists.length > 50);

  const lines = render(batches, (items, startRound) => formatLogItems(items, startRound));
  const killLines = lines.filter((l) => l.type === 'kill');
  const merged = lines.filter((l) => l.type === 'assist-merged');

  // — kills: one line per Kill event, identified by eventId, none swallowed as a "duplicate" —
  assert.equal(killLines.length, kills.length, 'one kill line per Kill event (the old text-dedupe rule lost 9 of them)');
  assert.equal(new Set(killLines.map((l) => l.id)).size, kills.length, 'no two kill lines share an eventId');
  assert.deepEqual(
    new Set(killLines.map((l) => l.id)),
    new Set(kills.map((k) => valueOf(k).eventId as number)),
  );

  // — assists: each one sits on the line of the kill whose eventId equals its killEventId —
  const finalLine = new Map<number, LogLine>();
  for (const line of lines) {
    if (line.id !== undefined) {
      finalLine.set(line.id, line); // revisions come after the kill line they replace
    }
  }
  const killById = new Map(kills.map((k) => [valueOf(k).eventId as number, valueOf(k)]));
  const assisterOf = new Map<number, string>();
  for (const item of assists) {
    const assist = valueOf(item);
    const id = assist.killEventId as number;
    const kill = killById.get(id);
    assert.ok(kill, `assist references a recorded kill (${id})`);
    const line = finalLine.get(id);
    assert.ok(line, `a line exists for kill ${id}`);
    assert.ok(line.text.includes(` + ${assist.assisterNick}`), `"${line.text}" carries + ${assist.assisterNick}`);
    assert.deepEqual([line.killer, line.victim, line.weapon], [kill!.killerNick, kill!.victimNick, kill!.weapon], 'the assist landed on ITS kill');
    assert.deepEqual(line.assists, [assist.assisterNick]);
    assisterOf.set(id, assist.assisterNick as string);
  }
  assert.equal(assisterOf.size, assists.length);
  // and no assist ever sits on a kill it does not belong to
  for (const line of killLines) {
    assert.deepEqual(line.assists ?? [], assisterOf.has(line.id!) ? [assisterOf.get(line.id!)] : []);
  }

  // the wire sends an assist as the socket event right after its kill: in a live
  // batch that is a LATER batch — it comes back as a revision of the kill line
  const killIdsIn = (batch: LogItem[]): Set<number> => new Set(batch.filter((it) => typeOf(it) === 'Kill').map((it) => valueOf(it).eventId as number));
  let laterBatchAssists = 0;
  for (const batch of batches.slice(1)) {
    const ids = killIdsIn(batch);
    laterBatchAssists += batch.filter((it) => typeOf(it) === 'Assist' && !ids.has(valueOf(it).killEventId as number)).length;
  }
  assert.ok(laterBatchAssists > 0, 'the recording contains assists that arrive in a later batch than their kill');
  assert.equal(merged.length, laterBatchAssists, 'each of them is one assist-merged revision');
  for (const line of merged) {
    assert.equal(line.kind, 'notime');
    const original = killLines.find((k) => k.id === line.id)!;
    assert.equal(line.round, original.round, 'the revision keeps the round block of its kill');
    assert.equal(original.text, line.text, 'the kill line first returned knows the assist too');
  }

  // — flags: exactly the kills whose wire field is true carry the tag —
  const wireFlag: [string, string][] = [
    ['HS', 'headShot'],
    ['WB', 'penetrated'],
    ['SB', 'throughSmoke'],
    ['NS', 'noScope'],
    ['BL', 'killerBlind'],
    ['AIR', 'attackerInAir'],
  ];
  for (const [tag, field] of wireFlag) {
    const tagged = new Set(killLines.filter((l) => l.flags?.includes(tag)).map((l) => l.id));
    const wired = new Set(kills.filter((k) => valueOf(k)[field] === true).map((k) => valueOf(k).eventId));
    assert.deepEqual(tagged, wired, `${tag} lines = Kill events with ${field} true (${wired.size})`);
  }
  assert.ok(killLines.some((l) => l.flags?.includes('HS')), 'the capture has headshot kills');
  assert.ok(killLines.some((l) => l.flags?.includes('BL')), 'the capture has blind kills');
  const order = ['HS', 'WB', 'SB', 'NS', 'BL', 'AIR'];
  for (const line of killLines) {
    const flags = line.flags ?? [];
    assert.deepEqual(flags, flags.slice().sort((a, b) => order.indexOf(a) - order.indexOf(b)), 'flags in a fixed order');
    assert.equal(
      line.text,
      `${line.killer}${(line.assists ?? []).map((a) => ` + ${a}`).join('')}${line.weapon ? ` [${line.weapon}]` : ''}${flags.length ? ` (${flags.join('/')})` : ''} ${line.victim}`,
    );
    // nothing optional is sent as an undefined-valued key
    for (const [key, value] of Object.entries(line)) {
      assert.notEqual(value, undefined, `${key} is either present or absent`);
    }
  }

  // — separators and announcements: one line per event —
  assert.equal(lines.filter((l) => l.type === 'round-start').length, of('RoundStart').length);
  assert.ok(lines.filter((l) => l.type === 'round-start').every((l) => l.text === tr('log.roundStart') && l.kind === 'notime'));
  assert.equal(lines.filter((l) => l.type === 'restart').length, of('Restart').length);
  assert.equal(lines.filter((l) => l.type === 'bomb').length, of('BombPlanted').length);
  assert.equal(lines.filter((l) => l.type === 'round-end').length, of('RoundEnd').length);
  assert.equal(lines.filter((l) => l.type === 'join').length, of('PlayerJoin').length);
  assert.equal(lines.filter((l) => l.type === 'quit').length, of('PlayerQuit').length);
  assert.equal(lines.filter((l) => l.type === 'suicide').length, of('Suicide').length);
  // the one announcement that may collapse: the same map's "Match started" twice in a row (a warmup loop).
  // Two different maps announced back to back — the veto of the next map right after a restart — are two announcements.
  const started = of('MatchStarted');
  const repeatedStarts = items.filter((item, i) => typeOf(item) === 'MatchStarted' && typeOf(items[i - 1] ?? {}) === 'MatchStarted' && valueOf(item).map === valueOf(items[i - 1]).map).length;
  assert.equal(lines.filter((l) => l.type === 'match-start').length, started.length - repeatedStarts);

  // — order: the replay starts at the oldest event and the stream ends at the newest —
  // the oldest item of a backlog is what founded the match: the first player to
  // join, or (a backlog cut off at its cap) the "Match started" of a warmup loop
  const oldest = items[0];
  assert.ok(['PlayerJoin', 'MatchStarted'].includes(typeOf(oldest)), `the backlog opens on a founding event, not on "${typeOf(oldest)}"`);
  assert.equal(lines[0].type, typeOf(oldest) === 'PlayerJoin' ? 'join' : 'match-start');
  if (typeOf(oldest) === 'PlayerJoin') {
    assert.ok(lines[0].text.includes(String(valueOf(oldest).playerNick)), 'first line = oldest event');
  }
  const newest = valueOf(items[items.length - 1]);
  const newestType = typeOf(items[items.length - 1]);
  const last = lines[lines.length - 1];
  if (newestType === 'Kill' || newestType === 'Assist') {
    assert.equal(last.id, newest.killEventId ?? newest.eventId);
    assert.equal(last.type, newestType === 'Assist' ? 'assist-merged' : 'kill');
  }

  // — separators carry the real numbers: round score, winner and win type; bomb site and alive counts —
  assert.deepEqual(
    lines.filter((l) => l.type === 'round-end').map((l) => l.text),
    of('RoundEnd').map((item) => {
      const v = valueOf(item);
      return tr('log.roundEnd', { ct: String(v.counterTerroristScore), t: String(v.terroristScore), w: v.winner === 'CT' ? 'CT' : 'T', type: String(v.winType).replace(/_/g, ' ') });
    }),
  );
  assert.deepEqual(
    lines.filter((l) => l.type === 'bomb').map((l) => l.text),
    of('BombPlanted').map((item) => {
      const v = valueOf(item);
      return tr('log.bombPlantedBy', { site: String(v.bombSite), p: String(v.playerNick), ct: v.ctPlayers as number, t: v.tPlayers as number });
    }),
  );

  // — round blocks: MatchStarted resets to 0, each RoundStart/Restart opens the next block —
  let expected = 0;
  const expectedRound = items.map((item) => {
    const type = typeOf(item);
    if (type === 'MatchStarted') {
      expected = 0;
    } else if (type === 'RoundStart' || type === 'Restart') {
      expected++;
    }
    return expected;
  });
  const roundOfKill = new Map(killLines.map((l) => [l.id, l.round]));
  items.forEach((item, index) => {
    if (typeOf(item) === 'Kill') {
      assert.equal(roundOfKill.get(valueOf(item).eventId as number), expectedRound[index]);
    }
  });
}

// ---- SYNTHETIC cases: every id, nick and event below is invented ----

const kill = (eventId: number, killer: string, victim: string, extra: Record<string, unknown> = {}): LogItem => ({
  Kill: { killerNick: killer, victimNick: victim, weapon: 'ak47', killerSide: 'TERRORIST', victimSide: 'CT', eventId, ...extra },
});
const assist = (killEventId: number, nick: string): LogItem => ({ Assist: { assisterNick: nick, killEventId } });

test('SYNTHETIC: an assist arriving in a later batch than its kill comes back as a revision of the kill line', () => {
  const fmt = new KillLogFormatter();
  const first = fmt.format([{ RoundStart: {} }, kill(101, 'alpha', 'bravo')]);
  assert.equal(first.length, 2);
  assert.equal(first[1].text, 'alpha [ak47] bravo');
  assert.equal(first[1].type, 'kill');
  const later = fmt.format([assist(101, 'charlie')], 1);
  assert.equal(later.length, 1, 'the assist is no line of its own');
  assert.equal(later[0].type, 'assist-merged');
  assert.equal(later[0].id, 101);
  assert.equal(later[0].text, 'alpha + charlie [ak47] bravo');
  assert.equal(later[0].round, first[1].round, 'it keeps the round block of its kill');
  assert.deepEqual(later[0].assists, ['charlie']);
  assert.equal(first[1].text, 'alpha + charlie [ak47] bravo', 'the kill line first returned knows the assist too');
  // the same assist delivered again renders nothing and is not listed twice
  assert.deepEqual(fmt.format([assist(101, 'charlie')], 1), []);
  assert.deepEqual(first[1].assists, ['charlie']);
  // a reset (new socket, page cleared) forgets the kill: nothing to merge onto, nothing to emit
  fmt.reset();
  assert.deepEqual(fmt.format([assist(101, 'charlie')], 1), []);
});

test('SYNTHETIC: an assist that arrives before its kill is carried until the kill shows up', () => {
  const fmt = new KillLogFormatter();
  assert.deepEqual(fmt.format([assist(202, 'delta')]), [], 'nothing to render yet');
  const lines = fmt.format([kill(202, 'echo', 'foxtrot')]);
  assert.deepEqual(
    lines.map((l) => [l.type, l.text]),
    [['kill', 'echo + delta [ak47] foxtrot']],
  );
  // inside one batch the assist may precede its kill (the newest-first backlog)
  const one = new KillLogFormatter().format([assist(303, 'golf'), kill(303, 'hotel', 'india')]);
  assert.deepEqual(
    one.map((l) => [l.type, l.text]),
    [['kill', 'hotel + golf [ak47] india']],
  );
  // a carried assist is dropped once its kill is older than everything remembered
  const bounded = new KillLogFormatter();
  bounded.format([kill(500, 'a', 'b')]);
  assert.deepEqual(bounded.format([assist(499, 'late')]), []);
  assert.deepEqual(bounded.format([kill(501, 'c', 'd')]).map((l) => l.text), ['c [ak47] d'], 'nothing leaked onto another kill');
});

test('SYNTHETIC: an assist never lands on a kill it does not belong to; duplicates count once', () => {
  const fmt = new KillLogFormatter();
  const first = fmt.format([kill(401, 'juliet', 'kilo'), kill(402, 'lima', 'mike')]);
  assert.equal(first.length, 2);
  const second = fmt.format([assist(402, 'november')]);
  assert.equal(second.length, 1);
  assert.equal(second[0].id, 402);
  assert.equal(first[0].text, 'juliet [ak47] kilo', 'the other kill is left alone');
  assert.equal(first[1].text, 'lima + november [ak47] mike');
  // the same kill twice in one batch is one line
  assert.equal(new KillLogFormatter().format([kill(501, 'oscar', 'papa'), kill(501, 'oscar', 'papa')]).length, 1);
  // the same assist twice in one batch is one revision
  const dup = new KillLogFormatter();
  dup.format([kill(601, 'quebec', 'romeo')]);
  assert.deepEqual(dup.format([assist(601, 'sierra'), assist(601, 'sierra')]).map((l) => l.type), ['assist-merged']);
  // a kill without eventId is rendered but pairs with nothing: an assist pointing
  // at a kill never seen is carried, one without a killEventId is a plain line
  const bare = new KillLogFormatter().format([{ Kill: { killerNick: 'tango', victimNick: 'uniform', weapon: 'awp' } }, assist(1, 'victor'), { Assist: { assisterNick: 'william' } }]);
  assert.deepEqual(
    bare.map((l) => [l.type, l.text]),
    [['kill', 'tango [awp] uniform'], ['other', tr('log.assist', { a: 'william' })]],
  );
});

test('SYNTHETIC: round blocks — RoundStart/Restart open a block, MatchStarted resets to 0, identical "Match started" collapse', () => {
  const lines = new KillLogFormatter().format(
    [
      { MatchStarted: { map: 'de_mirage' } },
      { MatchStarted: { map: 'de_mirage' } },
      { RoundStart: {} },
      kill(701, 'a1', 'b1'),
      { RoundStart: {} },
      kill(702, 'a2', 'b2'),
      { MatchStarted: { map: 'de_nuke' } },
      { Restart: {} },
      { RoundStart: {} },
      kill(703, 'a3', 'b3'),
    ],
    5,
  );
  assert.deepEqual(
    lines.map((l) => [l.type, l.round]),
    [
      ['match-start', 0],
      ['round-start', 1],
      ['kill', 1],
      ['round-start', 2],
      ['kill', 2],
      ['match-start', 0],
      ['restart', 1],
      ['round-start', 2],
      ['kill', 2],
    ],
  );
  assert.equal(lines[0].text, tr('log.matchStart', { map: 'mirage' }));
  // two round starts in a row are both kept: each opens a block
  assert.equal(new KillLogFormatter().format([{ RoundStart: {} }, { RoundStart: {} }]).length, 2);
});

test('SYNTHETIC: flags use the wire field names and the bomb line carries site, planter and alive counts', () => {
  const [line] = new KillLogFormatter().format([
    kill(801, 'whiskey', 'xray', { headShot: true, penetrated: true, throughSmoke: false, noScope: false, killerBlind: true, attackerInAir: true }),
  ]);
  assert.deepEqual(line.flags, ['HS', 'WB', 'BL', 'AIR']);
  assert.equal(line.text, 'whiskey [ak47] (HS/WB/BL/AIR) xray');
  assert.deepEqual([line.killerSide, line.victimSide], ['T', 'CT']);
  const bomb = new KillLogFormatter().format([{ BombPlanted: { playerNick: 'yankee', bombSite: 'B', ctPlayers: 2, tPlayers: 2 } }]);
  assert.deepEqual(
    bomb.map((l) => [l.type, l.kind, l.text]),
    [['bomb', 'bomb', tr('log.bombPlantedBy', { site: 'B', p: 'yankee', ct: 2, t: 2 })]],
  );
  // without the numbers the line falls back to the bare announcement
  assert.equal(formatLogItem({ BombPlanted: { bombSite: 'A' } }), tr('log.bombPlanted'));
  assert.equal(formatLogItem(assist(901, 'zulu')), tr('log.assist', { a: 'zulu' }), 'a lone assist item still renders standalone');
  assert.equal(formatLogItem({ Suicide: { playerNick: 'alpha', weapon: 'world' } }), tr('log.suicide', { p: 'alpha', w: 'world' }));
  assert.equal(formatLogItem({ PlayerQuit: { playerNick: 'alpha' } }), tr('log.quit', { p: 'alpha' }));
});

test('normalizeReplay flips a newest-first backlog and leaves an oldest-first batch alone (SYNTHETIC + real backlog)', (ctx) => {
  const newestFirst: LogItem[] = [
    { RoundEnd: { counterTerroristScore: 5, terroristScore: 2, winner: 'CT', winType: 'CTs_Win' } },
    { RoundStart: {} },
    { MatchStarted: { map: 'de_cache' } },
  ];
  assert.deepEqual(normalizeReplay(newestFirst), [...newestFirst].reverse());
  assert.deepEqual(normalizeReplay([]), []);
  // warmup: no RoundEnd yet — the founding MatchStarted sits at the tail
  const warmup: LogItem[] = [kill(1, 'k', 'v'), { MatchStarted: { map: 'de_cache' } }];
  assert.deepEqual(normalizeReplay(warmup), [...warmup].reverse());
  const shortHistory = [kill(3, 'k', 'v'), kill(2, 'k', 'v')];
  const chronological = [...shortHistory].reverse();
  assert.deepEqual(normalizeReplay(shortHistory), chronological);
  assert.deepEqual(normalizeReplay(chronological), chronological);

  const stream = RECORDINGS[0].load();
  skipWithoutRecording(ctx, stream, RECORDINGS[0].file);
  const backlog = stream.batches[0];
  const flipped = normalizeReplay(backlog);
  assert.equal(flipped.length, backlog.length);
  assert.equal(flipped[0], backlog[backlog.length - 1], 'oldest first');
  assert.equal(typeOf(flipped[0]), 'PlayerJoin');
  assert.notEqual(typeOf(flipped[flipped.length - 1]), 'PlayerJoin', 'the head of the delivered backlog is a play event');
  // read oldest-first, every RoundEnd has exactly one round more than the one before it
  let previous = 0;
  for (const item of flipped) {
    if (typeOf(item) === 'MatchStarted') {
      previous = 0;
    } else if (typeOf(item) === 'RoundEnd') {
      const end = valueOf(item);
      assert.equal(Number(end.counterTerroristScore) + Number(end.terroristScore), previous + 1);
      previous++;
    }
  }
});
