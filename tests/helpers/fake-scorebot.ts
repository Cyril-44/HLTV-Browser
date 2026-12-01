/**
 * Scripted stand-in for the scorebot server (engine.io v4 polling transport
 * carrying socket.io events), handed to the code under test as an injected
 * ScorebotTransport.
 *
 * SYNTHETIC: nothing here was captured from the wire. The server only speaks
 * the format documented in src/hltv/scorebot.ts, src/hltv/types.ts and
 * docs/research-notes.md, and every packet a test pushes is invented by that
 * test.
 *
 * Handshakes and POSTs answer at once; long-polls stay pending until the test
 * pushes packets into them or drops the sid, like the real server does.
 */
import { TestContext } from 'node:test';
import { ScorebotResponse, ScorebotTransport } from '../../src/hltv/scorebot';
import { LogItem, ScoreFrame } from '../../src/hltv/types';

export interface FakeRequest {
  kind: 'handshake' | 'post' | 'poll';
  url: string;
  sid: string | null;
  /** request body, null for GETs */
  body: string | null;
  /** transport timeout the client asked for */
  timeoutMs: number;
  /** Date.now() when the request reached the server */
  at: number;
}

export class FakeScorebot {
  /** every request in arrival order */
  readonly requests: FakeRequest[] = [];
  /** sid of the latest successful handshake */
  latestSid: string | null = null;
  /** status every handshake answers with; 0 (default) means a fresh sid */
  handshakeStatus = 0;
  /** pingInterval announced by the handshake (the real server says 25000), null to announce none */
  pingInterval: number | null = 25000;
  /** while true, handshakes stay pending until releaseHandshakes() */
  holdHandshakes = false;
  /** while true, POSTs stay pending until releasePosts() */
  holdPosts = false;

  private sidCount = 0;
  private known = new Set<string>();
  private held = new Map<string, (r: ScorebotResponse) => void>();
  private backlog = new Map<string, string[]>();
  private heldHandshakes: ((r: ScorebotResponse) => void)[] = [];
  private heldPosts: ((r: ScorebotResponse) => void)[] = [];

  readonly transport: ScorebotTransport = (url, init, timeoutMs) => this.receive(url, init, timeoutMs);

  /** POST bodies so far, in order. */
  bodies(): string[] {
    return this.requests.filter((r) => r.kind === 'post').map((r) => r.body!);
  }

  /** Deliver packets to the long-poll of a sid (queued if it is not polling yet; none = empty poll). */
  push(sid: string, ...packets: string[]): void {
    const held = this.held.get(sid);
    if (held) {
      this.held.delete(sid);
      held({ status: 200, body: packets.join('\x1e') });
      return;
    }
    this.backlog.set(sid, [...(this.backlog.get(sid) ?? []), ...packets]);
  }

  /** The server forgot a sid: its pending poll fails and later polls on it are rejected until a new handshake. */
  drop(sid: string): void {
    this.known.delete(sid);
    this.backlog.delete(sid);
    const held = this.held.get(sid);
    this.held.delete(sid);
    held?.({ status: 400, body: '1' });
  }

  /** Let every handshake held so far through. */
  releaseHandshakes(): void {
    this.holdHandshakes = false;
    for (const release of this.heldHandshakes.splice(0)) {
      release(this.handshakeReply());
    }
  }

  /** Let every POST held so far through. */
  releasePosts(): void {
    this.holdPosts = false;
    for (const release of this.heldPosts.splice(0)) {
      release({ status: 200, body: '' });
    }
  }

  pendingPoll(sid: string): boolean {
    return this.held.has(sid);
  }

  private async receive(url: string, init: { method?: string; body?: string } | undefined, timeoutMs?: number): Promise<ScorebotResponse> {
    const sid = new URL(url).searchParams.get('sid');
    const method = init?.method ?? 'GET';
    const kind: FakeRequest['kind'] = sid === null ? 'handshake' : method === 'POST' ? 'post' : 'poll';
    this.requests.push({ kind, url, sid, body: init?.body ?? null, timeoutMs: timeoutMs ?? -1, at: Date.now() });
    if (kind === 'handshake') {
      if (this.holdHandshakes) {
        return new Promise((resolve) => this.heldHandshakes.push(resolve));
      }
      return this.handshakeReply();
    }
    if (kind === 'post') {
      if (this.holdPosts) {
        return new Promise((resolve) => this.heldPosts.push(resolve));
      }
      return { status: 200, body: '' };
    }
    return this.poll(sid!);
  }

  private handshakeReply(): ScorebotResponse {
    if (this.handshakeStatus) {
      return { status: this.handshakeStatus, body: '' };
    }
    const sid = `sid-${++this.sidCount}`;
    this.known.add(sid);
    this.latestSid = sid;
    const extra = this.pingInterval === null ? '' : `,"pingInterval":${this.pingInterval}`;
    return { status: 200, body: `0{"sid":"${sid}"${extra}}` };
  }

  private poll(sid: string): Promise<ScorebotResponse> {
    if (!this.known.has(sid)) {
      return Promise.resolve({ status: 400, body: '1' });
    }
    const queued = this.backlog.get(sid);
    if (queued?.length) {
      this.backlog.delete(sid);
      return Promise.resolve({ status: 200, body: queued.join('\x1e') });
    }
    return new Promise((resolve) => this.held.set(sid, resolve));
  }
}

/**
 * Let the code under test run out of pending work: the fake transport never
 * uses timers, so two loop turns drain every microtask chain, including the
 * ones started by setImmediate callbacks (coalesced resubscribes).
 */
export async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

export const START = 1_700_000_000_000;

/** Fixed clock for one test: Date.now() and setTimeout only move on mock.timers.tick(). */
export function fixedClock(t: TestContext): void {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
}

/** The exact readyForScores body for a list of ids — format pinned by hand. */
export const readyFor = (...listIds: number[]): string => `42["readyForScores","{\\"token\\":\\"\\",\\"listIds\\":[${listIds.join(',')}]}"]`;

/** The exact readyForMatch body for one id — format pinned by hand. */
export const readyForMatch = (listId: number, token = ''): string => `42["readyForMatch","{\\"token\\":\\"${token}\\",\\"listId\\":\\"${listId}\\"}"]`;

/** SYNTHETIC ScoreFrame (src/hltv/types.ts); team ids and map are invented. */
export function scoreFrame(listId: number, rounds: number): ScoreFrame {
  return {
    listId,
    wins: { '9001': 0, '9002': 0 },
    mapScores: {
      '1': { map: 'de_mirage', mapOver: false, scores: { '9001': rounds, '9002': 3 }, firstHalf: null, secondHalf: null },
    },
    forcedLive: false,
  };
}

/** SYNTHETIC score event: the payload is an object. */
export const scorePacket = (listId: number, rounds: number): string => `42["score",${JSON.stringify(scoreFrame(listId, rounds))}]`;

/** SYNTHETIC log event: the payload is a JSON *string* inside the event array. */
export const logPacket = (...log: LogItem[]): string => `42["log",${JSON.stringify(JSON.stringify({ log }))}]`;

/** SYNTHETIC player-level state, recognised by its TERRORIST/CT arrays (the wire calls it "scoreboard"). */
export const statePacket = '42["scoreboard",{"CT":[{"nick":"synthetic"}]}]';
