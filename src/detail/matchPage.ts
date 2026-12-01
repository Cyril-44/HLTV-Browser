import * as vscode from 'vscode';
import * as api from '../hltv/api';
import { LiveConnectionStatus, ScorebotListener, ScorebotMatchSession } from '../hltv/scorebot';
import { KillLogFormatter, normalizeReplay } from '../hltv/liveLog';
import {
  DisplayMap,
  MatchDisplayState,
  MatchPhase,
  ScoreboardSnapshot,
  mapDisplayName,
  mergeMatchMaps,
  parseBestOf,
  summarizeScoreboard,
} from '../hltv/liveState';
import { LogItem, MatchDetail, ScoreFrame, StatRow, StatsTable } from '../hltv/types';
import { PanelRegistry, emptyHtml, escapeHtml, errorHtml, loadingHtml, panelKey, shellHtml } from './webviewCommon';
import { formatDateTime } from '../util/time';
import { t, webviewStrings } from '../i18n';

const registry = new PanelRegistry();

/**
 * Raw log items kept for the `ready` replay. The session's own getRecentLog()
 * is only the tail of the LAST batch (a 689-item backlog arrives cut to 400,
 * and the next one-item batch replaces it altogether), so the page keeps the
 * stream itself — a little more than the 2000 lines the page keeps.
 */
const LOG_BUFFER_MAX = 2500;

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

// ---- presentation rules of the merged state ----
// The host computes them once (here, where t() lives) and sends the result with
// every score message: the page only applies the strings.

type Badge = { text: string; cls: string };

interface MapView {
  ordinal: number;
  /** "TBD" for a pre-veto placeholder */
  name: string;
  s1: string;
  s2: string;
  /** neither score known: "s1 - s2" collapses to the lone "—" */
  blank: boolean;
  winner: 1 | 2 | null;
  /** .map-card state class */
  cls: 'is-finished' | 'is-live' | 'is-pending';
  badge: Badge | null;
  /** halves and overtime as printed under the score, '' without */
  halves: string;
  /** "✓ El macaron" on a finished map, '' otherwise */
  won: string;
}

interface ScoreView {
  series: string;
  phase: Badge;
  /** the map being played, else the next one to come; null before / after the series */
  current: { map: string; name: string; s1: string; s2: string; badge: Badge } | null;
  maps: MapView[];
}

const MISSING = '—';

/** JSON embedded in a <script>: "<" is escaped so no data can close the tag. */
function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/** A team name as the page prints it: an empty name (a TBD slot) reads "TBD". */
function teamLabel(name: string): string {
  return name.trim() || t('match.teamTbd');
}

function isPlaceholder(name: string): boolean {
  const n = name.trim().toUpperCase();
  return n === '' || n === 'TBA' || n === 'TBD';
}

/** "de_cache" and "Cache" name the same map. */
function sameMapName(a: string, b: string): boolean {
  const n = mapDisplayName(a).toLowerCase();
  return n !== '' && n === mapDisplayName(b).toLowerCase();
}

/** A BO1 has no series to count: HLTV prints the map score where a series shows its maps won. */
function isSingleMap(d: MatchDetail): boolean {
  const bestOf = parseBestOf(d.format);
  return bestOf === 1 || (bestOf === null && d.maps.length === 1);
}

function phaseBadge(phase: MatchPhase): Badge {
  switch (phase) {
    case 'live':
      return { text: t('match.phase.live'), cls: 'badge-live' };
    case 'finished':
      return { text: t('match.phase.finished'), cls: 'badge-finished' };
    case 'map-finished':
      return { text: t('match.phase.mapFinished'), cls: 'badge-finished' };
    case 'warmup':
      return { text: t('match.phase.warmup'), cls: 'badge-next' };
    case 'intermission':
      return { text: t('match.phase.intermission'), cls: 'badge-next' };
    default:
      // "unknown" is a page without any started map and without a live
      // scoreboard: nothing says the match began, so it reads as not started
      return { text: t('match.phase.upcoming'), cls: 'badge-next' };
  }
}

function mapBadge(m: DisplayMap, state: MatchDisplayState): Badge | null {
  if (m.status === 'finished') {
    return { text: t('match.badge.final'), cls: 'badge-finished' };
  }
  if (m.status === 'live') {
    return { text: t('match.phase.live'), cls: 'badge-live' };
  }
  if (isPlaceholder(m.name)) {
    return { text: t('match.badge.tbd'), cls: 'badge-tbd' };
  }
  // a known map that was not played: still to come, or skipped by a series that is over
  return state.phase === 'finished' ? { text: t('match.badge.notPlayed'), cls: 'badge-tbd' } : { text: t('match.badge.next'), cls: 'badge-next' };
}

function cardName(m: DisplayMap): string {
  return isPlaceholder(m.name) ? t('match.teamTbd') : m.name;
}

function halvesText(m: DisplayMap): string {
  const parts: string[] = [];
  if (m.halves) {
    parts.push(m.halves.replace(/;/g, ' · '));
  }
  if (m.overtime) {
    parts.push(t('match.overtime', { score: m.overtime }));
  }
  return parts.join(' · ');
}

function scoreText(score1: number | null, score2: number | null, separator: string): string {
  // the format of liveState's mapScoreText: a lone "—" while nothing is known
  return score1 === null && score2 === null ? MISSING : `${score1 ?? MISSING} ${separator} ${score2 ?? MISSING}`;
}

function scoreView(d: MatchDetail, state: MatchDisplayState): ScoreView {
  const team1 = teamLabel(d.team1.name);
  const team2 = teamLabel(d.team2.name);
  const maps: MapView[] = state.maps.map((m) => {
    const winner = m.winner;
    return {
      ordinal: m.ordinal,
      name: cardName(m),
      s1: m.score1 === null ? MISSING : String(m.score1),
      s2: m.score2 === null ? MISSING : String(m.score2),
      /** both scores unknown: the card prints the lone "—" (mapScoreText) */
      blank: m.score1 === null && m.score2 === null,
      winner,
      cls: m.status === 'finished' ? 'is-finished' : m.status === 'live' ? 'is-live' : 'is-pending',
      badge: mapBadge(m, state),
      halves: halvesText(m),
      won: winner === 1 ? `✓ ${team1}` : winner === 2 ? `✓ ${team2}` : '',
    };
  });
  const started = state.phase !== 'upcoming' && state.phase !== 'unknown';
  const current = started && state.currentMap !== null ? (state.maps.find((m) => m.ordinal === state.currentMap) ?? null) : null;
  const single = isSingleMap(d) && state.maps.length === 1;
  // before anything is played the series has no score: "0 : 0" would read as a result
  const unplayed = state.maps.every((m) => m.status === 'pending');
  return {
    // a BO1 shows its map score, as HLTV's header does; every other series its maps won
    series: unplayed ? `${MISSING} : ${MISSING}` : single ? scoreText(state.maps[0].score1, state.maps[0].score2, ':') : `${state.seriesScore1} : ${state.seriesScore2}`,
    phase: phaseBadge(state.phase),
    current:
      current ?
        {
          map: `${t('match.mapOf', { n: current.ordinal })} · ${cardName(current)}`,
          name: cardName(current),
          s1: current.score1 === null ? MISSING : String(current.score1),
          s2: current.score2 === null ? MISSING : String(current.score2),
          // the current map is live or next; the phase badge is only the type-level fallback
          badge: mapBadge(current, state) ?? phaseBadge(state.phase),
        }
      : null,
    maps,
  };
}

/** "76.9" → "76.9 %"; null → "—" (the page prints "-" where it has no data). */
function chanceText(p: number | null): string {
  return p === null ? MISSING : `${p} %`;
}

/** Inner markup of one map card; the page script creates appended cards from the same string. */
const CARD_HTML =
  '<span class="map-card-name"><span class="map-ord"></span><span class="nm"></span></span>' +
  '<span class="map-card-score"><span class="s1"></span><span class="sep"> - </span><span class="s2"></span></span>' +
  '<span class="badge" hidden></span>' +
  '<span class="map-card-sub" hidden><span class="halves"></span><span class="map-winner" hidden></span></span>';

function cardHtml(m: MapView): string {
  return `<div class="map-card ${m.cls}" data-ordinal="${m.ordinal}" data-name="${escapeHtml(m.name)}">${CARD_HTML}</div>`;
}

// ---- the page ----

class MatchDetailPage {
  private detail: MatchDetail | null = null;
  private session: ScorebotMatchSession | null = null;
  /** resolves once every session this page ever had has unwound */
  private closing: Promise<void> = Promise.resolve();
  /** bumped by every load(): a continuation of an older generation stops where it stands */
  private generation = 0;
  private rendered = false;
  private disposed = false;
  private reconnecting = false;
  // ---- live state of the current generation ----
  private latestFrame: ScoreFrame | null = null;
  private latestBoard: ScoreboardSnapshot | null = null;
  /** map / sides / round score / round of the last scoreboard frame that re-posted the score */
  private boardSig = '';
  /** last round index seen — live log batches continue its zebra blocks */
  private roundSeq = 0;
  private killLog = new KillLogFormatter();
  private logItems: LogItem[] = [];

  constructor(private panel: vscode.WebviewPanel, private url: string) {
    panel.onDidDispose(() => {
      this.disposed = true;
      this.generation++;
      const session = this.session;
      this.session = null;
      this.closing = session ? session.close() : this.closing;
    });
    panel.webview.onDidReceiveMessage((msg: { type: string; url?: string }) => {
      if (msg.type === 'openLink' && msg.url) {
        void vscode.env.openExternal(vscode.Uri.parse(msg.url.startsWith('http') ? msg.url : 'https://www.hltv.org' + msg.url));
      }
      if (msg.type === 'openMatch' && msg.url) {
        openMatchDetail(msg.url);
      }
      if (msg.type === 'refreshPage') {
        api.clearDetailCache(this.url);
        void this.load();
      }
      if (msg.type === 'ready') {
        this.sendSnapshot();
      }
      if (msg.type === 'reconnectLive') {
        void this.reconnect();
      }
    });
  }

