import * as vscode from 'vscode';
import { engine, EngineStatus } from '../hltv/engine';
import { openMatchDetail } from '../detail/matchPage';
import { openEventDetail } from '../detail/eventPage';
import { openNewsDetail } from '../detail/newsPage';
import { closeAllPanels, lastOpenedPanel } from '../detail/webviewCommon';

/**
 * Development-time test bridge: internal `hltv._test.*` commands through
 * which the acceptance run (scripts/acceptance) drives the extension inside
 * a real Extension Development Host. Registered whenever the extension does
 * not run as an installed one — a development host or a test run
 * (ExtensionMode.Development / Test) — so an installed extension has none
 * of them.
 *
 *   hltv._test.tree(view, element?)   the rows of a tree view: the nodes themselves (opaque; pass them back to
 *                                     read their children) and a plain summary of each
 *   hltv._test.open(kind, url)        opens a detail page by url, exactly as the row's command would
 *   hltv._test.layout(request?, timeoutMs?)
 *                                     asks the open page for its layout report — the page answers the
 *                                     `__layout` message of the shell (webviewCommon); `request.media`
 *                                     turns the page's media toggle before measuring
 *   hltv._test.close()                closes the page opened last (to open it afresh)
 *   hltv._test.closeAll()             closes every open detail page; answers how many
 *   hltv._test.engineStatus()         the engine's state and every change of it since activation
 */
const LAYOUT_TIMEOUT_MS = 45_000;

export interface TestTreeRow {
  /** the TreeItem itself */
  node: unknown;
  label: string;
  description: string;
  tooltip: string;
  contextValue?: string;
  /** the page the row opens, when it opens one */
  url?: string;
  live?: boolean;
}

export interface EngineStatusChange {
  at: number;
  status: EngineStatus;
  reason: string;
}

const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});

/** The url of a row's own record (`node.match.url`, `node.event.url`, …). */
function urlOf(node: unknown): string | undefined {
  for (const value of Object.values(record(node))) {
    const url = record(value).url;
    if (typeof url === 'string' && url) {
      return url;
    }
  }
  return undefined;
}

/** The text of a tree item's description / tooltip; a highlight flag or a command name is not text. */
const textOf = (value: unknown): string => (typeof value === 'string' ? value : typeof record(value).value === 'string' ? (record(value).value as string) : '');

function describe(node: unknown): TestTreeRow {
  const item = record(node) as Partial<vscode.TreeItem>;
  const label = typeof item.label === 'string' ? item.label : item.label?.label ?? '';
  const live = record(record(node).match).live ?? record(record(node).event).ongoing;
  return {
    node,
    label,
    description: textOf(item.description),
    tooltip: textOf(item.tooltip),
    contextValue: item.contextValue,
    url: urlOf(node),
    live: typeof live === 'boolean' ? live : undefined,
  };
}

let layoutRequests = 0;

/** Posts one layout request to the open page and answers its report. */
export async function requestLayoutReport(request: Record<string, unknown> = {}, timeoutMs = LAYOUT_TIMEOUT_MS): Promise<unknown> {
  const panel = lastOpenedPanel();
  if (!panel) {
    throw new Error('no detail page is open');
  }
  const id = ++layoutRequests;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      subscription.dispose();
      reject(new Error(`the page did not answer the layout request within ${timeoutMs} ms`));
    }, timeoutMs);
    const subscription = panel.webview.onDidReceiveMessage((message: { type?: string; id?: number; report?: unknown }) => {
      if (message?.type !== '__layoutReport' || message.id !== id) {
        return;
      }
      clearTimeout(timer);
      subscription.dispose();
      resolve(message.report);
    });
    void panel.webview.postMessage({ type: '__layout', id, ...request });
  });
}

export function registerTestBridge(context: vscode.ExtensionContext, views: Record<string, vscode.TreeDataProvider<unknown>>): void {
  const changes: EngineStatusChange[] = [];
  let current: EngineStatus | null = null;
  context.subscriptions.push(
    engine.onStatus((status, reason) => {
      current = status;
      changes.push({ at: Date.now(), status, reason });
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('hltv._test.tree', async (view: string, element?: unknown): Promise<{ rows: TestTreeRow[] }> => {
      const provider = views[view];
      if (!provider) {
        throw new Error(`no tree view named "${view}"`);
      }
      const children = (await provider.getChildren(element as never)) as unknown[];
      return { rows: children.map(describe) };
    }),
    vscode.commands.registerCommand('hltv._test.open', async (kind: 'match' | 'event' | 'news', url: string): Promise<void> => {
      if (kind === 'match') {
        openMatchDetail(url);
      } else if (kind === 'event') {
        openEventDetail(url);
      } else if (kind === 'news') {
        openNewsDetail(url);
      } else {
        throw new Error(`unknown page kind "${kind}"`);
      }
    }),
    vscode.commands.registerCommand('hltv._test.layout', (request: Record<string, unknown> = {}, timeoutMs?: number): Promise<unknown> => requestLayoutReport(request, timeoutMs)),
    vscode.commands.registerCommand('hltv._test.close', (): boolean => {
      const panel = lastOpenedPanel();
      if (!panel) {
        return false;
      }
      panel.dispose();
      return true;
    }),
    vscode.commands.registerCommand('hltv._test.closeAll', (): number => closeAllPanels()),
    vscode.commands.registerCommand(
      'hltv._test.engineStatus',
      async (): Promise<{ current: EngineStatus | null; changes: EngineStatusChange[] }> => ({ current, changes: [...changes] }),
    ),
  );
}
