import { engine } from './engine';
import { ScoreFrame, LogItem } from './types';

const SCOREBOT_URL = 'https://scorebot-lb.hltv.org';

/**
 * A connected socket counts as stale once not a single packet (ping included)
 * came through for this long: engine.io pings about every 25s, so a longer
 * silence means the stream is stuck, not merely quiet.
 */
const STALE_AFTER_MS = 45000;
/**
 * A long-poll only returns when the server has a packet, and between maps the
 * only packet is the ping (pingInterval after the previous one). The poll is
 * given pingInterval plus a margin, never under 35s, so a quiet match is not
 * mistaken for a dead stream.
 */
const MIN_POLL_TIMEOUT_MS = 35000;
const POLL_TIMEOUT_MARGIN_MS = 10000;
const MIN_BACKOFF_MS = 2000;
const MAX_BACKOFF_MS = 30000;

export interface ScorebotResponse {
  status: number;
  body: string;
}

/**
 * One HTTP round trip of the polling transport. Production uses the browser
 * engine (page-context fetch carries Cloudflare clearance); tests script a
 * fake server through the same signature.
 */
export type ScorebotTransport = (
  url: string,
  init?: { method?: string; body?: string },
  timeoutMs?: number,
) => Promise<ScorebotResponse>;

export const defaultScorebotTransport: ScorebotTransport = (url, init, timeoutMs) =>
  engine.contextFetch(url, init, timeoutMs);

export type LiveConnectionState = 'connecting' | 'live' | 'reconnecting' | 'stale' | 'disconnected';

export interface LiveConnectionStatus {
  state: LiveConnectionState;
  /** epoch ms of the last poll that carried socket.io events, null before the first one */
  updatedAt: number | null;
  /** connection attempts failed in a row since the stream was last live */
  retries: number;
}

export interface ScorebotListener {
  onScore?: (frame: ScoreFrame) => void;
  onLog?: (items: LogItem[], reset: boolean) => void;
  onPlayerState?: (state: unknown) => void;
  /**
   * Connection changes while subscribed (never called once close()/dispose()
   * resolved). The switch to "live" comes before the packets that caused it.
   */
  onStatus?: (status: LiveConnectionStatus) => void;
}

interface RawEvent {
  name: string;
  payload: unknown;
}

/**
 * State of one socket loop. Every async continuation re-checks that its
 * connection is still the current one before touching state or listeners, so
 * a stopped session stays silent whenever its last request settles. `closed`
 * is what stop() resolves to wake the loop out of a hung request.
 */
interface Connection {
  sid: string | null;
  /** pingInterval announced by the handshake, 0 when absent */
  pingInterval: number;
  /** the server has been told the id list of this sid */
  synced: boolean;
  state: LiveConnectionState;
  retries: number;
  /** retries as of the last status sent to the listeners */
  reportedRetries: number;
  updatedAt: number | null;
  staleTimer: ReturnType<typeof setTimeout> | null;
  closed: Promise<void>;
  resolveClosed: () => void;
  /** resolves once the loop has fully unwound */
  done: Promise<void>;
  resolveDone: () => void;
}

/**
 * Shared packet plumbing for one socket.io polling session: a minimal
 * Engine.IO v4 + Socket.IO client speaking the polling transport over an
 * injected transport (in production the browser engine, whose page-context
 * fetch carries Cloudflare clearance).
 *
 * Wire protocol (observed on hltv.org):
 *   GET  /socket.io/?EIO=4&transport=polling&t=x      -> 0{"sid":...}
 *   POST /socket.io/?...&sid=<sid>  body "40"          -> 40{"sid":...}
 *   POST body 42["readyForScores","{\"token\":\"\",\"listIds\":[..]}"]
 *   POST body 42["readyForMatch","{\"token\":\"<match token>\",\"listId\":\"<id>\"}"]
 *   GET  long-poll -> engine.io packets (\x1e-separated); "2" means ping -> POST "3"
 */
abstract class PollingSession {
  /** non-null exactly while a socket loop runs; its identity is the generation token */
  private conn: Connection | null = null;
  /** serial write queue: engine.io never has two POSTs in flight on one sid */
  private posts: Promise<unknown> = Promise.resolve();

