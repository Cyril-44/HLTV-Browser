/**
 * Event page and the site stylesheet: native brackets need the WHOLE
 * stylesheet set. With the main layout sheet missing the page used to go on
 * rendering natively (broken), because the icon sheet alone still made the
 * CSS non-empty. Runs on a real capture; skips without it.
 */
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { parseEventPage } from '../../src/hltv/parse/eventPage';
import { buildEventHtml } from '../../src/detail/eventPage';

const CAPTURE = path.resolve(process.cwd(), 'tests', 'fixtures', 'html', 'event-8249-blast-open-porto.html');
const URL_ = '/events/8249/blast-open-porto-2026';

test('event page: native layout only with the complete stylesheet; otherwise the text views plus a retry notice', { skip: existsSync(CAPTURE) ? false : 'capture missing' }, () => {
  const d = parseEventPage(readFileSync(CAPTURE, 'utf8'), URL_);
  assert.ok(d.bracketHtml || d.swissHtml, 'the capture has native stages');

  const complete = buildEventHtml(d, '/* the whole cascade */', 'https://test.vscode-cdn.net', URL_);
  assert.ok(complete.includes('event-stages hltv-native'), 'complete set: brackets render natively');
  assert.ok(!complete.includes('site-css-notice'), 'and nothing claims a missing stylesheet');

  const incomplete = buildEventHtml(d, '/* icon sheet only */', 'https://test.vscode-cdn.net', URL_, undefined, true);
  assert.ok(!incomplete.includes('event-stages hltv-native'), 'incomplete set: never the native layout');
  assert.ok(incomplete.includes('site-css-notice'), 'the page says the stylesheet is missing');
  assert.ok(incomplete.includes('data-action="retry"'), 'and offers the retry that refetches the missing sheet');
  assert.ok(incomplete.includes('Group A') && incomplete.includes('Group B'), 'every stage is still there, as text');

  const failed = buildEventHtml(d, '', 'https://test.vscode-cdn.net', URL_);
  assert.ok(!failed.includes('event-stages hltv-native'), 'no stylesheet at all: the text views');
});
