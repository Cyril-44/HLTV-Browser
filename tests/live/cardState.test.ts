/**
 * The sidebar card must show ONE score: the live frame merged over the static
 * detail, identical before and after the detail page arrives (LIVE-01), plus
 * the stream's health instead of a silent stale score (LIVE-04). Runs on the
 * real frame of match 2400898 and the real match page; skips without captures.
 */
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import * as vscode from 'vscode';
import { engine } from '../../src/hltv/engine';
import { parseMatchPage } from '../../src/hltv/parse/matchPage';
import { scorebot } from '../../src/hltv/scorebot';
import { ScorebotListener } from '../../src/hltv/scorebot';
import { displayState, MatchNode } from '../../src/views/common';
import { FakeScorebot, flush } from '../helpers/fake-scorebot';
import { Match, ScoreFrame } from '../../src/hltv/types';

const MATCH_PATH = '/matches/2400898/el-macaron-vs-desperategirls-cis-esports-league-cyberclash-women-season-1';
const fix = (...p: string[]): string => path.resolve(process.cwd(), 'tests', 'fixtures', ...p);
const available = existsSync(fix('html', 'match-live2-2400898.html')) && existsSync(fix('scorebot', 'scorebot-ab-2400898.jsonl'));

test('card: one score before and after the detail loads, on the real frame of match 2400898', { skip: available ? false : 'captures missing' }, async () => {
  const firstScore = (): ScoreFrame | null => {
    for (const line of readFileSync(fix('scorebot', 'scorebot-ab-2400898.jsonl'), 'utf8').split('\n')) {
      if (!line) {
        continue;
      }
      const rec = JSON.parse(line) as { session?: string; kind?: string; body?: string };
      if (rec.session !== 'extension' || rec.kind !== 'poll') {
        continue;
      }
      for (const packet of (rec.body ?? '').split('\x1e')) {
        if (packet.startsWith('42["score"')) {
          return JSON.parse(packet.slice(2))[1] as ScoreFrame;
        }
      }
    }
    return null;
  };
  const frame = firstScore();
  assert.ok(frame, 'the recording holds a score frame for the extension session');

  const detail = parseMatchPage(readFileSync(fix('html', 'match-live2-2400898.html'), 'utf8'), MATCH_PATH);
  assert.ok(detail.scorebot, 'the live page carries the scorebot block');
  const match: Match = {
    id: 2400898,
    url: MATCH_PATH,
    team1: detail.team1,
    team2: detail.team2,
    event: detail.event,
    startTime: detail.startTime,
    format: detail.format,
    stars: 0,
    live: true,
    lan: false,
  };

  // the shared client learns the real frame through its normal packet path
  const server = new FakeScorebot();
  scorebot.setTransport(server.transport);
  const listener: ScorebotListener = {};
  scorebot.subscribeScores(match.id, listener);
  server.push(server.latestSid!, '6');
  await flush();
  server.push(server.latestSid!, `42["score",${JSON.stringify(frame)}]`);
  await flush();
  assert.ok(scorebot.getLatestScore(match.id), 'the frame reached the client');

  // before the detail page: live-only state; afterwards: live merged over the static maps
  const before = displayState(match, null);
  const after = displayState(match, detail);
  assert.ok(before && after);
  const liveMap = (maps: typeof after.maps): (typeof after.maps)[number] | undefined => maps.find((m) => m.status === 'live');
  const ancientBefore = before.maps.find((m) => m.name === 'Ancient');
  const ancientAfter = after.maps.find((m) => m.name === 'Ancient');
  assert.ok(ancientBefore && ancientAfter && ancientAfter.status === 'finished');
  assert.deepEqual([ancientAfter.score1, ancientAfter.score2], [16, 13], 'map 1 went to overtime on the real page');
  assert.deepEqual([after.seriesScore1, after.seriesScore2], [1, 0]);
  assert.ok(liveMap(before.maps) && liveMap(after.maps));
  assert.deepEqual(
    [liveMap(before.maps)!.name, liveMap(before.maps)!.score1, liveMap(before.maps)!.score2],
    [liveMap(after.maps)!.name, liveMap(after.maps)!.score1, liveMap(after.maps)!.score2],
    'the live map reads the same with and without the static detail',
  );
  assert.ok(after.maps.some((m) => m.name === 'Mirage' && m.status === 'pending'), 'the not-yet-played third map stays listed as pending');

  // the rendered card rows follow that state, not the static "Maps" table
  (engine as unknown as { getHtml: () => Promise<string> }).getHtml = async () => readFileSync(fix('html', 'match-live2-2400898.html'), 'utf8');
  const node = new MatchNode(match);
  /** A tree item's label may be a TreeItemLabel; the card rows carry plain strings. */
  const text = (item: vscode.TreeItem): string => String(item.label);
  const label = (rows: vscode.TreeItem[], prefix: string): string | undefined => rows.find((r) => text(r).startsWith(prefix))?.label as string | undefined;
  const early = node.children();
  const earlyScore = label(early, '比分: ');
  assert.match(earlyScore ?? '', /5 - 2  \(maps 1-0, Cache\)/, 'score row before the detail: live numbers');
  const deadline = Date.now() + 8000;
  while (node.lazy.state !== 'ready' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(node.lazy.state, 'ready');
  const late = node.children();
  assert.equal(label(late, '比分: '), earlyScore, 'score row after the detail: unchanged');
  assert.ok(late.some((r) => text(r).startsWith('地图 Mirage')), 'the third map is listed once the detail is in');
  assert.ok(late.some((r) => text(r).startsWith('地图 Cache') && text(r).includes('(进行中)')), 'the live map is marked as ongoing');
  assert.ok(!late.some((r) => text(r).includes('Cache - -')), 'the stale static "- -" never shows for a live map');

  scorebot.unsubscribe(match.id, listener);
});