  protected constructor(protected transport: ScorebotTransport, private readonly origin = SCOREBOT_URL) {}

  protected isCurrent(c: Connection): boolean {
    return this.conn === c;
  }

  /** The running connection, null while stopped. */
  protected get current(): Connection | null {
    return this.conn;
  }

  protected start(): void {
    if (this.conn) {
      return;
    }
    const c = newConnection();
    this.conn = c;
    void this.loop(c);
  }

  /**
   * Drop the current socket without waiting for its requests: the loop wakes
   * up at once and this resolves once it has unwound, so nothing can reach a
   * listener after the returned promise settles.
   */
  protected async stop(): Promise<void> {
    const c = this.conn;
    if (!c) {
      return;
    }
    this.conn = null;
    this.clearStaleTimer(c);
    c.resolveClosed();
    await c.done;
  }

  protected status(): LiveConnectionStatus {
    const c = this.conn;
    return c
      ? { state: c.state, updatedAt: c.updatedAt, retries: c.retries }
      : { state: 'disconnected', updatedAt: null, retries: 0 };
  }

  /** Listener callbacks are consumer code: one that throws must not break the stream for the others. */
  protected deliver(callback: () => void): void {
    try {
      callback();
    } catch (e) {
      console.error('[hltv] scorebot listener failed', e);
    }
  }

  /** The subscription this socket has to announce after its handshake. */
  protected abstract subscribe(c: Connection): Promise<void>;

  /** One parsed socket.io event of a current connection. */
  protected abstract onEvent(name: string, payload: unknown): void;

  protected abstract emitStatus(status: LiveConnectionStatus): void;

  private async loop(c: Connection): Promise<void> {
    let backoff = MIN_BACKOFF_MS;
    try {
      while (this.isCurrent(c)) {
        try {
          if (!c.sid) {
            await this.open(c);
            if (!this.isCurrent(c)) {
              return;
            }
            this.armStaleTimer(c);
          }
          const packets = splitPackets(await this.wait(this.poll(c), c));
          if (!this.isCurrent(c)) {
            return;
          }
          backoff = MIN_BACKOFF_MS;
          // "live" is announced before the packets go out, so a listener only
          // ever receives data while the state is already live
          this.received(c, packets);
          for (const packet of packets) {
            await this.handlePacket(packet, c);
          }
        } catch {
          if (!this.isCurrent(c)) {
            return;
          }
          c.retries++;
          c.sid = null;
          c.synced = false;
          this.clearStaleTimer(c);
          this.setStatus(c, 'reconnecting');
          await this.pause(backoff, c);
          backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
        }
      }
    } finally {
      // only an internal error can end the loop while it is still current;
      // then stop pretending the socket is up
      this.clearStaleTimer(c);
      if (this.conn === c) {
        this.conn = null;
      }
      c.resolveDone();
    }
  }

  /** Handshake, namespace connect, then the class-specific subscription. */
  private async open(c: Connection): Promise<void> {
    const hello = await this.wait(this.handshake(c), c);
    if (!this.isCurrent(c)) {
      return;
    }
    c.sid = hello?.sid ?? null;
    c.pingInterval = typeof hello?.pingInterval === 'number' ? hello.pingInterval : 0;
    await this.wait(this.post('40', c), c);
    if (!this.isCurrent(c)) {
      return;
    }
    await this.wait(this.subscribe(c), c);
    if (this.isCurrent(c)) {
      c.synced = true;
    }
  }

  /** A poll came back: its data is dated, the stale countdown starts over, and the stream is live again. */
  private received(c: Connection, packets: string[]): void {
    if (packets.some((packet) => packet.startsWith('42'))) {
      c.updatedAt = Date.now();
    }
    this.armStaleTimer(c);
    if (c.state !== 'live') {
      c.retries = 0;
      this.setStatus(c, 'live');
    }
  }

