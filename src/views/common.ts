import * as vscode from 'vscode';
import * as api from '../hltv/api';
import { Match, MatchDetail } from '../hltv/types';
import { scorebot } from '../hltv/scorebot';
import { formatMatchTime, formatTime } from '../util/time';
import { mapScoreText, mergeMatchMaps, MatchDisplayState } from '../hltv/liveState';
import { t } from '../i18n';

/** A plain key/value row inside an expanded match card. */
export class CardRow extends vscode.TreeItem {
  constructor(label: string, value: string) {
    super(`${label}:  ${value}`, vscode.TreeItemCollapsibleState.None);
    this.contextValue = 'hltv-card';
  }
}

/**
 * Lazy per-item detail loader: the sidebar only fetches list pages up front;
 * a match page is fetched when its row is expanded, never in bulk.
 */
export class LazyMatchDetail {
  public detail: MatchDetail | null = null;
  public state: 'idle' | 'loading' | 'ready' | 'error' = 'idle';
  private lastAttempt = 0;

  public constructor(
    private readonly url: string,
    private readonly onChanged: () => void,
  ) {}

  public ensure(): void {
    const now = Date.now();
    if (this.state === 'loading' || this.state === 'ready') {
      return;
    }
    if (this.state === 'error' && now - this.lastAttempt < 5000) {
      return; // avoid reload loops when the tree re-renders an error card
    }
    this.lastAttempt = now;
    this.state = 'loading';
    api
      .getMatchDetail(this.url)
      .then((d) => {
        this.detail = d;
        this.state = 'ready';
      })
      .catch(() => {
        this.state = 'error';
      })
      .finally(() => this.onChanged());
  }
}

/**
 * The ONE score state of a card: the live frame (if any) merged over whatever
 * static detail has been loaded so far. Before the detail page arrives the
 * state is live-only; afterwards live scores still win over the static
 * snapshot — the card never regresses to stale scores (LIVE-01).
 */
export function displayState(match: Match, detail: MatchDetail | null): MatchDisplayState | null {
  const frame = match.live ? scorebot.getLatestScore(match.id) : null;
  if (!detail && !frame) {
    return null;
  }
  const base: MatchDetail =
    detail ??
    ({
      maps: [],
      format: match.format,
      seriesScore: '',
      live: match.live,
      team1: match.team1,
      team2: match.team2,
      scorebot: null,
    } as unknown as MatchDetail);
  return mergeMatchMaps(base, frame ?? null, {}, scorebot.latestUpdateAt(match.id) ?? Date.now());
}

/** Row for the live stream's health; empty while data flows normally. */
function liveStateRow(): CardRow | null {
  const status = scorebot.connectionStatus();
  const label = t('card.liveState');
  switch (status.state) {
    case 'reconnecting':
      return new CardRow(label, t('card.liveReconnecting', { n: status.retries }));
    case 'stale':
      return new CardRow(label, t('card.liveStale', { time: status.updatedAt ? formatTime(status.updatedAt) : '—' }));
    case 'connecting':
    case 'disconnected':
      return new CardRow(label, t('card.liveConnecting'));
    default:
      return null;
  }
}

export class MatchNode extends vscode.TreeItem {
  public lazy: LazyMatchDetail;

  constructor(public match: Match, onCardRefresh?: (node: MatchNode) => void) {
    super('', vscode.TreeItemCollapsibleState.Collapsed);
    this.contextValue = 'hltv-match';
    this.lazy = new LazyMatchDetail(match.url, () => onCardRefresh?.(this));
    this.rebuild();
  }