  /**
   * First load: skeleton → page. Refresh: the old page stays visible in a
   * "refreshing" state until the new one replaces it; a failed load shows the
   * error block with a retry button.
   */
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
    // the old socket goes first: two sessions must never feed one log box
    this.latestFrame = null;
    this.latestBoard = null;
    this.boardSig = '';
    this.roundSeq = 0;
    this.logItems = [];
    const old = this.session;
    this.session = null;
    this.closing = old ? old.close() : this.closing;
    await this.closing;
    if (gen !== this.generation) {
      return;
    }
    try {
      const detail = await api.getMatchDetail(this.url);
      if (gen !== this.generation) {
        return;
      }
      if (isEmptyMatchPage(detail)) {
        // HLTV answered, but not with the match the link names: said so, not drawn as "TBD vs TBD"
        this.detail = null;
        this.rendered = false;
        this.panel.title = t('page.emptyTitle');
        this.panel.webview.html = shellHtml(t('page.emptyTitle'), emptyHtml(t('page.emptyTitle'), t('match.emptyPage')), csp, this.url);
        return;
      }
      this.detail = detail;
      this.killLog = new KillLogFormatter();
      this.panel.title = `${teamLabel(detail.team1.name)} vs ${teamLabel(detail.team2.name)}`;
      this.render(gen);
      this.rendered = true;
      if (detail.scorebot) {
        this.session = new ScorebotMatchSession({ ...detail.scorebot, token: detail.scorebotToken }, this.listenerFor(gen));
      }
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

  /** The page asked for it: drop the socket and open a fresh one for the same match. */
  private async reconnect(): Promise<void> {
    if (this.disposed || this.reconnecting || !this.detail?.scorebot) {
      return;
    }
    this.reconnecting = true;
    const gen = this.generation;
    try {
      const old = this.session;
      this.session = null;
      this.closing = old ? old.close() : this.closing;
      await this.closing;
      const detail = this.detail;
      // disposed meanwhile: the generation moved on with it
      if (this.disposed || gen !== this.generation || !detail?.scorebot) {
        return;
      }
      this.session = new ScorebotMatchSession({ ...detail.scorebot, token: detail.scorebotToken }, this.listenerFor(gen));
    } finally {
      this.reconnecting = false;
    }
  }

  private post(message: Record<string, unknown>): void {
    if (!this.disposed) {
      void this.panel.webview.postMessage(message);
    }
  }

  /** Listener of one session; a callback that belongs to a generation that is over is ignored. */
  private listenerFor(gen: number): ScorebotListener {
    return {
      onScore: (frame: ScoreFrame): void => {
        if (gen !== this.generation) {
          return;
        }
        this.latestFrame = frame;
        this.pushScore(gen);
      },
      onLog: (items: LogItem[], reset: boolean): void => {
        if (gen !== this.generation) {
          return;
        }
        const list = reset ? normalizeReplay(items) : items;
        if (reset) {
          // new socket / new replay: forget every kill and assist seen so far
          this.killLog.reset();
          this.logItems = [];
          this.roundSeq = 0;
        }
        for (const item of list) {
          this.logItems.push(item);
        }
        if (this.logItems.length > LOG_BUFFER_MAX) {
          this.logItems.splice(0, this.logItems.length - LOG_BUFFER_MAX);
        }
        const lines = this.killLog.format(list, reset ? 0 : this.roundSeq);
        // an `assist-merged` line re-stamps an OLD kill, so it must not move the round counter back
        const lastEvent = [...lines].reverse().find((l) => l.type !== 'assist-merged');
        if (lastEvent?.round !== undefined) {
          this.roundSeq = lastEvent.round;
        }
        // the flags drive the round clock of a stream without scoreboard frames;
        // a replay of past events says nothing about the clock
        this.post({
          type: 'log',
          generation: gen,
          lines,
          reset,
          bombPlanted: !reset && list.some((i) => 'BombPlanted' in i),
          roundEnded: !reset && list.some((i) => 'RoundEnd' in i),
          roundStarted: !reset && list.some((i) => /roundstart/i.test(String(Object.keys(i)[0] ?? ''))),
        });
      },
      onPlayerState: (state: unknown): void => {
        if (gen !== this.generation) {
          return;
        }
        const board = summarizeScoreboard(state);
        if (!board) {
          return;
        }
        this.latestBoard = board;
        this.post({ type: 'scoreboard', generation: gen, board, at: Date.now() });
        // the scoreboard is the freshest word on the current map: when its map,
        // sides, round score or round state moves, the merged score follows
        const sig = [board.mapName, board.teams.ct.id, board.teams.ct.score, board.teams.t.id, board.teams.t.score, board.round, board.roundState].join('|');
        if (sig !== this.boardSig) {
          this.boardSig = sig;
          this.pushScore(gen);
        }
      },
      onStatus: (status: LiveConnectionStatus): void => {
        if (gen !== this.generation) {
          return;
        }
        this.post({ type: 'status', generation: gen, state: status.state, updatedAt: status.updatedAt, retries: status.retries });
      },
    };
  }

  /**
   * The newest score frame, with the round score of the map the scoreboard is
   * on while that is AHEAD (the score event of a round can come late, and a new
   * map is under way before its first one). Never behind: a round score only
   * grows within a map, so a smaller total is an older snapshot and is left
   * alone.
   */
  private effectiveFrame(): ScoreFrame | null {
    const frame = this.latestFrame;
    const board = this.latestBoard;
    const detail = this.detail;
    if (!board || !detail || board.mapName.trim() === '' || board.teams.ct.id === null || board.teams.t.id === null) {
      return frame;
    }
    const ct = board.teams.ct;
    const t = board.teams.t;
    const mapScores: ScoreFrame['mapScores'] = { ...(frame?.mapScores ?? {}) };
    const scores = { [String(ct.id)]: ct.score, [String(t.id)]: t.score };
    const found = Object.entries(mapScores).find(([, m]) => sameMapName(m.map, board.mapName));
    if (found) {
      const known = (found[1].scores[String(ct.id)] ?? 0) + (found[1].scores[String(t.id)] ?? 0);
      return !frame || ct.score + t.score <= known
        ? frame
        : { ...frame, mapScores: { ...mapScores, [found[0]]: { ...found[1], scores } } };
    }
    // the frame does not list the map the scoreboard is on: that map started since
    const named = detail.maps.findIndex((m) => sameMapName(m.name, board.mapName)) + 1;
    const last = Math.max(0, ...Object.keys(mapScores).map(Number));
    mapScores[String(named > last ? named : last + 1)] = { map: board.mapName, mapOver: false, scores, firstHalf: null, secondHalf: null };
    return { listId: detail.id, wins: {}, forcedLive: false, ...frame, mapScores };
  }

  /** ONE structured message: every score on the page comes from this state. */
  private pushScore(gen: number): void {
    const detail = this.detail;
    if (!detail) {
      return;
    }
    const state = mergeMatchMaps(detail, this.effectiveFrame(), { scoreboard: this.latestBoard }, Date.now());
    this.post({
      type: 'score',
      generation: gen,
      matchId: detail.id,
      seriesScore1: state.seriesScore1,
      seriesScore2: state.seriesScore2,
      maps: state.maps,
      currentMap: state.currentMap,
      phase: state.phase,
      updatedAt: state.updatedAt,
      view: scoreView(detail, state),
    });
  }

  /**
   * The webview finished booting (it posts `ready` once its listener is up):
   * everything that arrived meanwhile is sent again, so no first frame is lost.
   */
  private sendSnapshot(): void {
    if (!this.rendered || !this.detail) {
      return;
    }
    const gen = this.generation;
    const status = this.session?.connectionStatus() ?? { state: 'disconnected' as const, updatedAt: null, retries: 0 };
    this.post({ type: 'status', generation: gen, state: status.state, updatedAt: status.updatedAt, retries: status.retries });
    this.pushScore(gen);
    if (this.latestBoard) {
      this.post({ type: 'scoreboard', generation: gen, board: this.latestBoard, at: Date.now() });
    }
    if (this.logItems.length) {
      // the same items formatted in one pass give the same lines as the batches
      // did; the fresh formatter takes over, so later batches continue from it
      const replay = new KillLogFormatter();
      const lines = replay.format([...this.logItems], 0);
      this.killLog = replay;
      this.post({ type: 'log', generation: gen, lines, reset: true, bombPlanted: false, roundEnded: false, roundStarted: false });
    }
  }

  // ---- markup ----

  private render(gen: number): void {
    const d = this.detail!;
    const view = scoreView(d, mergeMatchMaps(d, null, {}, Date.now()));
    const team1 = teamLabel(d.team1.name);
    const team2 = teamLabel(d.team2.name);
    const p: string[] = [];

    p.push('<div class="match-page">');
    // adopted by the shell into the toolbar title; it carries no score, so it can never disagree with one
    p.push(`<h1>${escapeHtml(team1)} vs ${escapeHtml(team2)}</h1>`);

    // ---- header block: event · stage · format · start time + phase badge, then the teams and the series ----
    const meta = [d.event.name, d.stage, d.format, d.startTime ? formatDateTime(d.startTime) : ''].filter(Boolean);
    p.push(
      `<div class="match-meta"><span class="meta">${meta.map(escapeHtml).join(' · ')}</span>` +
        `<span id="phaseBadge" class="badge ${view.phase.cls}">${escapeHtml(view.phase.text)}</span></div>`,
    );
    const caption = isSingleMap(d) ? t('match.seriesMapScore') : t('match.seriesMaps');
    p.push(
      `<div class="series"><div class="series-team t1">${escapeHtml(team1)}</div>` +
        `<div class="series-mid"><span id="seriesScore" class="score-big">${escapeHtml(view.series)}</span><span class="series-cap">${escapeHtml(caption)}</span></div>` +
        `<div class="series-team t2">${escapeHtml(team2)}</div></div>`,
    );

    // ---- current map block: filled by the page script from the same score state ----
    p.push(
      '<div class="card current-map" id="currentMap" hidden><div class="cm-top"><span class="cm-map" id="cmMap"></span>' +
        '<span class="badge" id="cmBadge" hidden></span></div>' +
        '<div class="cm-body"><span id="cmScore" class="score-big"></span><span class="meta" id="cmRound"></span></div></div>',
    );

    // ---- map cards: built once, keyed by data-ordinal, updated in place ----
    p.push(`<section class="section"><h2 class="section-title">${escapeHtml(t('match.maps'))}</h2><div class="map-cards" id="mapCards">`);
    for (const m of view.maps) {
      p.push(cardHtml(m));
    }
    p.push('</div></section>');

    // ---- live scoreboard + game log (only while HLTV runs a scoreboard) ----
    if (d.live) {
      const legend = ['log.tagHs', 'log.tagWb', 'log.tagSb', 'log.tagNs', 'log.tagBl', 'log.tagAir', 'log.tagAssist'].map((k) => escapeHtml(t(k))).join(' · ');
      p.push(
        `<section class="section" id="liveSection"><h2 class="section-title">${escapeHtml(t('match.liveSection'))} ` +
          `<span class="status-indicator" id="liveStatus" aria-live="polite">${escapeHtml(t('match.conn.connecting'))}</span></h2>` +
          `<p class="conn-notice" id="connNotice" hidden><span id="connNoticeText">${escapeHtml(t('match.conn.notice'))}</span>` +
          `<button type="button" class="btn btn-primary" id="reconnectBtn">${escapeHtml(t('match.conn.retry'))}</button></p>` +
          `<div class="round-line"><span id="rlRound"></span><span id="rlState"></span>` +
          `<span class="badge" id="rlBomb" hidden>${escapeHtml(t('log.bombPlanted'))}</span>` +
          `<span class="badge" id="rlPaused" hidden>${escapeHtml(t('match.paused'))}</span><span id="roundClock"></span></div>` +
          '<div id="roundHistory"></div>' +
          `<div class="btnrow sb-tools"><span class="muted sb-hint" id="sbHint">${escapeHtml(t('card.waitingData'))}</span>` +
          `<button type="button" class="btn" id="sbDetails" aria-pressed="false">${escapeHtml(t('match.details'))}</button></div>` +
          '<div id="playerTable" class="table-scroll scroll-x"></div>' +
          `<h3>${escapeHtml(t('match.gameLog'))}</h3><p class="meta log-legend">${legend}</p><div class="logbox" id="logbox"></div></section>`,
      );
    }

    // ---- the real veto ----
    if (d.vetoes.length) {
      p.push(
        `<section class="section"><h2 class="section-title">${escapeHtml(t('match.veto'))}</h2><ol class="veto-list">` +
          d.vetoes.map((v) => `<li>${escapeHtml(v.replace(/^\d+\.\s*/, ''))}</li>`).join('') +
          '</ol></section>',
      );
    }

    // ---- veto simulation (sponsored), community poll, map stats ----
    const sim = d.vetoSimulation;
    if (sim && (sim.alternatives.length || sim.mapChances.length)) {
      p.push(
        `<section class="section"><h2 class="section-title">${escapeHtml(t('match.vetoSimulation'))} ` +
          `<span class="section-sub">${escapeHtml(t('match.simSub'))}</span></h2>`,
      );
      if (sim.alternatives.length) {
        p.push('<div class="btnrow" role="group">');
        sim.alternatives.forEach((alt, i) => {
          const chance = sim.startChance[alt.team - 1];
          const label = chance === null ? (alt.team === 2 ? team2 : team1) : t('match.starts', { team: alt.team === 2 ? team2 : team1, p: chance });
          p.push(
            `<button type="button" class="btn sim-tab${i === 0 ? ' active' : ''}" data-alt="${i}" aria-pressed="${i === 0}">${escapeHtml(label)}</button>`,
          );
        });
        p.push('</div><div class="card">');
        sim.alternatives.forEach((alt, i) => {
          p.push(`<div class="sim-alt" data-alt="${i}"${i === 0 ? '' : ' hidden'}><ol class="sim-steps">`);
          for (const step of alt.steps) {
            p.push(
              `<li><span>${escapeHtml(step.text.replace(/^\d+\.\s*/, ''))}</span>` +
                `<span class="num sim-chance${step.chance === null ? ' muted' : ''}">${escapeHtml(chanceText(step.chance))}</span></li>`,
            );
          }
          p.push(`</ol><p class="meta">${escapeHtml(alt.mapsLine)}</p></div>`);
        });
        p.push('</div>');
      }
      if (sim.mapChances.length) {
        p.push(`<h3>${escapeHtml(t('match.mapChances'))}</h3><div class="chance-list">`);
        for (const mc of sim.mapChances) {
          const width = mc.chance === null ? '' : ` style="width:${Math.max(0, Math.min(100, mc.chance))}%"`;
          p.push(
            `<div class="chance-row"><span class="chance-map">${escapeHtml(mc.map)}</span>` +
              `<span class="chance-bar" aria-hidden="true"><i${width}></i></span>` +
              `<span class="num${mc.chance === null ? ' muted' : ''}">${escapeHtml(chanceText(mc.chance))}</span></div>`,
          );
        }
        p.push('</div>');
      }
      p.push('</section>');
    }
    const poll = d.pickAWinner;
    if (poll) {
      // the two shares of one bar, proportional to each other; both null → an empty bar
      const pollTeam1 = poll.team1.trim() || team1;
      const pollTeam2 = poll.team2.trim() || team2;
      const known = poll.pct1 !== null || poll.pct2 !== null;
      const sum = (poll.pct1 ?? 0) + (poll.pct2 ?? 0);
      const width = (x: number | null): number => (sum > 0 ? ((x ?? 0) / sum) * 100 : 0);
      const label = `${t('match.pollLabel', { team: pollTeam1, p: chanceText(poll.pct1) })}, ${t('match.pollLabel', { team: pollTeam2, p: chanceText(poll.pct2) })}`;
      p.push(
        `<section class="section"><h2 class="section-title">${escapeHtml(t('match.pickAWinner'))} <span class="section-sub">${escapeHtml(t('match.pollSub'))}</span></h2>` +
          `<div class="poll"${known ? ` role="img" aria-label="${escapeHtml(label)}"` : ''}>` +
          `<div class="poll-row"><span>${escapeHtml(pollTeam1)}</span><span class="num">${escapeHtml(chanceText(poll.pct1))}</span></div>` +
          `<div class="poll-bar" aria-hidden="true"><i class="t1" style="width:${width(poll.pct1)}%"></i><i class="t2" style="width:${width(poll.pct2)}%"></i></div>` +
          `<div class="poll-row"><span>${escapeHtml(pollTeam2)}</span><span class="num">${escapeHtml(chanceText(poll.pct2))}</span></div></div></section>`,
      );
    }
    const statTabs = d.mapStats ?? [];
    if (statTabs.length) {
      const metricKey = { win: 'match.metricWin', pick: 'match.metricPick', ban: 'match.metricBan' } as const;
      const sampleKey = { win: 'match.sampleMaps', pick: 'match.samplePossibilities', ban: 'match.samplePossibilities' } as const;
      const statTeam1 = statTabs[0].team1.trim() || team1;
      const statTeam2 = statTabs[0].team2.trim() || team2;
      p.push(
        `<section class="section"><h2 class="section-title">${escapeHtml(t('match.mapStats'))} <span class="section-sub">${escapeHtml(t('match.mapStatsSub'))}</span></h2>` +
          '<div class="btnrow" role="group">',
      );
      statTabs.forEach((tab, i) => {
        p.push(
          `<button type="button" class="btn ms-tab${i === 0 ? ' active' : ''}" data-metric="${tab.metric}" aria-pressed="${i === 0}">${escapeHtml(t(metricKey[tab.metric]))}</button>`,
        );
      });
      p.push('</div>');
      statTabs.forEach((tab, i) => {
        p.push(
          `<div class="table-scroll ms-panel" data-metric="${tab.metric}"${i === 0 ? '' : ' hidden'}><table><thead>` +
            `<tr><th>${escapeHtml(t('match.thMap'))}</th><th class="num" colspan="2">${escapeHtml(statTeam1)}</th><th class="num" colspan="2">${escapeHtml(statTeam2)}</th></tr>` +
            `<tr><th></th><th class="num">${escapeHtml(t(metricKey[tab.metric]))}</th><th class="num">${escapeHtml(t(sampleKey[tab.metric]))}</th>` +
            `<th class="num">${escapeHtml(t(metricKey[tab.metric]))}</th><th class="num">${escapeHtml(t(sampleKey[tab.metric]))}</th></tr></thead><tbody>`,
        );
        for (const row of tab.rows) {
          p.push(
            `<tr><td>${escapeHtml(row.map)}</td>` +
              `<td class="num${row.team1.pct === null ? ' muted' : ''}">${escapeHtml(chanceText(row.team1.pct))}</td><td class="num muted">${row.team1.sample ?? MISSING}</td>` +
              `<td class="num${row.team2.pct === null ? ' muted' : ''}">${escapeHtml(chanceText(row.team2.pct))}</td><td class="num muted">${row.team2.sample ?? MISSING}</td></tr>`,
          );
        }
        p.push('</tbody></table></div>');
      });
      p.push('</section>');
    }

    // ---- stats with filters ----
    if (Object.keys(d.stats).length) {
      p.push(
        `<section class="section"><h2 class="section-title">${escapeHtml(t('match.playerStats'))} ` +
          `<span class="section-sub">${escapeHtml(t('match.statsSub'))}</span></h2>`,
      );
      p.push('<div class="btnrow">');
      p.push(`<span class="muted">${escapeHtml(t('match.side'))}</span>`);
      p.push(`<button type="button" data-side="both" class="btn active side-btn" aria-pressed="true">${escapeHtml(t('match.both'))}</button>`);
      p.push('<button type="button" data-side="t" class="btn side-btn" aria-pressed="false">T</button>');
      p.push('<button type="button" data-side="ct" class="btn side-btn" aria-pressed="false">CT</button>');
      p.push(`<span class="muted stats-eco">${escapeHtml(t('match.eco'))}</span>`);
      p.push(`<button type="button" id="ecoBtn" class="btn" data-on="0" aria-pressed="false">${escapeHtml(t('match.ecoOff'))}</button>`);
      p.push('</div>');
      if (d.statMaps.length > 1) {
        p.push(`<div class="btnrow"><span class="muted">${escapeHtml(t('match.mapLabel'))}</span>`);
        for (const m of d.statMaps) {
          p.push(
            `<button type="button" class="btn map-btn${m.id === 'all' ? ' active' : ''}" data-map="${escapeHtml(m.id)}" aria-pressed="${m.id === 'all'}">${escapeHtml(m.name)}</button>`,
          );
        }
        p.push('</div>');
      }
      p.push('<div id="statsArea" class="table-scroll scroll-x"></div></section>');
    }

    // ---- lineups ----
    if (d.lineups.length) {
      p.push(`<section class="section"><h2 class="section-title">${escapeHtml(t('match.lineups'))}</h2><div class="lineups">`);
      for (const lu of d.lineups) {
        p.push(
          `<div class="lineup"><div class="team-head">${escapeHtml(lu.team)}</div><ul>` +
            lu.players.map((pl) => `<li>${escapeHtml(pl.nick)} <span class="muted">(${escapeHtml(pl.fullName)})</span></li>`).join('') +
            '</ul></div>',
        );
      }
      p.push('</div></section>');
    }

    // ---- recent matches of each side ----
    if (d.pastMatches.length) {
      p.push(`<section class="section"><h2 class="section-title">${escapeHtml(t('match.past'))}</h2>`);
      for (const side of d.pastMatches) {
        p.push(
          `<h3 class="sub-team">${escapeHtml(side.team)}</h3><div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('match.thOpponent'))}</th>` +
            `<th>${escapeHtml(t('match.thWhen'))}</th><th>${escapeHtml(t('match.thMap'))}</th><th class="num">${escapeHtml(t('match.thScore'))}</th></tr></thead><tbody>`,
        );
        for (const m of side.matches) {
          const scoreClass = m.won === true ? 'won' : m.won === false ? 'lost' : '';
          const name = m.url ? `<a href="#" class="matchlink" data-url="${escapeHtml(m.url)}">${escapeHtml(m.opponent)}</a>` : escapeHtml(m.opponent);
          p.push(`<tr><td>${name}</td><td class="muted">${escapeHtml(m.timeAgo)}</td><td>${escapeHtml(m.format)}</td><td class="num ${scoreClass}">${escapeHtml(m.score)}</td></tr>`);
        }
        p.push('</tbody></table></div>');
      }
      p.push('</section>');
    }

    // ---- head to head ----
    if (d.headToHead) {
      const h2h = d.headToHeadSummary ?? { wins1: 0, overtimes: 0, wins2: 0 };
      p.push(`<section class="section"><h2 class="section-title">${escapeHtml(t('match.headToHead'))}</h2>`);
      if (!d.headToHead.length) {
        // never met: the banner would only count zeros
        p.push(`<p class="meta">${escapeHtml(t('match.h2hNone'))}</p>`);
      } else {
        p.push(
          `<div class="h2h-sum"><span class="h2h-side"><strong>${escapeHtml(team1)}</strong> <span class="num">${h2h.wins1} ${escapeHtml(t('match.h2hWins'))}</span></span>` +
            `<span class="h2h-ot">${h2h.overtimes} ${escapeHtml(t('match.h2hOvertimes'))}</span>` +
            `<span class="h2h-side"><span class="num">${h2h.wins2} ${escapeHtml(t('match.h2hWins'))}</span> <strong>${escapeHtml(team2)}</strong></span></div>`,
        );
        // the listing prints one score per map ("10 - 13"); the winner's number is the one marked on the page
        const split = (score: string): [string, string] | null => {
          const m = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(score);
          return m ? [m[1], m[2]] : null;
        };
        p.push(
          `<div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('match.thDate'))}</th><th>${escapeHtml(t('match.thEvent'))}</th>` +
            `<th>${escapeHtml(t('match.thMap'))}</th><th class="num">${escapeHtml(team1)}</th><th class="num">${escapeHtml(team2)}</th></tr></thead><tbody>`,
        );
        for (const row of d.headToHead) {
          const parts = split(row.score);
          const cell = (n: string, side: 1 | 2): string => (row.winner === side ? `<b class="won">${escapeHtml(n)}</b>` : escapeHtml(n));
          const event = row.url ? `<a href="#" class="matchlink" data-url="${escapeHtml(row.url)}">${escapeHtml(row.event)}</a>` : escapeHtml(row.event);
          p.push(
            `<tr><td class="muted">${escapeHtml(row.date)}</td><td>${event}</td><td>${escapeHtml(row.mapOrFormat)}</td>` +
              `<td class="num">${parts ? cell(parts[0], 1) : escapeHtml(row.score)}</td><td class="num">${parts ? cell(parts[1], 2) : ''}</td></tr>`,
          );
        }
        p.push('</tbody></table></div>');
      }
      p.push('</section>');
    }
    p.push('</div>');

    const str = {
      ...webviewStrings(),
      roundOf: t('match.roundOf'),
      roundLive: t('match.round.live'),
      roundFreeze: t('match.round.freeze'),
      roundOver: t('match.round.over'),
      paused: t('match.paused'),
      colWeapon: t('match.weaponCol'),
      colGear: t('match.col.gear'),
      colValue: t('match.col.value'),
      colEntryK: t('match.col.entryK'),
      colEntryD: t('match.col.entryD'),
      colMulti: t('match.col.multiKill'),
      colOneOnX: t('match.col.oneOnX'),
      colFlash: t('match.col.flash'),
      colTrades: t('match.col.trades'),
      aliveOf: t('match.aliveOf'),
      roundLabel: t('match.roundHistory'),
      roundWonTip: t('match.roundWonTip'),
      roundLostTip: t('match.roundLostTip'),
      connLive: t('match.conn.live'),
      connConnecting: t('match.conn.connecting'),
      connReconnecting: t('match.conn.reconnecting'),
      connStale: t('match.conn.stale'),
      connOffline: t('match.conn.offline'),
      refreshing: t('match.refreshing'),
    };
    const data = { gen, team1: { id: d.team1.id, name: team1 }, team2: { id: d.team2.id, name: team2 }, view };
    const script = [
      `const STR = ${jsonForScript(str)};`,
      `const DATA = ${jsonForScript(data)};`,
      `const CARD_HTML = ${jsonForScript(CARD_HTML)};`,
      `const MISSING = ${jsonForScript(MISSING)};`,
      `const statsData = ${jsonForScript(d.stats)};`,
      pageScript(),
    ].join('\n');
    this.panel.webview.html = shellHtml(
      `${team1} vs ${team2} | HLTV`,
      p.join('') + `<style>${PAGE_CSS}</style><script>${script}</script>`,
      this.panel.webview.cspSource,
      this.url,
    );
  }
}

// ---- page script (runs in the webview: plain script, no template literals) ----

function pageScript(): string {
  return String.raw`
// ---- helpers ----
function esc(s) { const d = document.createElement('div'); d.textContent = s ?? ''; return d.innerHTML; }
function byId(id) { return document.getElementById(id); }
function setText(el, text) { if (el && el.textContent !== text) el.textContent = text; }
function show(el, on) { if (el && el.hidden === on) el.hidden = !on; }
function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, function (m, k) { return k in values ? String(values[k]) : m; });
}
function norm(wire) { return String(wire || '').trim().toLowerCase().replace(/^de_/, ''); }
function sameMap(a, b) { const x = norm(a); return x !== '' && x === norm(b); }
function clockOf(ms) { return new Date(ms).toTimeString().slice(0, 8); }
function post(msg) { const api = typeof vsApi === 'function' ? vsApi() : null; if (api) api.postMessage(msg); }

// ---- player stats: all three side variants are embedded in the page data, so
// switching is a pure client-side filter ----
function statTables(mapId, side) {
  const tables = (statsData[mapId] || []).filter(function (t) { return t.side === side; });
  if (!tables.length) return '<p class="meta">' + esc(STR.noSideData) + '</p>';
  return tables.map(function (t) {
    let h = '<table><thead><tr><th>' + esc(t.team) + '</th><th class="trad num">K-D</th><th class="eco num">eK-eD</th><th class="num">Swing</th><th class="trad num">ADR</th><th class="eco num">eADR</th><th class="trad num">KAST</th><th class="eco num">eKAST</th><th class="num">Rating</th></tr></thead><tbody>';
    for (const r of t.rows) {
      h += '<tr><td>' + esc(r.nick) + '</td>'
        + td(r.kd, 'trad') + td(r.ekd, 'eco') + td(r.swing, '')
        + td(r.adr, 'trad') + td(r.eadr, 'eco')
        + td(r.kast, 'trad') + td(r.ekast, 'eco')
        + '<td class="num ' + ratingClass(r.rating) + '">' + esc(r.rating) + '</td></tr>';
    }
    return h + '</tbody></table>';
  }).join('');
}
function td(v, cls) { return '<td class="num ' + cls + '">' + esc(v || '-') + '</td>'; }
function ratingClass(v) { const n = parseFloat(v); if (isNaN(n)) return ''; return n >= 1.05 ? 'ratingPositive' : n <= 0.95 ? 'ratingNegative' : 'ratingNeutral'; }
function renderStats() {
  const area = byId('statsArea');
  if (!area) return;
  const activeMap = document.querySelector('.map-btn.active')?.dataset.map || 'all';
  const activeSide = document.querySelector('.side-btn.active')?.dataset.side || 'both';
  area.innerHTML = statTables(activeMap, activeSide);
}
function segmented(selector, onPick) {
  const buttons = Array.prototype.slice.call(document.querySelectorAll(selector));
  buttons.forEach(function (b) {
    b.addEventListener('click', function () {
      buttons.forEach(function (x) {
        const on = x === b;
        x.classList.toggle('active', on);
        x.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      onPick(b);
    });
  });
}
segmented('.map-btn', renderStats);
segmented('.side-btn', renderStats);
byId('ecoBtn')?.addEventListener('click', function (e) {
  const btn = e.currentTarget;
  const on = btn.dataset.on === '1';
  btn.dataset.on = on ? '0' : '1';
  btn.textContent = on ? STR.ecoOff : STR.ecoOn;
  btn.classList.toggle('active', !on);
  btn.setAttribute('aria-pressed', on ? 'false' : 'true');
  document.body.classList.toggle('eco', !on);
});
// veto simulation (which team starts) and map stats (win / pick / ban) tabs
function tabPanels(tabSelector, panelSelector, key) {
  segmented(tabSelector, function (b) {
    document.querySelectorAll(panelSelector).forEach(function (pnl) { pnl.hidden = pnl.dataset[key] !== b.dataset[key]; });
  });
}
tabPanels('.sim-tab', '.sim-alt', 'alt');
tabPanels('.ms-tab', '.ms-panel', 'metric');

// ---- the merged score: series, phase, current map block, map cards ----
// Every score message carries the same state the host merged; the page only
// applies it. Cards are keyed by data-ordinal, built once, updated in place.
let view = DATA.view;
const cards = new Map();
function wrapCard(el) {
  return { el: el, ord: el.querySelector('.map-ord'), nm: el.querySelector('.nm'), s1: el.querySelector('.s1'), sep: el.querySelector('.sep'), s2: el.querySelector('.s2'),
    badge: el.querySelector('.badge'), sub: el.querySelector('.map-card-sub'), halves: el.querySelector('.halves'), winner: el.querySelector('.map-winner') };
}
function updateCard(vm) {
  let c = cards.get(vm.ordinal);
  if (!c) {
    const el = document.createElement('div');
    el.innerHTML = CARD_HTML;
    byId('mapCards').appendChild(el);
    cards.set(vm.ordinal, c = wrapCard(el));
  }
  c.el.className = 'map-card ' + vm.cls;
  c.el.dataset.ordinal = String(vm.ordinal);
  if (c.el.dataset.name !== vm.name) c.el.dataset.name = vm.name;
  setText(c.ord, vm.ordinal);
  setText(c.nm, vm.name);
  // "13 - 7", "13 - —", or the lone "—" while nothing is known
  setText(c.s1, vm.blank ? MISSING : vm.s1);
  setText(c.sep, vm.blank ? '' : ' - ');
  setText(c.s2, vm.blank ? '' : vm.s2);
  c.s1.className = 's1' + (vm.winner === 1 ? ' won' : '');
  c.s2.className = 's2' + (vm.winner === 2 ? ' won' : '');
  if (vm.badge) {
    c.badge.className = 'badge ' + vm.badge.cls;
    setText(c.badge, vm.badge.text);
    show(c.badge, true);
  } else {
    show(c.badge, false);
  }
  setText(c.halves, vm.halves);
  setText(c.winner, vm.won);
  show(c.winner, vm.won !== '');
  show(c.sub, vm.halves !== '' || vm.won !== '');
}
function applyScore(m) {
  view = m.view;
  setText(byId('seriesScore'), view.series);
  const phase = byId('phaseBadge');
  phase.className = 'badge ' + view.phase.cls;
  setText(phase, view.phase.text);
  const cur = view.current;
  show(byId('currentMap'), !!cur);
  if (cur) {
    setText(byId('cmMap'), cur.map);
    setText(byId('cmScore'), cur.s1 + ' : ' + cur.s2);
    const b = byId('cmBadge');
    b.className = 'badge ' + cur.badge.cls;
    setText(b, cur.badge.text);
    show(b, true);
    setText(byId('cmRound'), roundText(cur.name));
  }
  view.maps.forEach(updateCard);
  Array.from(cards.keys()).forEach(function (ordinal) {
    if (!view.maps.some(function (vm) { return vm.ordinal === ordinal; })) { cards.get(ordinal).el.remove(); cards.delete(ordinal); }
  });
}

// ---- round / bomb countdown ----
// Base value + timestamp, ticked locally. A scoreboard frame is authoritative:
// roundTimeRemainingMS is the round clock while the round runs, the bomb
// countdown once clockIsBombTimer, and 0 (nothing to count) while the round is
// frozen or over. The log flags in prependLog are the fallback of a stream
// that carries no scoreboard frames.
let clock = null; // { ms, at }
// The round-clock text at the moment of the plant — BombPlanted lines are
// stamped with THIS (the round time when the bomb went down), not the
// subsequent 40s bomb countdown.
let plantClockText = null;
function setClock(ms) { clock = { ms: ms, at: Date.now() }; renderClock(); }
function clearClock() { clock = null; renderClock(); }
function clockText() {
  if (!clock) return '';
  const ms = Math.max(0, clock.ms - (Date.now() - clock.at));
  const sec = Math.ceil(ms / 1000);
  // rounds last at most 1:55 — no minute padding
  return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
}
function renderClock() { setText(byId('roundClock'), clock ? clockText() : ''); }
setInterval(renderClock, 250);

// ---- live scoreboard ----
// Scoreboard frames arrive ≈18 times per second and each one is a full
// snapshot. The newest is rendered once per animation frame; rows are keyed by
// dbId (the wire order changes from frame to frame), reordered only when the
// order really changes, rebuilt only when the player set changes, and a cell
// is touched only when its value did.
// Column order is priority order: the weapon and its gear come right after the
// player, so they stay in view in a narrow panel. The columns flagged 'opt'
// are dropped there (the table gets the class 'sb-compact'); 'adv' ones only
// show on request ("details").
const COLS = [
  { k: 'name' }, { k: 'weapon' }, { k: 'gear' }, { k: 'k', h: 'K' }, { k: 'a', h: 'A' }, { k: 'd', h: 'D' }, { k: 'adr', h: 'ADR' },
  { k: 'money', h: '$' }, { k: 'state' }, { k: 'hp', h: 'HP', opt: 1 }, { k: 'hs', h: 'HS%', opt: 1 }, { k: 'eq', opt: 1 },
  { k: 'kast', h: 'KAST', adv: 1 }, { k: 'ek', adv: 1 }, { k: 'ed', adv: 1 }, { k: 'multi', adv: 1 }, { k: 'x', adv: 1 }, { k: 'flash', adv: 1 }, { k: 'trades', adv: 1 },
];
const COL_LABEL = { name: 'playerCol', weapon: 'colWeapon', gear: 'colGear', eq: 'colValue', state: 'stateCol', ek: 'colEntryK', ed: 'colEntryD', multi: 'colMulti', x: 'colOneOnX', flash: 'colFlash', trades: 'colTrades' };
const COMPACT_BELOW = 640; // px of table host width
let board = null; // newest scoreboard snapshot
let sb = null; // { table, blocks: [team1, team2] }
let showAdv = false;
let compact = false;
function colClass(c) { return (c.k === 'name' ? '' : 'num ') + (c.adv ? 'sb-adv' : '') + (c.opt ? ' sb-opt' : ''); }
// the team header spans the stat columns up to the alive count and the score
function applyLayout() {
  if (!sb) return;
  const visible = COLS.filter(function (c) { return !c.adv && !(compact && c.opt); }).length;
  for (const b of sb.blocks) b.team.colSpan = Math.max(1, visible - 2);
}
function syncLayout(width) {
  const narrow = width < COMPACT_BELOW;
  if (sb) sb.table.classList.toggle('sb-compact', narrow);
  if (narrow === compact) return;
  compact = narrow;
  applyLayout();
}
function newTeamBlock(table) {
  const tbody = document.createElement('tbody');
  tbody.innerHTML = '<tr class="team-head"><th colspan="10" class="sb-team"><span class="sb-team-name"></span> <span class="side-badge"></span></th>' +
    '<th colspan="1" class="num sb-alive"></th><th colspan="1" class="num sb-score"></th></tr>';
  table.appendChild(tbody);
  return { tbody: tbody, team: tbody.querySelector('.sb-team'), teamName: tbody.querySelector('.sb-team-name'), side: tbody.querySelector('.side-badge'), alive: tbody.querySelector('.sb-alive'),
    score: tbody.querySelector('.sb-score'), ids: [], rows: new Map() };
}
function ensureTable() {
  if (sb) return sb;
  const table = document.createElement('table');
  table.className = 'ptable sb-table' + (showAdv ? ' show-adv' : '');
  table.innerHTML = '<thead><tr>' + COLS.map(function (c) {
    return '<th class="' + colClass(c) + '" data-col="' + c.k + '">' + esc(c.h || STR[COL_LABEL[c.k]]) + '</th>';
  }).join('') + '</tr></thead>';
  sb = { table: table, blocks: [newTeamBlock(table), newTeamBlock(table)] };
  const host = byId('playerTable');
  host.appendChild(table);
  // the panel may already be narrow when the table is built
  const width = host.clientWidth;
  syncLayout(width === undefined || width === null ? Infinity : width);
  applyLayout();
  show(byId('sbHint'), false);
  return sb;
}
function newRow(pid) {
  const tr = document.createElement('tr');
  tr.className = 'p-row';
  if (pid !== null) tr.dataset.pid = String(pid);
  for (const c of COLS) {
    const cell = document.createElement('td');
    cell.dataset.col = c.k;
    cell.className = c.k === 'name' ? 'sb-player' : 'num' + (c.adv ? ' sb-adv' : '') + (c.opt ? ' sb-opt' : '');
    tr.appendChild(cell);
  }
  return { tr: tr, cells: tr.children, vals: COLS.map(function () { return null; }), full: null, dead: null };
}
function keyOf(p) { return p.dbId === null ? 'steam:' + p.steamId + ':' + p.nick : 'id:' + p.dbId; }
// one string per column; the weapon is the wire name as it is, nothing when the wire sends none
function playerValues(p) {
  const gear = [];
  if (p.kevlar) gear.push(STR.gearKev);
  if (p.helmet) gear.push(STR.gearHelm);
  if (p.defuseKit) gear.push(STR.gearKit);
  // keyed by column: COLS is the one place that decides the order
  const v = {
    name: p.nick || p.name || MISSING,
    weapon: p.primaryWeapon || '',
    gear: gear.join(' '),
    k: String(p.kills), a: String(p.assists), d: String(p.deaths),
    adr: p.adr.toFixed(1),
    money: String(p.money),
    state: p.alive ? STR.alive : STR.dead,
    hp: p.alive ? String(p.hp) : MISSING,
    hs: p.kills > 0 ? Math.round((p.headshots * 100) / p.kills) + '%' : MISSING,
    eq: String(p.equipmentValue),
    kast: String(p.kast), ek: String(p.entryKills), ed: String(p.entryDeaths), multi: String(p.multiKillRounds), x: String(p.oneOnXWins), flash: String(p.flashAssists), trades: String(p.trades),
  };
  return COLS.map(function (c) { return v[c.k]; });
}
function updateTeam(block, team, fallbackName, isTeam1) {
  const ids = team.players.map(keyOf);
  const rows = block.rows;
  const structural = ids.length !== rows.size || ids.some(function (k) { return !rows.has(k); });
  if (structural) {
    rows.forEach(function (row, k) { if (ids.indexOf(k) < 0) { row.tr.remove(); rows.delete(k); } });
    ids.forEach(function (k) { if (!rows.has(k)) rows.set(k, newRow(k.indexOf('id:') === 0 ? Number(k.slice(3)) : null)); });
  }
  if (structural || ids.some(function (k, i) { return block.ids[i] !== k; })) {
    // the wire order moved: the same rows go back in the new order
    ids.forEach(function (k) { block.tbody.appendChild(rows.get(k).tr); });
    block.ids = ids;
  }
  team.players.forEach(function (p, i) {
    const row = rows.get(ids[i]);
    const vals = playerValues(p);
    for (let c = 0; c < vals.length; c++) {
      if (row.vals[c] !== vals[c]) { row.vals[c] = vals[c]; row.cells[c].textContent = vals[c]; }
    }
    if (row.dead !== !p.alive) {
      row.dead = !p.alive;
      row.tr.classList.toggle('p-alive', p.alive);
      row.tr.classList.toggle('p-dead', !p.alive);
      row.tr.classList.toggle('is-dead', !p.alive);
    }
    const full = p.name && p.name !== p.nick ? p.name : '';
    if (row.full !== full) { row.full = full; if (full) row.cells[0].title = full; else row.cells[0].removeAttribute('title'); }
  });
  // team header: name, the side it plays this half, players alive, and the round
  // score — the very number the map cards show for this map
  setText(block.teamName, team.name || fallbackName);
  const isCt = team === board.teams.ct;
  setText(block.side, isCt ? 'CT' : 'T');
  block.side.className = 'side-badge ' + (isCt ? 'side-ct' : 'side-t');
  setText(block.alive, fill(STR.aliveOf, { alive: team.players.filter(function (p) { return p.alive; }).length, n: team.players.length }));
  const cur = view.current;
  const merged = cur && sameMap(board.mapName, cur.name) ? (isTeam1 ? cur.s1 : cur.s2) : MISSING;
  setText(block.score, merged !== MISSING ? merged : String(team.score));
}
// Round number, state and clock of the round line.
// currentRound stays on the ended round through the freeze that follows it
// (measured: round 8 "ended" → "freezePeriod" still 8 → round 9 "started"), so
// the freeze is announced as the round about to begin.
function roundNo(b) { return b.roundState === 'freezePeriod' ? b.round + 1 : b.round; }
function stateLabel(b) {
  if (b.roundState === 'started') return STR.roundLive;
  if (b.roundState === 'freezePeriod') return STR.roundFreeze;
  return b.roundState ? (b.roundState === 'ended' ? STR.roundOver : b.roundState) : '';
}
function roundLabel(b) {
  const n = roundNo(b);
  return (n > 0 ? fill(STR.roundOf, { n: n }) + ' · ' : '') + stateLabel(b);
}
// the current-map block shows the round the scoreboard is on, when it is that map
function roundText(mapName) { return board && sameMap(board.mapName, mapName) ? roundLabel(board) : view.phase.text; }
function applyRoundLine(b) {
  const n = roundNo(b);
  setText(byId('rlRound'), n > 0 ? fill(STR.roundOf, { n: n }) : '');
  setText(byId('rlState'), stateLabel(b));
  show(byId('rlBomb'), !!b.bombPlanted);
  show(byId('rlPaused'), !!b.frozen);
}

// ---- round history: one row per TEAM ----
// The wire keys the histories by the side a team is on NOW: ctMatchHistory is
// the match so far of the team currently on the CT side, every half holding
// that team's rounds on whichever side it played them (the win types tell:
// "Terrorists_Win" in a firstHalf is a round won as T). Measured on three real
// boards: before the switch the two readings agree, after it the old
// "by the side of that half" reading swapped the first half between the teams.
// startingCtId only says which side a team started on, for the tooltips;
// overtime keeps the second half's sides.
let histSig = '';
function roundLetter(type) {
  const s = String(type || '').toLowerCase();
  if (!s || s === 'lost') return '';
  if (s.indexOf('defuse') >= 0 || s.indexOf('saved') >= 0) return 'S';
  if (s.indexOf('bomb') >= 0) return 'B'; // Target_Bombed (checked after defuse)
  if (s.indexOf('time') >= 0 || s.indexOf('expire') >= 0) return 'T';
  return 'K'; // elimination win
}
function renderHistory(b) {
  const el = byId('roundHistory');
  if (!el) return;
  const h = b.history;
  const ct = b.teams.ct;
  const tt = b.teams.t;
  const mappable = b.startingCtId !== null;
  // per team: the three arrays it played through, and its side in each
  const forTeam = function (team) {
    if (!mappable) return null;
    const startedCt = team.id === b.startingCtId;
    const own = team.id === ct.id ? h.ct : h.t;
    return [own.firstHalf, own.secondHalf, own.overtime || [], startedCt ? ['CT', 'T', 'T'] : ['T', 'CT', 'CT']];
  };
  const first = ct.id === DATA.team1.id ? ct : tt.id === DATA.team1.id ? tt : ct;
  const teams = [first, first === ct ? tt : ct];
  const per = teams.map(forTeam);
  const sig = JSON.stringify([b.startingCtId, teams.map(function (x) { return x.name; }), per.map(function (x) { return x ? x.slice(0, 3) : [h.ct, h.t]; })]);
  if (sig === histSig) return;
  histSig = sig;
  if (!per[0]) return; // no starting side: the letters could not be attributed to a team
  const cuts = per.map(function (x) { return [x[0].length, x[0].length + x[1].length]; });
  const n = Math.max(per[0][0].length + per[0][1].length + per[0][2].length, per[1][0].length + per[1][1].length + per[1][2].length);
  const isCut = function (i) { return cuts.some(function (c) { return c.indexOf(i) >= 0; }); };
  let html = '<table class="rhist"><colgroup><col style="width:104px">';
  for (let i = 0; i < n; i++) { if (isCut(i)) html += '<col style="width:6px">'; html += '<col style="width:18px">'; }
  html += '</colgroup><tr class="rh-num"><th>' + esc(STR.roundLabel) + '</th>';
  for (let i = 0; i < n; i++) { if (isCut(i)) html += '<td class="rh-gap"></td>'; html += '<td>' + (i + 1) + '</td>'; }
  html += '</tr>';
    // the side a team played in round i: its own first half, then the second, then overtime
    const sideAt = function (x, i) { return i < x[0].length ? x[3][0] : i < x[0].length + x[1].length ? x[3][1] : x[3][2]; };
    teams.forEach(function (team, ti) {
      const x = per[ti];
      const rounds = [].concat(x[0], x[1], x[2]);
      html += '<tr><th class="rh-team" title="' + esc(team.name) + '">' + esc(team.name) + '</th>';
      rounds.forEach(function (r, i) {
        if (isCut(i)) html += '<td class="rh-gap"></td>';
        const won = !!r.type && r.type !== 'lost';
        const tip = won
          ? fill(STR.roundWonTip, { n: i + 1, team: team.name, side: sideAt(x, i), type: r.type.replace(/_/g, ' '), k: r.survivingPlayers })
          : fill(STR.roundLostTip, { n: i + 1, team: team.name, side: sideAt(x, i), k: r.survivingPlayers });
      html += won ? '<td class="rh-w" title="' + esc(tip) + '">' + roundLetter(r.type) + '</td>'
        : '<td class="rh-x"' + (r.type ? ' title="' + esc(tip) + '"' : '') + '></td>';
    });
    html += '</tr>';
  });
  el.innerHTML = html + '</table>';
}

function applyClock(b) {
  if (b.roundState === 'started') {
    if (b.bombPlanted && clock && !plantClockText && clock.ms - (Date.now() - clock.at) > 40000) {
      plantClockText = clockText(); // the round clock just before the plant
    }
    setClock(b.clockIsBombTimer ? Math.min(b.roundTimeRemainingMS, 40000) : b.roundTimeRemainingMS);
  } else {
    plantClockText = null;
    clearClock();
  }
}
function renderBoard(b) {
  board = b;
  const t = ensureTable();
  const ct = b.teams.ct;
  const tt = b.teams.t;
  // team 1 keeps the first block all match long, whatever side it plays
  const first = ct.id === DATA.team1.id ? ct : tt.id === DATA.team1.id ? tt : ct;
  updateTeam(t.blocks[0], first, DATA.team1.name, true);
  updateTeam(t.blocks[1], first === ct ? tt : ct, DATA.team2.name, false);
  applyRoundLine(b);
  renderHistory(b);
  if (view.current) setText(byId('cmRound'), roundText(view.current.name));
}
// newest frame per animation frame; the timer is the safety net of a panel
// that is hidden and therefore not animating
let pendingBoard = null;
let rafId = 0;
let timerId = 0;
function flushBoard() {
  cancelAnimationFrame(rafId);
  clearTimeout(timerId);
  rafId = 0;
  timerId = 0;
  const b = pendingBoard;
  pendingBoard = null;
  if (b) renderBoard(b);
}
let boardMap = ''; // the map the per-map state below belongs to
function onBoard(m) {
  const b = m.board;
  if (!b || !b.teams) return;
  if (norm(b.mapName) !== boardMap) {
    // another map: nothing of the previous one may leak into this one
    boardMap = norm(b.mapName);
    histSig = '';
    const el = byId('roundHistory');
    if (el) el.innerHTML = '';
    plantClockText = null;
    clearClock();
  }
  applyClock(b); // in arrival order: a log line is stamped with the clock of its moment
  pendingBoard = b;
  if (!rafId) rafId = requestAnimationFrame(flushBoard);
  if (!timerId) timerId = setTimeout(flushBoard, 120);
}
byId('sbDetails')?.addEventListener('click', function (e) {
  const btn = e.currentTarget;
  showAdv = btn.getAttribute('aria-pressed') !== 'true';
  btn.setAttribute('aria-pressed', showAdv ? 'true' : 'false');
  btn.classList.toggle('active', showAdv);
  if (sb) sb.table.classList.toggle('show-adv', showAdv);
});
// the panel gets resized (dragged to the side bar, the window narrows): follow
if (typeof ResizeObserver === 'function' && byId('playerTable')) {
  new ResizeObserver(function (entries) { syncLayout(entries[0].contentRect.width); }).observe(byId('playerTable'));
}

// ---- game log: newest on top, zebra by round block ----
const LOG_CLASS = { kill: 'kill', 'assist-merged': 'kill', suicide: 'suicide', bomb: 'bomb', 'round-start': 'sep', 'round-end': 'sep', 'match-start': 'sep', restart: 'sep', join: 'sys', quit: 'sys' };
// killer + assists + weapon + flag tags + victim, from the line's own fields
function fillKill(el, l) {
  while (el.childNodes.length > 1) el.removeChild(el.lastChild); // the first span is the time stamp
  const add = function (cls, text) { const s = document.createElement('span'); s.className = cls; s.textContent = text; el.appendChild(s); return s; };
  add('log-k', l.killer || '?');
  (l.assists || []).forEach(function (a) { add('log-a', ' + ' + a); });
  if (l.weapon) add('log-w', ' [' + l.weapon + ']');
  if (l.flags && l.flags.length) {
    const f = add('log-f', ' (');
    l.flags.forEach(function (flag, i) {
      if (i) f.appendChild(document.createTextNode('/'));
      const tag = document.createElement('i');
      tag.textContent = flag;
      f.appendChild(tag);
    });
    f.appendChild(document.createTextNode(')'));
  }
  el.appendChild(document.createTextNode(' '));
  add('log-v', l.victim || '?');
}
// "[1:11] " before a line, "*[1:18] " before the bomb line, "*" without a clock
function logPrefix(l, reset, stampAtPlant) {
  if (l.kind === 'notime') return '';
  let stamp = '';
  if (!reset) stamp = l.kind === 'bomb' ? (stampAtPlant || plantClockText || clockText()) : clockText();
  if (l.kind === 'bomb') return stamp ? '*[' + stamp + '] ' : '*';
  return stamp ? '[' + stamp + '] ' : '';
}
function logLineEl(l, prefix) {
  const el = document.createElement('div');
  const kind = LOG_CLASS[l.type] || '';
  el.className = 'log-line' + (kind ? ' log-' + kind : '') + (l.type === 'kill' && l.killerSide ? ' log-' + l.killerSide.toLowerCase() : '') + ((l.round || 0) % 2 ? ' r1' : '');
  if (l.id != null) el.dataset.id = String(l.id);
  if (l.type === 'kill') {
    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = prefix;
    el.appendChild(time);
    fillKill(el, l);
  } else {
    el.textContent = prefix + l.text;
  }
  return el;
}
function prependLog(m) {
  const box = byId('logbox');
  if (!box || !m.lines) return;
  const reset = !!m.reset;
  if (reset) box.replaceChildren();
  // Freeze the round time BEFORE switching to the bomb countdown so the
  // BombPlanted line carries the round time at the plant.
  let stampAtPlant = null;
  if (m.bombPlanted && clock && clock.ms - (Date.now() - clock.at) > 40000) stampAtPlant = clockText();
  const frag = document.createDocumentFragment();
  for (const l of m.lines) {
    if (l.type === 'assist-merged' && l.id != null) {
      // a later batch paired an assist with a kill already on screen: update that line in place
      const el = box.querySelector('[data-id="' + l.id + '"]');
      if (el) fillKill(el, l);
      continue;
    }
    frag.prepend(logLineEl(l, logPrefix(l, reset, stampAtPlant)));
  }
  // The formatter emits events in chronological order. Prepending each line
  // reverses the batch, then prepending the batch puts it above older events.
  if (frag.firstChild) box.prepend(frag);
  while (box.children.length > 2000) box.removeChild(box.lastChild);
  if (!reset) {
    if (m.bombPlanted) {
      if (stampAtPlant) plantClockText = stampAtPlant;
      setClock(clock ? Math.min(clock.ms, 40000) : 40000);
    }
    if (m.roundStarted) {
      plantClockText = null;
      setClock(115000); // fresh round: 1:55
    }
    if (m.roundEnded) {
      plantClockText = null;
      clearClock();
    }
  }
}

// ---- connection state of the live stream ----
let noticeTimer = 0;
function applyStatus(m) {
  const ind = byId('liveStatus');
  if (!ind) return;
  let cls = 'status-indicator';
  let text;
  switch (m.state) {
    case 'live': cls += ' is-live'; text = STR.connLive; break;
    case 'stale': cls += ' is-stale'; text = fill(STR.connStale, { time: m.updatedAt ? clockOf(m.updatedAt) : MISSING }); break;
    case 'disconnected': cls += ' is-offline'; text = STR.connOffline; break;
    case 'reconnecting': text = fill(STR.connReconnecting, { n: m.retries }); break;
    default: text = STR.connConnecting;
  }
  ind.className = cls;
  setText(ind, text);
  clearTimeout(noticeTimer);
  const notice = byId('connNotice');
  if (m.state === 'live') {
    show(notice, false);
  } else if (m.state === 'connecting') {
    // the first connection usually takes a moment: no warning unless it lasts
    show(notice, false);
    noticeTimer = setTimeout(function () { show(notice, true); }, 2500);
  } else {
    show(notice, true);
  }
}
byId('reconnectBtn')?.addEventListener('click', function () { post({ type: 'reconnectLive' }); });

// ---- messages from the extension host ----
window.addEventListener('message', function (ev) {
  const m = ev.data;
  if (!m || typeof m.type !== 'string') return;
  // a message of a previous page load (its session was closed) is not for this page
  if (m.generation !== undefined && m.generation !== DATA.gen) return;
  if (m.type === 'score' && m.view) applyScore(m);
  if (m.type === 'scoreboard') onBoard(m);
  if (m.type === 'log') prependLog(m);
  if (m.type === 'status') applyStatus(m);
  if (m.type === 'refreshing') {
    const btn = byId('btnRefresh');
    if (btn) btn.disabled = true;
    document.body.classList.add('is-refreshing');
    const ind = byId('liveStatus');
    if (ind) { ind.className = 'status-indicator'; setText(ind, STR.refreshing); }
  }
});
document.querySelectorAll('.matchlink').forEach(function (a) {
  a.addEventListener('click', function (e) { e.preventDefault(); post({ type: 'openMatch', url: a.dataset.url }); });
});

// ---- init ----
document.querySelectorAll('#mapCards .map-card').forEach(function (el) { cards.set(Number(el.dataset.ordinal), wrapCard(el)); });
applyScore({ view: DATA.view });
renderStats();
// the shell script that defines vsApi() is the last one of the page: announce
// the page once the document is complete
if (document.readyState === 'complete') post({ type: 'ready' });
else window.addEventListener('load', function () { post({ type: 'ready' }); });
`;
}

// ---- page styles: built on the shell tokens only ----

const PAGE_CSS = String.raw`
.match-page [hidden] { display: none !important; }
.is-refreshing .match-page { opacity: 0.55; transition: opacity 0.2s; }
.match-meta { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--hltv-space-1) var(--hltv-space-3); }
.series { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr); align-items: center; gap: var(--hltv-space-3); margin-top: var(--hltv-space-3); }
.series-team { font-size: var(--hltv-font-size-section); font-weight: 600; line-height: 1.25; min-width: 0; overflow-wrap: break-word; }
.series-team.t1 { text-align: right; }
.series-mid { text-align: center; }
.series-cap { display: block; margin-top: 2px; font-size: var(--hltv-font-size-aux); color: var(--hltv-fg-muted); white-space: nowrap; }
/* a phone-width panel: smaller type keeps a team name on one line next to the score */
@media (max-width: 420px) {
  .series { gap: var(--hltv-space-2); }
  .series-team { font-size: 15px; }
  .series-mid .score-big { font-size: 26px; }
}
.current-map { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--hltv-space-2) var(--hltv-space-4); }
.cm-top { display: flex; flex-wrap: wrap; align-items: center; gap: var(--hltv-space-2); min-width: 0; }
.cm-map { font-weight: 600; }
.cm-body { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--hltv-space-1) var(--hltv-space-3); }
.cm-body .meta { margin: 0; }
/* one or two maps of a series: cards do not stretch across the whole width */
.map-card { max-width: 420px; }
/* scroll cue: a soft shadow at an edge only while the table really continues there
   (the cover layers scroll with the content, the shadows stay with the box) */
.scroll-x {
  background:
    linear-gradient(to right, var(--hltv-card-bg) 60%, color-mix(in srgb, var(--hltv-card-bg) 100%, transparent)) left center / 24px 100% no-repeat local,
    linear-gradient(to left, var(--hltv-card-bg) 60%, color-mix(in srgb, var(--hltv-card-bg) 100%, transparent)) right center / 24px 100% no-repeat local,
    radial-gradient(farthest-side at 0 50%, color-mix(in srgb, var(--hltv-fg) 28%, transparent), transparent) left center / 12px 100% no-repeat scroll,
    radial-gradient(farthest-side at 100% 50%, color-mix(in srgb, var(--hltv-fg) 28%, transparent), transparent) right center / 12px 100% no-repeat scroll,
    var(--hltv-card-bg);
}
.map-ord { margin-right: var(--hltv-space-1); color: var(--hltv-fg-muted); font-weight: 400; font-variant-numeric: tabular-nums; }
.map-card-score .s1.won, .map-card-score .s2.won { font-weight: 700; color: var(--hltv-win-text); }
.map-card-sub { flex-basis: 100%; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px var(--hltv-space-2); font-size: var(--hltv-font-size-aux); color: var(--hltv-fg-muted); }
.map-winner { color: var(--hltv-win-text); font-weight: 600; }
.conn-notice { display: flex; flex-wrap: wrap; align-items: center; gap: var(--hltv-space-2); margin: var(--hltv-space-2) 0 0; padding: var(--hltv-space-2) var(--hltv-space-3); border: 1px solid var(--hltv-border); border-radius: var(--hltv-radius); background: var(--hltv-card-bg); }
.conn-notice > span { flex: 1 1 200px; min-width: 0; }
.round-line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--hltv-space-1) var(--hltv-space-2); margin-top: var(--hltv-space-2); }
#rlRound { font-weight: 600; }
#roundClock { margin-left: auto; font-size: var(--hltv-font-size-section); font-weight: 600; }
.sb-hint { flex: 1 1 auto; min-width: 0; }
#playerTable { margin-top: var(--hltv-space-2); }
.sb-table th, .sb-table td { white-space: nowrap; }
/* the player column stays visible while a narrow panel scrolls the table sideways
   (an opaque base, the zebra tint on top) */
.sb-table td:first-child, .sb-table thead th:first-child {
  position: sticky; left: 0; z-index: 1;
  background: var(--hltv-card-bg);
}
.sb-table tbody tr:nth-child(even) td:first-child { background: linear-gradient(var(--hltv-hover), var(--hltv-hover)) var(--hltv-card-bg); }
.sb-table td.sb-player { max-width: 180px; overflow: hidden; text-overflow: ellipsis; }
.sb-table td[data-col="weapon"] { font-weight: 600; }
.sb-table .sb-adv { display: none; }
.sb-table.show-adv .sb-adv { display: table-cell; }
/* a narrow panel: the secondary columns go, the weapon and its gear stay in view */
.sb-table.sb-compact .sb-opt { display: none; }
.sb-table tr.team-head > th { height: auto; padding-top: var(--hltv-space-2); padding-bottom: 0; border-top: 1px solid var(--hltv-border); border-bottom: 0; color: var(--hltv-fg); font-size: var(--hltv-font-size-body); }
.sb-table tbody:first-of-type tr.team-head > th { border-top: 0; }
.sb-table .sb-team-name { font-weight: 600; }
.sb-table .sb-alive { color: var(--hltv-fg-muted-strong); }
.sb-table .sb-score { font-family: var(--hltv-mono); font-size: var(--hltv-font-size-section); font-weight: 600; color: var(--hltv-fg); }
.side-badge { display: inline-block; padding: 0 6px; border: 1px solid var(--hltv-border); border-radius: 3px; font-size: var(--hltv-font-size-aux); font-weight: 600; line-height: 16px; vertical-align: middle; white-space: nowrap; }
.side-ct { border-color: var(--hltv-info); }
.side-t { border-color: var(--hltv-live); }
.rhist .rh-gap { width: 6px; padding: 0; }
.log-line { padding: 0 3px; border-left: 2px solid transparent; }
.log-line.log-kill.log-ct { border-left-color: var(--hltv-info); }
.log-line.log-kill.log-t { border-left-color: var(--hltv-live); }
.log-time { color: var(--hltv-fg-muted); }
.log-k { font-weight: 600; }
.log-a, .log-w { color: var(--hltv-fg-muted-strong); }
.log-f i { font-style: normal; font-weight: 600; color: var(--hltv-live-text); }
.log-sep { font-weight: 600; color: var(--hltv-fg-muted-strong); }
.log-bomb { font-weight: 600; }
.log-suicide, .log-sys { color: var(--hltv-fg-muted-strong); }
.log-legend { margin: 0; }
.veto-list { margin: var(--hltv-space-2) 0 0; padding-left: 22px; }
.veto-list li { padding: 2px 0; }
.sim-steps { margin: 0; padding: 0; list-style: none; }
.sim-steps li { display: flex; justify-content: space-between; gap: var(--hltv-space-3); padding: 3px 0; }
.sim-steps li > span:first-child { min-width: 0; }
.sim-chance { flex: none; }
.sim-alt .meta { margin-top: var(--hltv-space-2); }
.chance-list { margin-top: var(--hltv-space-1); }
.chance-row { display: grid; grid-template-columns: minmax(56px, auto) minmax(40px, 1fr) auto; align-items: center; gap: var(--hltv-space-3); padding: 3px 0; }
.chance-map { min-width: 0; }
.chance-bar { display: block; height: 6px; border-radius: 3px; background: color-mix(in srgb, var(--hltv-fg) 12%, transparent); overflow: hidden; }
.chance-bar i { display: block; height: 100%; background: var(--hltv-info); }
.poll { margin-top: var(--hltv-space-2); }
.poll-row { display: flex; justify-content: space-between; gap: var(--hltv-space-3); }
.poll-bar { display: flex; height: 8px; margin: var(--hltv-space-1) 0; border-radius: 4px; overflow: hidden; background: color-mix(in srgb, var(--hltv-fg) 12%, transparent); }
.poll-bar i { display: block; height: 100%; }
.poll-bar .t1 { background: var(--hltv-info); }
.poll-bar .t2 { background: var(--hltv-live); }
.ms-panel { margin-top: var(--hltv-space-2); }
.stats-eco { margin-left: var(--hltv-space-3); }
.lineups { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: var(--hltv-space-3); margin-top: var(--hltv-space-2); }
.lineup ul { margin: var(--hltv-space-1) 0 0; padding-left: 18px; }
.lineup li { overflow-wrap: anywhere; }
.sub-team { margin-top: var(--hltv-space-3); }
.h2h-sum { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--hltv-space-2) var(--hltv-space-3); margin-top: var(--hltv-space-2); }
.h2h-side { min-width: 0; overflow-wrap: anywhere; }
.h2h-ot { color: var(--hltv-fg-muted); flex: none; }
`;

export type { StatsTable, StatRow };
