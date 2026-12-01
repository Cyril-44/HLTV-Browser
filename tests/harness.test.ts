/**
 * Harness self-check: the vscode stand-in is preloaded, src modules import
 * cleanly under Node, and node:test assertions run.
 */
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import * as vscode from 'vscode';

import { t, webviewStrings } from '../src/i18n';
import { formatMatchTime } from '../src/util/time';
import { TtlCache } from '../src/hltv/cache';
import { parseMatchesPage } from '../src/hltv/parse/matches';
import { normalizeReplay, formatLogItems } from '../src/hltv/liveLog';

test('vscode stand-in: i18n follows vscode.env.language', () => {
  assert.equal(vscode.env.language, 'zh-cn');
  assert.equal(t('match.maps'), '地图');
  // read-only on the real API: the stand-in lets a test set it
  const env = vscode.env as unknown as { language: string };
  env.language = 'en';
  try {
    assert.equal(t('match.maps'), 'Maps');
    assert.equal(t('view.loadError', { msg: 'x' }), 'Load failed: x');
    assert.equal(t('card.mapOngoing'), ' (live)');
  } finally {
    env.language = 'zh-cn';
  }
  assert.equal(webviewStrings().alive, '存活');
});

test('vscode stand-in: tree items + emitter behave like the real API shape', () => {
  const item = new vscode.TreeItem('a', vscode.TreeItemCollapsibleState.Collapsed);
  assert.equal(item.label, 'a');
  assert.equal(item.collapsibleState, 1);
  assert.ok(new vscode.ThemeIcon('clock') instanceof vscode.ThemeIcon);
  const em = new vscode.EventEmitter<number>();
  const seen: number[] = [];
  em.event((v) => seen.push(v));
  em.fire(1);
  em.fire(2);
  assert.deepEqual(seen, [1, 2]);
  assert.equal(vscode.commands.registerCommand('x', () => 3).dispose(), undefined);
  assert.equal(vscode.window.__panels.length, 0);
});

test('src modules: existing pure functions keep their behaviour', () => {
  assert.equal(formatMatchTime(Date.UTC(2026, 8, 17, 15, 30)).length > 10, true);
  const cache = new TtlCache<number>(1000, () => 0);
  cache.set('k', 7);
  assert.equal(cache.get('k'), 7);
  const matches = parseMatchesPage(
    '<div class="match-wrapper" data-match-id="5" live="true" team1="1" team2="2">' +
      '<a class="match-top" href="/matches/5/a-vs-b">x</a><div class="match-teamname">A</div><div class="match-teamname">B</div>' +
      '<div class="match-meta">bo3</div></div>',
  );
  assert.equal(matches.length, 1);
  assert.equal(matches[0].id, 5);
  assert.equal(matches[0].live, true);
  const lines = formatLogItems([{ MatchStarted: { map: 'de_mirage' } }, { RoundStart: {} }]);
  assert.equal(lines.length, 2);
  assert.deepEqual(normalizeReplay([]), []);
});

test('refresh detaches an in-flight snapshot and lets the new request own the entry', async () => {
  for (const invalidate of ['delete', 'clear'] as const) {
    const cache = new TtlCache<number>();
    let finishOld!: (value: number) => void;
    let finishNew!: (value: number) => void;
    const old = new Promise<number>((resolve) => { finishOld = resolve; });
    const fresh = new Promise<number>((resolve) => { finishNew = resolve; });

    const original = cache.wrap('page', () => old);
    if (invalidate === 'delete') cache.delete('page');
    else cache.clear();
    const refreshed = cache.wrap('page', () => fresh);

    finishOld(1);
    assert.equal(await original, 1);
    assert.equal(cache.get('page'), undefined);
    const joined = cache.wrap('page', async () => assert.fail('the refreshed request should remain in flight'));
    finishNew(2);
    assert.deepEqual(await Promise.all([refreshed, joined]), [2, 2]);
    assert.equal(cache.get('page'), 2);
  }
});