  private armStaleTimer(c: Connection): void {
    this.clearStaleTimer(c);
    // fires 1ms past the limit, so "silent for more than 45s" is strictly true when it does
    c.staleTimer = setTimeout(() => {
      c.staleTimer = null;
      if (this.isCurrent(c)) {
        this.setStatus(c, 'stale');
      }
    }, STALE_AFTER_MS + 1);
  }

  private clearStaleTimer(c: Connection): void {
    if (c.staleTimer !== null) {
      clearTimeout(c.staleTimer);
      c.staleTimer = null;
    }
  }

  private setStatus(c: Connection, state: LiveConnectionState): void {
    // a rising retry count is news too ("attempt 3…"); a moving updatedAt is not
    if (c.state === state && c.reportedRetries === c.retries) {
      return;
    }
    c.state = state;
    c.reportedRetries = c.retries;
    this.emitStatus({ state, updatedAt: c.updatedAt, retries: c.retries });
  }

  /** Await a loop step, but give up the moment the socket is stopped so a hung request never delays close(). */
  private wait<T>(step: Promise<T>, c: Connection): Promise<T> {
    return Promise.race([step, c.closed.then(() => Promise.reject(new Error('scorebot closed')))]);
  }

  /** Hold the next attempt back, unless the socket is stopped meanwhile. */
  private async pause(ms: number, c: Connection): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sleep = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    });
    try {
      await Promise.race([sleep, c.closed]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async handshake(c: Connection): Promise<{ sid: string; pingInterval?: number } | undefined> {
    const body = await this.request(c, this.socketUrl(), undefined, 15000);
    if (!body.startsWith('0')) {
      throw new Error('scorebot handshake failed');
    }
    return JSON.parse(body.slice(1)) as { sid: string; pingInterval?: number };
  }

  /**
   * Queue a write on the socket. It waits its turn behind earlier writes and
   * is dropped without a request if the socket died while it waited.
   */
  protected post(body: string, c: Connection): Promise<void> {
    const sid = c.sid;
    const run = this.posts.then(async () => {
      if (!sid || !this.isCurrent(c) || c.sid !== sid) {
        throw new Error('scorebot not connected');
      }
      await this.request(c, this.socketUrl(sid), { method: 'POST', body }, 15000);
    });
    this.posts = run.catch(() => undefined);
    return run;
  }

  /** engine.io sends a ping after pingInterval without data, so a healthy long-poll returns well within this window */
  private poll(c: Connection): Promise<string> {
    if (!c.sid) {
      return Promise.reject(new Error('scorebot not connected'));
    }
    return this.request(c, this.socketUrl(c.sid), undefined, Math.max(MIN_POLL_TIMEOUT_MS, c.pingInterval + POLL_TIMEOUT_MARGIN_MS));
  }

  private socketUrl(sid?: string): string {
    const base = `${this.origin}/socket.io/?EIO=4&transport=polling&t=${Date.now()}`;
    return sid ? `${base}&sid=${encodeURIComponent(sid)}` : base;
  }

  /**
   * One request on the socket. Any failure invalidates the sid at once, so
   * writes still queued behind it are dropped and the loop re-handshakes
   * instead of polling a socket the server has forgotten.
   */
  private async request(c: Connection, url: string, init: { method?: string; body?: string } | undefined, timeoutMs: number): Promise<string> {
    try {
      const r = await this.transport(url, init, timeoutMs);
      if (r.status !== 200) {
        throw new Error(`scorebot request failed: ${r.status}`);
      }
      return r.body;
    } catch (e) {
      c.sid = null;
      c.synced = false;
      throw e;
    }
  }

  private async handlePacket(packet: string, c: Connection): Promise<void> {
    if (!this.isCurrent(c)) {
      return;
    }
    if (packet === '2') {
      // a failed pong only costs the socket: the batch it belongs to is still delivered
      await this.wait(this.post('3', c), c).catch(() => undefined);
      return;
    }
    if (!packet.startsWith('42')) {
      return;
    }
    const ev = parseSocketIoEvent(packet);
    if (ev) {
      this.onEvent(ev.name, ev.payload);
    }
  }
}

/** Scores-only shared client: many match ids, no log stream (tree views). */
export class ScorebotClient extends PollingSession {
  private scoreIds = new Set<number>();
  private listeners = new Map<number, Set<ScorebotListener>>();
  private latestScores = new Map<number, { frame: ScoreFrame; at: number }>();
  /** a readyForScores post waiting for its task tick */
  private resubscribeTick: ReturnType<typeof setImmediate> | null = null;

  public constructor(transport: ScorebotTransport) {
    super(transport);
  }

  /** Test seam for the singleton: route it away from the engine before anything subscribes. */
  public setTransport(transport: ScorebotTransport): void {
    this.transport = transport;
  }

  public getLatestScore(matchId: number): ScoreFrame | undefined {
    return this.latestScores.get(matchId)?.frame;
  }

  /** When the last score frame of a match arrived, null if none ever did. */
  public latestUpdateAt(matchId: number): number | null {
    return this.latestScores.get(matchId)?.at ?? null;
  }

  public connectionState(): LiveConnectionState {
    return this.status().state;
  }

  public connectionStatus(): LiveConnectionStatus {
    return this.status();
  }

  /** Ids currently requested from the server. */
  public subscribedMatchIds(): number[] {
    return [...this.scoreIds];
  }

  public subscribeScores(matchId: number, listener: ScorebotListener): void {
    let set = this.listeners.get(matchId);
    if (!set) {
      set = new Set();
      this.listeners.set(matchId, set);
    }
    set.add(listener);
    if (!this.scoreIds.has(matchId)) {
      this.scoreIds.add(matchId);
      if (this.current) {
        this.idsChanged();
      } else {
        this.start();
      }
    }
  }

  public unsubscribe(matchId: number, listener: ScorebotListener): void {
    const set = this.listeners.get(matchId);
    if (!set) {
      return;
    }
    set.delete(listener);
    if (set.size === 0) {
      this.listeners.delete(matchId);
      if (this.scoreIds.delete(matchId)) {
        this.idsChanged();
      }
    }
  }

  /** Drop every id this listener holds (a view being disposed). */
  public unsubscribeAll(listener: ScorebotListener): void {
    for (const matchId of this.subscribedMatchIds()) {
      this.unsubscribe(matchId, listener);
    }
  }

  /** Release everything (extension deactivation); resolves once no callback can follow. */
  public dispose(): Promise<void> {
    this.listeners.clear();
    this.scoreIds.clear();
    this.latestScores.clear();
    return this.stop();
  }

  /**
   * The id set changed: the socket is dropped when nothing is left, otherwise
   * the server hears about it once per task tick whatever the number of changes.
   */
  private idsChanged(): void {
    if (this.scoreIds.size === 0) {
      void this.stop();
      return;
    }
    const c = this.current;
    // not synced yet: the handshake in progress announces the full list by itself
    if (!c || !c.synced || this.resubscribeTick) {
      return;
    }
    this.resubscribeTick = setImmediate(() => {
      this.resubscribeTick = null;
      if (this.isCurrent(c) && c.synced) {
        void this.post(readyForScores([...this.scoreIds]), c).catch(() => undefined);
      }
    });
  }

  protected subscribe(c: Connection): Promise<void> {
    return this.post(readyForScores([...this.scoreIds]), c);
  }

  protected onEvent(name: string, payload: unknown): void {
    if (name !== 'score') {
      return;
    }
    const frame = payload as ScoreFrame;
    if (typeof frame?.listId !== 'number') {
      return;
    }
    this.latestScores.set(frame.listId, { frame, at: Date.now() });
    for (const l of this.listeners.get(frame.listId) ?? []) {
      this.deliver(() => l.onScore?.(frame));
    }
  }

  protected emitStatus(status: LiveConnectionStatus): void {
    const seen = new Set<ScorebotListener>();
    for (const set of this.listeners.values()) {
      for (const l of set) {
        if (!seen.has(l)) {
          seen.add(l);
          this.deliver(() => l.onStatus?.(status));
        }
      }
    }
  }
}

interface MatchSubscription {
  id: number;
  url?: string;
  token?: string | null;
}

/**
 * Dedicated session per open match detail page: its own socket, subscribed to
 * exactly one match (readyForScores + readyForMatch). Log and player-state
 * events therefore cannot leak between simultaneously open match pages.
 */
export class ScorebotMatchSession extends PollingSession {
  private freshSession = false;
  private recentLog: LogItem[] = [];

  public constructor(
    private match: MatchSubscription,
    private listener: ScorebotListener,
    transport: ScorebotTransport = defaultScorebotTransport,
  ) {
    super(transport, matchScorebotOrigin(match.url));
    this.start();
  }

  /** Backlog received so far (used when the panel needs a re-render). */
  public getRecentLog(): LogItem[] {
    return this.recentLog;
  }

  public connectionState(): LiveConnectionState {
    return this.status().state;
  }

  public connectionStatus(): LiveConnectionStatus {
    return this.status();
  }

  /** When the last event of this match arrived, null if none ever did. */
  public latestUpdateAt(): number | null {
    return this.status().updatedAt;
  }

  /** Stops the socket; resolves once the loop has unwound, after which no listener callback can follow. */
  public close(): Promise<void> {
    return this.stop();
  }

  protected async subscribe(c: Connection): Promise<void> {
    await this.post(readyForScores([this.match.id]), c);
    await this.post(eventPacket('readyForMatch', { token: this.match.token ?? '', listId: String(this.match.id) }), c);
    // the next log batch is the backlog replay of a fresh socket, not a live increment
    this.freshSession = true;
  }

  protected onEvent(name: string, payload: unknown): void {
    if (name === 'score') {
      const frame = payload as ScoreFrame;
      if (typeof frame?.listId === 'number' && frame.listId === this.match.id) {
        this.deliver(() => this.listener.onScore?.(frame));
      }
      return;
    }
    if (name === 'log') {
      const parsed = typeof payload === 'string' ? safeJsonParse(payload) : payload;
      const items = (parsed as { log?: LogItem[] })?.log;
      if (!Array.isArray(items)) {
        return;
      }
      const reset = this.freshSession;
      this.freshSession = false;
      this.recentLog = items.slice(-400);
      this.deliver(() => this.listener.onLog?.(items, reset));
      return;
    }
    const board = name === 'scoreboard' && typeof payload === 'string' ? safeJsonParse(payload) : payload;
    if (board && typeof board === 'object' && ('TERRORIST' in board || 'CT' in board || 'ctTeamName' in board)) {
      this.deliver(() => this.listener.onPlayerState?.(board));
    }
  }

  protected emitStatus(status: LiveConnectionStatus): void {
    this.deliver(() => this.listener.onStatus?.(status));
  }
}

function newConnection(): Connection {
  let resolveClosed!: () => void;
  let resolveDone!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  return {
    sid: null,
    pingInterval: 0,
    synced: false,
    state: 'connecting',
    retries: 0,
    reportedRetries: 0,
    updatedAt: null,
    staleTimer: null,
    closed,
    resolveClosed,
    done,
    resolveDone,
  };
}

function matchScorebotOrigin(url?: string): string {
  if (url) {
    try {
      const endpoint = new URL(url, SCOREBOT_URL);
      // Keep the page's match token on HLTV's HTTPS endpoints.
      if (endpoint.protocol === 'https:' && endpoint.hostname.endsWith('.hltv.org')) {
        return endpoint.origin;
      }
    } catch {
      // Use the default endpoint when the match page's value is invalid.
    }
  }
  return SCOREBOT_URL;
}

function readyForScores(listIds: number[]): string {
  return eventPacket('readyForScores', { token: '', listIds });
}

function eventPacket(name: string, payload: object): string {
  return `42${JSON.stringify([name, JSON.stringify(payload)])}`;
}

function splitPackets(body: string): string[] {
  return body.split('\x1e').filter(Boolean);
}

function parseSocketIoEvent(packet: string): RawEvent | null {
  try {
    const parsed = JSON.parse(packet.slice(2)) as [string, unknown];
    if (Array.isArray(parsed) && typeof parsed[0] === 'string') {
      return { name: parsed[0], payload: parsed[1] };
    }
  } catch {
    return null;
  }
  return null;
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export const scorebot = new ScorebotClient(defaultScorebotTransport);
