import * as vscode from 'vscode';
import * as api from '../hltv/api';
import { Match } from '../hltv/types';
import { scorebot, ScorebotListener } from '../hltv/scorebot';
import { MatchNode, sortMatches } from './common';
import { t } from '../i18n';

/** Source of the root match list; injectable so the view runs without the engine. */
export type MatchesLoader = () => Promise<Match[]>;

export class MatchesView implements vscode.TreeDataProvider<MatchNode | vscode.TreeItem>, vscode.Disposable {
  private _onDidChangeTreeData = new vscode.EventEmitter<MatchNode | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private nodes = new Map<number, MatchNode>();
  /** the root load in flight, awaited by every concurrent request */
  private rootLoad: Promise<(MatchNode | vscode.TreeItem)[]> | null = null;
  /** live ids this view holds a scorebot subscription for */
  private liveIds = new Set<number>();
  private disposed = false;

  private scoreListener: ScorebotListener = {
    onScore: (frame) => {
      const node = this.nodes.get(frame.listId);
      if (node) {
        node.rebuild();
        this._onDidChangeTreeData.fire(node);
      }
    },
    // whether a live score still counts as fresh depends on the connection
    // state, so the cards must be re-rendered when it changes (stale, reconnecting)
    onStatus: () => {
      for (const id of this.liveIds) {
        const node = this.nodes.get(id);
        if (node) {
          node.rebuild();
          this._onDidChangeTreeData.fire(node);
        }
      }
    },
  };

  constructor(private loadMatches: MatchesLoader = api.getMatches) {}

  getTreeItem(element: MatchNode | vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: MatchNode | vscode.TreeItem): Promise<(MatchNode | vscode.TreeItem)[]> {
    if (element instanceof MatchNode) {
      return element.children();
    }
    if (element) {
      return [];
    }
    // one load for everybody: a request that comes in while another is pending
    // awaits the same result instead of getting the previous (maybe empty) list
    if (!this.rootLoad) {
      this.rootLoad = this.loadRoot().finally(() => {
        this.rootLoad = null;
      });
    }
    return this.rootLoad;
  }

  private async loadRoot(): Promise<(MatchNode | vscode.TreeItem)[]> {
    try {
      const matches = sortMatches(await this.loadMatches());
      const next = new Map<number, MatchNode>();
      const live = new Set<number>();
      for (const m of matches) {
        const existing = this.nodes.get(m.id);
        const node = existing ? Object.assign(existing, { match: m }) : new MatchNode(m, (n) => this._onDidChangeTreeData.fire(n));
        node.rebuild();
        next.set(m.id, node);
        if (m.live) {
          live.add(m.id);
        }
      }
      this.nodes = next;
      if (!this.disposed) {
        this.syncLiveSubscriptions(live);
      }
      return [...next.values()];
    } catch (e) {
      return [errorItem(e)];
    }
  }

  /**
   * Subscribe what became live, release what ended or vanished (the shared
   * socket coalesces that into one request). New ids go first: releasing the
   * old ones first would empty the set for an instant when the whole live list
   * turns over, and needlessly reopen the socket.
   */
  private syncLiveSubscriptions(live: Set<number>): void {
    for (const id of live) {
      if (!this.liveIds.has(id)) {
        scorebot.subscribeScores(id, this.scoreListener);
      }
    }
    for (const id of this.liveIds) {
      if (!live.has(id)) {
        scorebot.unsubscribe(id, this.scoreListener);
      }
    }
    this.liveIds = live;
  }

  /** Releases the view's scorebot listener; a load still in flight must not re-subscribe either. */
  dispose(): void {
    this.disposed = true;
    scorebot.unsubscribeAll(this.scoreListener);
    this.liveIds = new Set();
  }

  public async refresh(): Promise<void> {
    await api.clearAllCaches();
    this._onDidChangeTreeData.fire(undefined);
  }
}

export function errorItem(e: unknown): vscode.TreeItem {
  const item = new vscode.TreeItem(t('view.loadError', { msg: String(e).split('\n')[0].slice(0, 120) }));
  item.iconPath = new vscode.ThemeIcon('error');
  item.contextValue = 'hltv-card';
  return item;
}
