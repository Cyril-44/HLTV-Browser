import { KillLogFormatter, normalizeReplay } from '../../hltv/liveLog';
import { type ScoreboardSnapshot, mapDisplayName, mergeMatchMaps, summarizeScoreboard } from '../../hltv/liveState';
import { type LiveConnectionStatus, ScorebotMatchSession } from '../../hltv/scorebot';
import type { LogItem, MatchDetail, ScoreFrame } from '../../hltv/types';
import { scoreView } from './scoreView';

/** Raw events kept for webview replay. The webview displays up to 2000 formatted lines. */
const LOG_BUFFER_MAX = 2500;

/** One rendered match's Scorebot subscription and the latest state sent to its webview. */
export class MatchLive {
  private session: ScorebotMatchSession | null = null;
  private closing: Promise<void> = Promise.resolve();
  private closed = false;
  private reconnecting = false;
  private latestFrame: ScoreFrame | null = null;
  private latestBoard: ScoreboardSnapshot | null = null;
  private boardSig = '';
  private roundSeq = 0;
  private killLog = new KillLogFormatter();
  private logItems: LogItem[] = [];

  public constructor(
    private readonly detail: MatchDetail,
    private readonly generation: number,
    private readonly send: (message: Record<string, unknown>) => void,
  ) {
    this.connect();
  }

  public async reconnect(): Promise<void> {
    if (this.closed || this.reconnecting || !this.detail.scorebot) {
      return;
    }
    this.reconnecting = true;
    try {
      await this.closeSession();
      if (!this.closed) {
        this.connect();
      }
    } finally {
      this.reconnecting = false;
    }
  }

  public close(): Promise<void> {
    this.closed = true;
    return this.closeSession();
  }

  /** Resend anything that arrived before the webview's message listener was ready. */
  public sendSnapshot(): void {
    const status = this.session?.connectionStatus() ?? { state: 'disconnected' as const, updatedAt: null, retries: 0 };
    this.postStatus(status);
    this.postScore();
    if (this.latestBoard) {
      this.post({ type: 'scoreboard', board: this.latestBoard, at: Date.now() });
    }
    if (this.logItems.length) {
      // The fresh formatter takes over so later batches can update replayed kills.
      const replay = new KillLogFormatter();
      const lines = replay.format([...this.logItems], 0);
      this.killLog = replay;
      this.post({ type: 'log', lines, reset: true, bombPlanted: false, roundEnded: false, roundStarted: false });
    }
  }

  private connect(): void {
    const { scorebot, scorebotToken } = this.detail;
    if (scorebot) {
      this.session = new ScorebotMatchSession({ ...scorebot, token: scorebotToken }, {
        onScore: (frame) => {
          this.latestFrame = frame;
          this.postScore();
        },
        onLog: (items, reset) => this.postLog(items, reset),
        onPlayerState: (state) => this.postBoard(state),
        onStatus: (status) => this.postStatus(status),
      });
    }
  }

  private closeSession(): Promise<void> {
    if (this.session) {
      this.closing = this.session.close();
      this.session = null;
    }
    return this.closing;
  }

  private post(message: Record<string, unknown>): void {
    if (!this.closed) {
      this.send({ ...message, generation: this.generation });
    }
  }

  private postStatus({ state, updatedAt, retries }: LiveConnectionStatus): void {
    this.post({ type: 'status', state, updatedAt, retries });
  }

  private postLog(items: LogItem[], reset: boolean): void {
    const list = reset ? normalizeReplay(items) : items;
    if (reset) {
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
    const lines = this.killLog.format(list, this.roundSeq);
    // An assist can update a kill from an older round. Keep the current round counter.
    const lastEvent = [...lines].reverse().find((line) => line.type !== 'assist-merged');
    if (lastEvent?.round !== undefined) {
      this.roundSeq = lastEvent.round;
    }
    // Only new events drive the round clock.
    this.post({
      type: 'log',
      lines,
      reset,
      bombPlanted: !reset && list.some((i) => 'BombPlanted' in i),
      roundEnded: !reset && list.some((i) => 'RoundEnd' in i),
      roundStarted: !reset && list.some((i) => /roundstart/i.test(String(Object.keys(i)[0] ?? ''))),
    });
  }

  private postBoard(raw: unknown): void {
    const board = summarizeScoreboard(raw);
    if (!board) {
      return;
    }
    this.latestBoard = board;
    this.post({ type: 'scoreboard', board, at: Date.now() });
    // Recompute the score when the map, sides, score or round changes.
    const sig = [board.mapName, board.teams.ct.id, board.teams.ct.score, board.teams.t.id, board.teams.t.score, board.round, board.roundState].join('|');
    if (sig !== this.boardSig) {
      this.boardSig = sig;
      this.postScore();
    }
  }

  private postScore(): void {
    const state = mergeMatchMaps(this.detail, this.effectiveFrame(), { scoreboard: this.latestBoard }, Date.now());
    this.post({
      type: 'score',
      matchId: this.detail.id,
      seriesScore1: state.seriesScore1,
      seriesScore2: state.seriesScore2,
      maps: state.maps,
      currentMap: state.currentMap,
      phase: state.phase,
      updatedAt: state.updatedAt,
      view: scoreView(this.detail, state),
    });
  }

  /** Overlay the scoreboard when it has counted more rounds or knows about a new map. */
  private effectiveFrame(): ScoreFrame | null {
    const frame = this.latestFrame;
    const board = this.latestBoard;
    if (!board || board.mapName.trim() === '' || board.teams.ct.id === null || board.teams.t.id === null) {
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
    const named = this.detail.maps.findIndex((m) => sameMapName(m.name, board.mapName)) + 1;
    const last = Math.max(0, ...Object.keys(mapScores).map(Number));
    mapScores[String(named > last ? named : last + 1)] = { map: board.mapName, mapOver: false, scores, firstHalf: null, secondHalf: null };
    return { listId: this.detail.id, wins: {}, forcedLive: false, ...frame, mapScores };
  }
}

function sameMapName(a: string, b: string): boolean {
  const name = mapDisplayName(a).toLowerCase();
  return name !== '' && name === mapDisplayName(b).toLowerCase();
}
