/**
 * Development-time test bridge (src/dev/bridge.ts): the internal `hltv._test.*`
 * commands the acceptance run drives a real Extension Development Host with
 * (scripts/acceptance). Offline here: the vscode stand-in, a fake tree
 * provider, a panel of the stand-in.
 */
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import * as vscode from 'vscode';
import { engine } from '../../src/hltv/engine';
import { registerTestBridge, requestLayoutReport } from '../../src/dev/bridge';
import { lastOpenedPanel, PanelRegistry } from '../../src/detail/webviewCommon';

type FakePanel = vscode.WebviewPanel & { webview: { __posted: { type: string; id?: number; [k: string]: unknown }[]; __send: (msg: unknown) => void } };

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const createPanel = (title: string): vscode.WebviewPanel => vscode.window.createWebviewPanel('hltv.test', title, vscode.ViewColumn.One, {});

class MatchRow extends vscode.TreeItem {
  public tooltip = 'a tooltip';
  public contextValue = 'hltv-match';

  public constructor(
    public match: { url: string; live: boolean },
    label: string,
  ) {
    super(label, vscode.TreeItemCollapsibleState.Collapsed);
    this.description = true; // a highlight flag on the real API: not text
  }
}

test('bridge: a layout request goes to the panel opened last, and only the report of its own id settles it', async () => {
  assert.equal(lastOpenedPanel(), null, 'nothing is open yet');
  await assert.rejects(requestLayoutReport(), /no detail page is open/);

  const registry = new PanelRegistry();
  const first = registry.getOrCreate('match:1', () => createPanel('A')).panel as FakePanel;
  const second = registry.getOrCreate('match:2', () => createPanel('B')).panel as FakePanel;

  const pending = requestLayoutReport({ media: 'on' });
  await tick();
  const asked = second.webview.__posted.at(-1)!;
  assert.deepEqual([asked.type, asked.media], ['__layout', 'on'], 'posted to the page: the request with its id');
  assert.deepEqual(first.webview.__posted, [], 'the panel opened before it is not asked');
  type Sent = { type: string; id?: number; media?: string };
  const sentTo = (panel: FakePanel): Sent[] => panel.webview.__posted as Sent[];

  second.webview.__send({ type: '__layoutReport', id: asked.id! + 100, report: { wrong: true } });
  second.webview.__send({ type: 'ready' });
  let settled = false;
  void pending.then(() => {
    settled = true;
  });
  await tick();
  assert.equal(settled, false, 'a report of another request, or any other message, settles nothing');

  second.webview.__send({ type: '__layoutReport', id: asked.id, report: { width: 768 } });
  assert.deepEqual(await pending, { width: 768 }, 'the report of this request, as is');

  // the panel revealed last is the one asked again
  registry.getOrCreate('match:1', () => {
    throw new Error('an open key must be revealed, not recreated');
  });
  const again = requestLayoutReport();
  await tick();
  assert.equal(sentTo(first).at(-1)?.type, '__layout');
  assert.equal(sentTo(second).length, 1, 'still the one request of before');
  first.webview.__send({ type: '__layoutReport', id: sentTo(first).at(-1)!.id, report: { ok: true } });
  assert.deepEqual(await again, { ok: true });

  // a page that never answers: the request fails on its own, nothing stays behind
  await assert.rejects(requestLayoutReport({}, 20), /did not answer the layout request within 20 ms/);
});

test('bridge: the internal commands — the rows of a view with what they open, a page opened by url, the engine status log', async () => {
  (engine as unknown as { getHtml: () => Promise<string> }).getHtml = async () => {
    throw new Error('offline: no browser in this test');
  };
  const rows = [new MatchRow({ url: '/matches/1/a-vs-b', live: true }, 'A - B'), new MatchRow({ url: '/matches/2/c-vs-d', live: false }, 'C - D'), Object.assign(new vscode.TreeItem('Could not load: offline'), { contextValue: 'hltv-card' })];
  const provider: vscode.TreeDataProvider<unknown> = {
    getTreeItem: (element) => element as vscode.TreeItem,
    getChildren: async (element) => (element ? [new vscode.TreeItem('Maps: 1 : 0')] : rows),
  };
  const context = { subscriptions: [] as unknown[] } as unknown as vscode.ExtensionContext;
  registerTestBridge(context, { 'hltv.matches': provider });
  assert.equal(context.subscriptions.length, 7, 'the status listener and the six commands are disposed with the extension');

  const run = async (id: string, ...args: unknown[]): Promise<unknown> => vscode.commands.executeCommand(id, ...args);
  const root = (await run('hltv._test.tree', 'hltv.matches')) as { rows: { label: string; url?: string; live?: boolean; tooltip: string; contextValue?: string }[] };
  assert.deepEqual(
    root.rows.map((r) => [r.label, r.url, r.live, r.tooltip, r.contextValue]),
    [
      ['A - B', '/matches/1/a-vs-b', true, 'a tooltip', 'hltv-match'],
      ['C - D', '/matches/2/c-vs-d', false, 'a tooltip', 'hltv-match'],
      ['Could not load: offline', undefined, undefined, '', 'hltv-card'],
    ],
    'a highlight flag is not text; an error row opens nothing',
  );
  await assert.rejects(run('hltv._test.tree', 'hltv.nope'), /no tree view named "hltv.nope"/);

  // opening a page by url creates its panel at once (the loading shell), and that panel answers layout requests
  await run('hltv._test.open', 'match', 'https://www.hltv.org/matches/1/a-vs-b');
  const panel = lastOpenedPanel() as FakePanel;
  assert.ok(panel, 'the page opened');
  await assert.rejects(run('hltv._test.open', 'video', 'https://www.hltv.org/x'), /unknown page kind "video"/);
  // every open page closes, over the page kinds: the next open builds the page afresh
  await run('hltv._test.open', 'match', 'https://www.hltv.org/matches/2/c-vs-d');
  assert.ok(lastOpenedPanel(), 'a second page is open');
  const closed = (await run('hltv._test.closeAll')) as number;
  assert.ok(closed >= 2, `the two pages of this test closed (${closed}, the panels the test before left open included)`);
  assert.equal(lastOpenedPanel(), null);
  assert.equal(await run('hltv._test.close'), false, 'nothing left to close');
  assert.equal(await run('hltv._test.closeAll'), 0);

  // the engine status log: every change since the bridge was registered
  const emit = engine as unknown as { status(status: string, reason: string): void };
  const before = (await run('hltv._test.engineStatus')) as { current: string | null; changes: unknown[] };
  assert.deepEqual([before.current, before.changes.length], [null, 0]);
  emit.status('blocked', 'https://www.hltv.org/matches/1/a-vs-b');
  emit.status('verifying', 'https://www.hltv.org/matches/1/a-vs-b');
  const after = (await run('hltv._test.engineStatus')) as { current: string; changes: { status: string; reason: string }[] };
  assert.deepEqual([after.current, after.changes.map((c) => c.status)], ['verifying', ['blocked', 'verifying']]);
});