  public rebuild(): void {
    const { team1, team2 } = this.match;
    this.label = `${team1.name} - ${team2.name}`;
    const bits: string[] = [];
    if (this.match.live) {
      bits.push('● LIVE');
    } else if (this.match.startTime) {
      bits.push(formatMatchTime(this.match.startTime));
    }
    if (this.match.format) {
      bits.push(this.match.format.toUpperCase());
    }
    if (this.match.lan) {
      bits.push('LAN');
    }
    bits.push(this.match.event.name);
    this.description = bits.join(' · ');
    if (this.match.startTime) {
      this.tooltip = `${formatMatchTime(this.match.startTime)} — ${this.match.event.name}`;
    }
    this.iconPath = this.match.live
      ? new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('charts.red'))
      : new vscode.ThemeIcon('clock');
  }

  public children(): CardRow[] {
    this.lazy.ensure();
    const m = this.match;
    const d = this.lazy.detail;
    const state = displayState(m, d);
    const rows: CardRow[] = [];

    // a live frame that decides the series outranks the list snapshot's LIVE flag
    const finishedByFrame = state?.phase === 'finished';
    if (finishedByFrame) {
      rows.push(new CardRow(t('card.status'), t('card.finished')));
    } else if (m.live) {
      rows.push(new CardRow(t('card.status'), 'LIVE'));
    } else if (m.startTime) {
      rows.push(new CardRow(t('card.time'), formatMatchTime(m.startTime)));
    }
    if (m.event.name) {
      rows.push(new CardRow(t('card.event'), m.event.name));
    }
    if (m.live) {
      const health = liveStateRow();
      if (health) {
        rows.push(health);
      }
      const current = state?.currentMap != null ? state.maps.find((map) => map.ordinal === state.currentMap) : undefined;
      rows.push(
        new CardRow(
          t('card.score'),
          state && current
            ? `${mapScoreText(current)}  (maps ${state.seriesScore1 ?? '—'}-${state.seriesScore2 ?? '—'}, ${current.name})`
            : t('card.waitingData'),
        ),
      );
    }

    if (!d) {
      // Detail page not fetched yet: show what the list already gave us.
      if (this.lazy.state === 'loading') {
        rows.push(new CardRow(t('card.detail'), t('card.loading')));
      } else if (this.lazy.state === 'error') {
        rows.push(new CardRow(t('card.detail'), t('card.loadFailedRetry')));
      }
      if (m.format) {
        rows.push(new CardRow(t('card.format'), m.format.toUpperCase()));
      }
      if (m.lan) {
        rows.push(new CardRow(t('card.type'), 'LAN'));
      }
    } else {
      // Detail page loaded — the card mirrors the match page content.
      if (d.format) {
        rows.push(new CardRow(t('card.format'), d.format));
      }
      if (d.stage) {
        rows.push(new CardRow(t('card.stage'), d.stage));
      }
    }

    // map rows come from the same merged state as the score line, live or not
    for (const map of state?.maps ?? []) {
      const value =
        map.status === 'pending'
          ? t('card.mapNotPlayed')
          : `${mapScoreText(map)}${map.halves ? ` (${map.halves})` : ''}${map.overtime ? ` (${map.overtime} OT)` : ''}`;
      rows.push(new CardRow(`${t('card.map')} ${map.name}${map.status === 'live' ? t('card.mapOngoing') : ''}`, value));
    }

    if (d) {
      if (d.vetoes.length) {
        rows.push(new CardRow('BP', t('card.bpSteps', { n: d.vetoes.length })));
      }
      for (const side of d.pastMatches) {
        const recent = side.matches
          .slice(0, 5)
          .map((pm) => `${pm.won === true ? 'W' : pm.won === false ? 'L' : '·'} ${pm.score} ${pm.opponent}`)
          .join('，');
        if (recent) {
          rows.push(new CardRow(t('card.recent', { team: side.team }), recent));
        }
      }
    }
    return rows;
  }
}

/** Live first, then by start time, unknown start times last; rows with equal keys keep their list order. */
export function sortMatches(matches: Match[]): Match[] {
  // the list index is the last key on purpose: the order of equal rows must
  // not depend on the engine's sort being stable
  return matches
    .map((match, index) => ({ match, index }))
    .sort((a, b) => {
      if (a.match.live !== b.match.live) {
        return a.match.live ? -1 : 1;
      }
      const ta = a.match.startTime;
      const tb = b.match.startTime;
      if (ta == null || tb == null) {
        // a match without a start time has no place on the timeline: after every dated one
        if (ta != null) {
          return -1;
        }
        if (tb != null) {
          return 1;
        }
        return a.index - b.index;
      }
      return ta - tb || a.index - b.index;
    })
    .map((entry) => entry.match);
}
