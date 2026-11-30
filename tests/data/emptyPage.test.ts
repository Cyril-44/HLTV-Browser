/**
 * Empty states (audit UI-06): a page HLTV answers without the match / event
 * its link names is said so — not drawn as "TBD vs TBD", or as a heading over
 * nothing. Found by the acceptance run in a real VS Code: the page of
 * /matches/999999999/none read as a match that had not started. The event
 * page also gets the loading skeleton and the failure block the other pages
 * have, where it had a bare line of text.
 */
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import * as vscode from 'vscode';
import { engine } from '../../src/hltv/engine';
import { parseMatchPage } from '../../src/hltv/parse/matchPage';
import { parseEventPage } from '../../src/hltv/parse/eventPage';
import { isEmptyEventPage, openEventDetail } from '../../src/detail/eventPage';
import { isEmptyMatchPage, openMatchDetail } from '../../src/detail/matchPage';
import { openNewsDetail } from '../../src/detail/newsPage';
import { t } from '../../src/i18n';

const FIXTURES = resolve(process.cwd(), 'tests', 'fixtures', 'html');
const ORIGIN = 'https://www.hltv.org';
const BLANK = '<!DOCTYPE html><html><head><title>404 not found</title></head><body><div class="container"></div></body></html>';

test('empty page: known by what is missing — no match, no event anywhere on it; a TBD match is not empty', (ctx) => {
  assert.equal(isEmptyMatchPage(parseMatchPage(BLANK, `${ORIGIN}/matches/1/none`)), true);
  assert.equal(isEmptyEventPage(parseEventPage(BLANK, `${ORIGIN}/events/1/none`)), true);

  const tbd = resolve(FIXTURES, 'match-tbd-2400796.html');
  const major = resolve(FIXTURES, 'event-8302-major.html');
  if (!existsSync(tbd) || !existsSync(major)) {
    ctx.skip('captures absent (gitignored local files)');
    return;
  }
  assert.equal(isEmptyMatchPage(parseMatchPage(readFileSync(tbd, 'utf8'), `${ORIGIN}/matches/2400796/tbd-vs-tbd`)), false, 'a TBD match has its map cards and its event');
  assert.equal(isEmptyEventPage(parseEventPage(readFileSync(major, 'utf8'), `${ORIGIN}/events/8302/pgl-major-singapore-2026`)), false);
});

test('empty page: the host says so — not "TBD vs TBD", not a heading over nothing; the event page loads behind the shared skeleton', async () => {
  (engine as unknown as { getHtml: () => Promise<string> }).getHtml = async () => BLANK;
  openMatchDetail(`${ORIGIN}/matches/999999999/none`);
  openEventDetail(`${ORIGIN}/events/999999999/none`);
  const pages = () => vscode.window.__panels.filter((panel) => panel.viewType === 'hltv.matchDetail' || panel.viewType === 'hltv.eventDetail');
  assert.equal(pages().length, 2);
  assert.match(pages()[1].webview.html, /class="loading-state" role="status"/, 'the event page shows the skeleton the match and news pages show');

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && pages().some((panel) => !/class="empty-state"/.test(panel.webview.html))) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  for (const panel of pages()) {
    assert.match(panel.webview.html, /class="empty-state" role="status"/, `${panel.viewType}: the empty state`);
    assert.ok(panel.webview.html.includes(t('page.emptyTitle')), `${panel.viewType}: its title says what happened`);
    assert.equal(panel.title, t('page.emptyTitle'));
    assert.doesNotMatch(panel.webview.html, /TBD vs TBD|class="error-state"|class="loading-state"/, `${panel.viewType}: nothing of a match, no failure block, no skeleton left`);
  }
  assert.ok(pages()[0].webview.html.includes(t('match.emptyPage')) && pages()[1].webview.html.includes(t('event.emptyPage')), 'each page says what its link did not find');
});

test('theme: every detail panel is told of a colour theme change — the shell then swaps the page\'s theme class', async () => {
  (engine as unknown as { getHtml: () => Promise<string> }).getHtml = async () => BLANK;
  const listeners: ((theme: { kind: number }) => void)[] = [];
  const window = vscode.window as unknown as { onDidChangeActiveColorTheme: (cb: (theme: { kind: number }) => void) => vscode.Disposable };
  const original = window.onDidChangeActiveColorTheme;
  window.onDidChangeActiveColorTheme = (cb) => {
    listeners.push(cb);
    return { dispose: () => undefined };
  };
  try {
    openMatchDetail(`${ORIGIN}/matches/999999998/none`);
    openEventDetail(`${ORIGIN}/events/999999998/none`);
    openNewsDetail(`${ORIGIN}/news/999999998/none`);
  } finally {
    window.onDidChangeActiveColorTheme = original;
  }
  assert.equal(listeners.length, 3, 'one subscription per panel, of every page kind');
  for (const listener of listeners) {
    listener({ kind: vscode.ColorThemeKind.Light });
    listener({ kind: vscode.ColorThemeKind.HighContrast });
  }
  for (const panel of vscode.window.__panels.slice(-3)) {
    const posted = (panel.webview as unknown as { __posted: { type: string; themeClass?: string }[] }).__posted;
    assert.deepEqual(posted.filter((m) => m.type === 'themeChanged').map((m) => m.themeClass), ['day-theme', 'night-theme'], `${panel.viewType}: the page is told what to switch to`);
  }
});
