import * as vscode from 'vscode';
import * as api from '../hltv/api';
import type { MatchDetail } from '../hltv/types';
import { t } from '../i18n';
import { MatchLive } from './match/live';
import { renderMatchPage } from './match/view';
import { PanelRegistry, emptyHtml, errorHtml, loadingHtml, panelKey, shellHtml } from './webviewCommon';

const registry = new PanelRegistry();

export function openMatchDetail(url: string): void {
  const key = panelKey('matches', url) ?? `match:${url}`;
  registry.getOrCreate(key, () => {
    const panel = vscode.window.createWebviewPanel('hltv.matchDetail', 'HLTV Match', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      enableFindWidget: true,
    });
    const page = new MatchDetailPage(panel, url);
    void page.load();
    return panel;
  });
}

/**
 * A page HLTV answered without a match — a wrong or a dead link. A match
 * that is still TBD is not empty: it has its map cards, or a veto block, or
 * at least the event it belongs to.
 */
export function isEmptyMatchPage(d: MatchDetail): boolean {
  return (
    !d.team1.name.trim() &&
    !d.team2.name.trim() &&
    d.maps.length === 0 &&
    d.vetoes.length === 0 &&
    d.lineups.length === 0 &&
    !d.event.name.trim() &&
    !d.scorebot
  );
}

class MatchDetailPage {
  private live: MatchLive | null = null;
  private closing: Promise<void> = Promise.resolve();
  private generation = 0;
  private rendered = false;
  private disposed = false;

  constructor(private readonly panel: vscode.WebviewPanel, private readonly url: string) {
    panel.onDidDispose(() => {
      this.disposed = true;
      this.generation++;
      void this.closeLive();
    });
    panel.webview.onDidReceiveMessage((msg: { type: string; url?: string }) => {
      switch (msg.type) {
        case 'openLink':
          if (msg.url) {
            void vscode.env.openExternal(vscode.Uri.parse(msg.url.startsWith('http') ? msg.url : 'https://www.hltv.org' + msg.url));
          }
          break;
        case 'openMatch':
          if (msg.url) {
            openMatchDetail(msg.url);
          }
          break;
        case 'refreshPage':
          api.clearDetailCache(this.url);
          void this.load();
          break;
        case 'ready':
          this.live?.sendSnapshot();
          break;
        case 'reconnectLive':
          void this.live?.reconnect();
          break;
      }
    });
  }

  public async load(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const gen = ++this.generation;
    const csp = this.panel.webview.cspSource;
    if (this.rendered) {
      this.post({ type: 'refreshing' });
    } else {
      this.panel.webview.html = shellHtml(t('web.loading'), loadingHtml(t('match.loadingPage')), csp, this.url);
    }

    // Close the old subscription before a new generation can start publishing updates.
    await this.closeLive();
    if (gen !== this.generation) {
      return;
    }
    try {
      const detail = await api.getMatchDetail(this.url);
      if (gen !== this.generation) {
        return;
      }
      if (isEmptyMatchPage(detail)) {
        this.rendered = false;
        this.panel.title = t('page.emptyTitle');
        this.panel.webview.html = shellHtml(t('page.emptyTitle'), emptyHtml(t('page.emptyTitle'), t('match.emptyPage')), csp, this.url);
        return;
      }
      const { title, html } = renderMatchPage(detail, gen, csp, this.url);
      this.panel.title = title;
      this.panel.webview.html = html;
      this.rendered = true;
      this.live = new MatchLive(detail, gen, (message) => this.post(message));
    } catch (e) {
      if (gen !== this.generation) {
        return;
      }
      this.rendered = false;
      this.panel.webview.html = shellHtml(
        t('page.loadFailed'),
        errorHtml(t('page.loadFailed'), String(e).split('\n')[0], { retry: true }),
        csp,
        this.url,
      );
    }
  }

  private closeLive(): Promise<void> {
    if (this.live) {
      this.closing = this.live.close();
      this.live = null;
    }
    return this.closing;
  }

  private post(message: Record<string, unknown>): void {
    if (!this.disposed) {
      void this.panel.webview.postMessage(message);
    }
  }
}

export type { StatsTable, StatRow } from '../hltv/types';
