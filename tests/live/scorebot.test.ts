/**
 * LIVE-04 — scorebot subscription lifecycle and races, entirely offline: the
 * clients talk to a scripted FakeScorebot through an injected transport and
 * the clock is fixed (Date.now()/setTimeout only move on mock.timers.tick()).
 *
 * Every id, team, frame and log item below is SYNTHETIC: shaped after the wire
 * types in src/hltv/types.ts and the packets seen in the polling traffic
 * (connect ack, noop, score object, log as a JSON string), never captured.
 * The one exception is the REPLAY test, which plays a real capture.
 */
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { LiveConnectionStatus, ScorebotClient, ScorebotListener, ScorebotMatchSession, ScorebotTransport } from '../../src/hltv/scorebot';
import { LogItem, ScoreFrame } from '../../src/hltv/types';
import { FakeScorebot, START, fixedClock, flush, logPacket, readyFor, readyForMatch, scorePacket, statePacket } from '../helpers/fake-scorebot';

const POLLING = 'https://scorebot-lb.hltv.org/socket.io/?EIO=4&transport=polling';

function last<T>(items: T[]): T {
  return items[items.length - 1];
}

/** A listener that records every callback in arrival order. */
function recorder(): { listener: ScorebotListener; got: string[] } {
  const got: string[] = [];
  return {
    got,
    listener: {
      onScore: (frame) => got.push(`score ${frame.listId}:${frame.mapScores['1'].scores['9001']}`),
      onLog: (items, reset) => got.push(`log n=${items.length} reset=${reset}`),
      onPlayerState: () => got.push('state'),
    },
  };
}

test('1. handshake → 40 → exactly one readyForScores, in the documented wire format', async (t) => {
  fixedClock(t);
  const server = new FakeScorebot();
  const statuses: LiveConnectionStatus[] = [];
  const client = new ScorebotClient(server.transport);
  try {
    client.subscribeScores(777, { onStatus: (s) => statuses.push(s) });
    client.subscribeScores(778, {});
    assert.equal(client.connectionState(), 'connecting');
    assert.deepEqual(client.connectionStatus(), { state: 'connecting', updatedAt: null, retries: 0 });
    await flush();
    const [handshake, connect, subscribe, poll] = server.requests;
    assert.equal(server.requests.length, 4, 'handshake, connect, one subscription, then the poll');
    assert.equal(handshake.kind, 'handshake');
    assert.equal(handshake.url, `${POLLING}&t=${START}`);
    assert.equal(handshake.timeoutMs, 15000);
    assert.equal(connect.kind, 'post');
    assert.equal(connect.body, '40');
    assert.equal(connect.url, `${POLLING}&t=${START}&sid=sid-1`);
    assert.equal(connect.timeoutMs, 15000);
    assert.equal(subscribe.kind, 'post');
    assert.equal(subscribe.body, '42["readyForScores","{\\"token\\":\\"\\",\\"listIds\\":[777,778]}"]');
    assert.equal(poll.kind, 'poll');
    assert.equal(poll.url, `${POLLING}&t=${START}&sid=sid-1`);
    assert.equal(poll.timeoutMs, 35000, 'pingInterval (25s) plus a margin: a quiet map is not a dead stream');
    assert.equal(client.connectionState(), 'connecting', 'nothing has flowed yet');

    // like the real server: the namespace connect ack and a noop, then a score
    server.push('sid-1', '40{"sid":"sid-1"}', '6', scorePacket(777, 7));
    await flush();
    assert.deepEqual(last(statuses), { state: 'live', updatedAt: START, retries: 0 });
    assert.equal(client.connectionState(), 'live');
    assert.equal(client.getLatestScore(777)?.mapScores['1'].scores['9001'], 7);
    assert.equal(client.getLatestScore(778), undefined);
    assert.deepEqual([client.latestUpdateAt(777), client.latestUpdateAt(778)], [START, null]);
    assert.equal(server.pendingPoll('sid-1'), true, 'polling goes on');
  } finally {
    await client.dispose();
  }
});

test('2. three quick subscribes in one task tick → exactly ONE readyForScores listing all of them', async (t) => {
  fixedClock(t);
  const server = new FakeScorebot();
  const client = new ScorebotClient(server.transport);
  try {
    client.subscribeScores(1, {});
    await flush();
    assert.deepEqual(server.bodies(), ['40', readyFor(1)]);

    client.subscribeScores(2, {});
    client.subscribeScores(3, {});
    client.subscribeScores(4, {});
    for (let i = 0; i < 50; i++) {
      await Promise.resolve(); // microtasks only: the coalescing tick has not run yet
    }
    assert.deepEqual(server.bodies(), ['40', readyFor(1)]);
    await flush();
    assert.deepEqual(server.bodies(), ['40', readyFor(1), readyFor(1, 2, 3, 4)]);
    assert.deepEqual(server.requests.filter((r) => r.kind === 'poll').map((r) => r.sid), ['sid-1'], 'the long-poll was left alone');

    // a slow POST holds the next change back: never two posts in flight on one sid
    server.holdPosts = true;
    client.subscribeScores(5, {});
    await flush();
    assert.equal(server.bodies().length, 4, '40 and three readyForScores — the last one is in flight');
    client.subscribeScores(6, {});
    await flush();
    assert.equal(server.bodies().length, 4, 'queued behind the post in flight, not sent next to it');
    server.releasePosts();
    await flush();
    assert.deepEqual(server.bodies().slice(-2), [readyFor(1, 2, 3, 4, 5), readyFor(1, 2, 3, 4, 5, 6)]);
  } finally {
    await client.dispose();
  }
});

test('3. unsubscribing the last listener of an id drops it from the next readyForScores; the last id closes the socket', async (t) => {
  fixedClock(t);
  const server = new FakeScorebot();
  const client = new ScorebotClient(server.transport);
  const a: ScorebotListener = {};
  const b: ScorebotListener = {};
  try {
    client.subscribeScores(1, a);
    client.subscribeScores(2, a);
    client.subscribeScores(3, a);
    await flush();
    assert.deepEqual(server.bodies(), ['40', readyFor(1, 2, 3)]);

    client.subscribeScores(3, b);
    client.unsubscribe(3, a); // b still wants it
    await flush();
    assert.deepEqual(server.bodies(), ['40', readyFor(1, 2, 3)], 'an id another listener holds stays');
    assert.deepEqual(client.subscribedMatchIds(), [1, 2, 3]);

    client.unsubscribe(2, a);
    await flush();
    assert.deepEqual(server.bodies(), ['40', readyFor(1, 2, 3), readyFor(1, 3)]);

    client.unsubscribe(3, b);
    client.unsubscribe(1, a); // nothing left: no "empty list" POST, the socket goes
    await flush();
    assert.deepEqual(server.bodies(), ['40', readyFor(1, 2, 3), readyFor(1, 3)]);
    assert.deepEqual(client.subscribedMatchIds(), []);
    assert.equal(client.connectionState(), 'disconnected');
    const sent = server.requests.length;
    await flush();
    assert.equal(server.requests.length, sent, 'no re-poll on a closed socket');

    // back later: a fresh handshake that only knows the new id
    client.subscribeScores(5, a);
    client.subscribeScores(6, a);
    await flush();
    assert.equal(server.latestSid, 'sid-2');
    assert.deepEqual(server.bodies().slice(-2), ['40', readyFor(5, 6)]);
    client.unsubscribeAll(a);
    await flush();
    assert.deepEqual(client.subscribedMatchIds(), []);
    assert.equal(client.connectionState(), 'disconnected');
  } finally {
    await client.dispose();
  }
});

test('4. a poll error → reconnecting (retries++), live again on the next good poll, backoff capped at 30s', async (t) => {
  fixedClock(t);
  const server = new FakeScorebot();
  const statuses: LiveConnectionStatus[] = [];
  const client = new ScorebotClient(server.transport);
  try {
    client.subscribeScores(1, { onStatus: (s) => statuses.push(s) });
    await flush();
    const first = server.latestSid!;
    server.push(first, scorePacket(1, 1));
    await flush();
    assert.deepEqual(last(statuses), { state: 'live', updatedAt: START, retries: 0 });

    // the server forgot the sid: the pending long-poll fails
    server.drop(first);
    await flush();
    assert.deepEqual(last(statuses), { state: 'reconnecting', updatedAt: START, retries: 1 });
    let sent = server.requests.length;
    t.mock.timers.tick(1999);
    await flush();
    assert.equal(server.requests.length, sent, 'no retry before the 2s backoff is over');
    t.mock.timers.tick(1);
    await flush();
    assert.deepEqual(server.requests.slice(sent).map((r) => [r.kind, r.body]), [
      ['handshake', null],
      ['post', '40'],
      ['post', readyFor(1)],
      ['poll', null],
    ]);
    const second = server.latestSid!;
    assert.notEqual(second, first);
    server.push(second, scorePacket(1, 2));
    await flush();
    assert.deepEqual(last(statuses), { state: 'live', updatedAt: START + 2000, retries: 0 });

    // a run of failed handshakes: 2s, 4s, 8s, 16s, then capped at 30s
    const gaps = [2000, 4000, 8000, 16000, 30000, 30000, 30000];
    server.drop(second);
    await flush();
    sent = server.requests.length;
    let previous = START + 2000;
    for (const [i, gap] of gaps.entries()) {
      server.handshakeStatus = 503;
      t.mock.timers.tick(gap);
      await flush();
      assert.equal(server.requests.length, sent + i + 1);
      const attempt = server.requests[sent + i];
      assert.equal(attempt.kind, 'handshake', 'a failed attempt is one handshake and nothing else');
      assert.equal(attempt.at - previous, gap, `backoff before attempt ${i + 1}`);
      previous = attempt.at;
      assert.deepEqual(last(statuses), { state: 'reconnecting', updatedAt: START + 2000, retries: i + 2 });
    }
    server.handshakeStatus = 0;
    t.mock.timers.tick(30000);
    await flush();
    // a good handshake is not "live" yet: the first poll of the new socket has to answer
    assert.equal(client.connectionState(), 'reconnecting');
    server.push(server.latestSid!, scorePacket(1, 3));
    await flush();
    assert.equal(client.connectionState(), 'live');
    assert.deepEqual(last(statuses), { state: 'live', updatedAt: START + 152000, retries: 0 });
  } finally {
    await client.dispose();
  }
});

test('5. no packet for over 45s → stale; one packet → live', async (t) => {
  fixedClock(t);
  const server = new FakeScorebot();
  const statuses: LiveConnectionStatus[] = [];
  const client = new ScorebotClient(server.transport);
  try {
    client.subscribeScores(1, { onStatus: (s) => statuses.push(s) });
    await flush();
    server.push('sid-1', scorePacket(1, 1));
    await flush();
    assert.deepEqual(last(statuses), { state: 'live', updatedAt: START, retries: 0 });

    const sent = server.requests.length;
    t.mock.timers.tick(45000);
    await flush();
    assert.equal(client.connectionState(), 'live', '45s sharp is not "over 45s"');
    t.mock.timers.tick(1);
    await flush();
    assert.deepEqual(last(statuses), { state: 'stale', updatedAt: START, retries: 0 });
    assert.equal(client.latestUpdateAt(1), START, 'stale keeps the time of the last data');
    assert.equal(server.requests.length, sent, 'a stale stream is not a dropped one: nothing was re-sent');

    // a bare ping is enough to prove the stream is alive again
    server.push('sid-1', '2');
    await flush();
    assert.deepEqual(last(statuses), { state: 'live', updatedAt: START, retries: 0 });
    assert.equal(last(server.bodies()), '3', 'ping answered with pong');

    t.mock.timers.tick(45001);
    await flush();
    assert.equal(client.connectionState(), 'stale');
    server.push('sid-1', scorePacket(1, 2));
    await flush();
    assert.deepEqual(last(statuses), { state: 'live', updatedAt: START + 90002, retries: 0 });
    assert.deepEqual(statuses.map((s) => s.state), ['live', 'stale', 'live', 'stale', 'live']);
  } finally {
    await client.dispose();
  }
});

test('6. identical duplicate frames are both delivered and updatedAt only moves forward', async (t) => {
  fixedClock(t);
  const server = new FakeScorebot();
  const scores: number[] = [];
  const client = new ScorebotClient(server.transport);
  try {
    client.subscribeScores(1, { onScore: (frame) => scores.push(frame.mapScores['1'].scores['9001']) });
    await flush();
    const stamps: number[] = [];
    const seen = (): void => {
      stamps.push(client.connectionStatus().updatedAt!);
      stamps.push(client.latestUpdateAt(1)!);
    };
    server.push('sid-1', scorePacket(1, 7));
    await flush();
    seen();
    t.mock.timers.tick(1000);
    server.push('sid-1', scorePacket(1, 7)); // the very same bytes again
    await flush();
    seen();
    t.mock.timers.tick(500);
    server.push('sid-1', scorePacket(1, 7), scorePacket(1, 7)); // twice in one poll body
    await flush();
    seen();
    assert.deepEqual(scores, [7, 7, 7, 7], 'wire-level dedupe is not the client\'s job');
    assert.deepEqual(stamps, [START, START, START + 1000, START + 1000, START + 1500, START + 1500]);
  } finally {
    await client.dispose();
  }
});

test('7. close() during a pending long-poll resolves at once: no callback and no request afterwards', async (t) => {
  fixedClock(t);
  const server = new FakeScorebot();
  const a = recorder();
  const session = new ScorebotMatchSession({ id: 777 }, a.listener, server.transport);
  try {
    await flush();
    const sid = server.latestSid!;
    assert.equal(server.pendingPoll(sid), true);
    const sent = server.requests.length;
    await session.close();
    assert.equal(server.pendingPoll(sid), true, 'close() did not wait for the poll');
    assert.equal(Date.now(), START, 'nor did it wait for a timer');
    assert.equal(session.connectionState(), 'disconnected');
    // what the stuck poll eventually returns must be dropped, pong included
    server.push(sid, ['2', scorePacket(777, 9), logPacket({ RoundStart: {} }), statePacket].join('\x1e'));
    await flush();
    assert.deepEqual(a.got, []);
    assert.deepEqual(session.getRecentLog(), []);
    assert.equal(server.requests.length, sent, 'no pong, no re-poll: the server sees nothing more');
    await session.close();
  } finally {
    await session.close();
  }

  // the same guarantee when close() lands in the middle of the handshake
  server.holdHandshakes = true;
  const b = recorder();
  const second = new ScorebotMatchSession({ id: 778 }, b.listener, server.transport);
  try {
    await flush();
    const held = server.requests.length;
    await second.close();
    server.releaseHandshakes();
    await flush();
    assert.deepEqual(b.got, []);
    assert.equal(server.requests.length, held, 'no 40, no readyForScores/readyForMatch, no poll after close()');
  } finally {
    await second.close();
  }
});

test('7b. dispose() of the shared client releases every listener with the same guarantee', async (t) => {
  fixedClock(t);
  const server = new FakeScorebot();
  const a = recorder();
  const b = recorder();
  const client = new ScorebotClient(server.transport);
  client.subscribeScores(1, a.listener);
  client.subscribeScores(2, b.listener);
  await flush();
  const sid = server.latestSid!;
  const sent = server.requests.length;
  await client.dispose();
  assert.equal(server.pendingPoll(sid), true, 'dispose() did not wait for the poll');
  assert.deepEqual([client.subscribedMatchIds(), client.connectionState()], [[], 'disconnected']);
  server.push(sid, scorePacket(1, 1), scorePacket(2, 1));
  await flush();
  assert.deepEqual([a.got, b.got], [[], []]);
  assert.equal(server.requests.length, sent);
  assert.equal(client.getLatestScore(1), undefined);

  // the client is not dead for good: subscribing again starts a fresh socket
  client.subscribeScores(1, a.listener);
  await flush();
  assert.equal(server.latestSid, 'sid-2');
  assert.deepEqual(server.bodies().slice(-2), ['40', readyFor(1)]);
  await client.dispose();
});

test('7c. close() during the backoff pause resolves without waiting for the pause', async (t) => {
  fixedClock(t);
  const server = new FakeScorebot();
  server.handshakeStatus = 503; // the first handshake fails: the session sits in its backoff
  const a = recorder();
  const session = new ScorebotMatchSession({ id: 777 }, a.listener, server.transport);
  await flush();
  assert.deepEqual(session.connectionStatus(), { state: 'reconnecting', updatedAt: null, retries: 1 });
  await session.close();
  assert.equal(Date.now(), START, 'no clock time was spent on the pending 2s pause');
  server.handshakeStatus = 0;
  t.mock.timers.tick(60000); // the abandoned pause would be long over
  await flush();
  assert.deepEqual(a.got, []);
  assert.equal(server.requests.length, 1, 'no retry after close');
  assert.equal(session.connectionState(), 'disconnected');
});

test('8. two sessions on different matches never see each other\'s frames or logs', async (t) => {
  fixedClock(t);
  const server = new FakeScorebot();
  const a = recorder();
  const b = recorder();
  const sessionA = new ScorebotMatchSession({ id: 111 }, a.listener, server.transport);
  const sessionB = new ScorebotMatchSession({ id: 222 }, b.listener, server.transport);
  try {
    await flush();
    // one socket each, subscribed to its own match only
    const posts = new Map<string | null, string[]>();
    for (const r of server.requests.filter((x) => x.kind === 'post')) {
      posts.set(r.sid, [...(posts.get(r.sid) ?? []), r.body!]);
    }
    assert.equal(posts.size, 2);
    const [sidA, sidB] = [...posts.keys()] as [string, string];
    assert.deepEqual(posts.get(sidA), ['40', readyFor(111), readyForMatch(111)]);
    assert.deepEqual(posts.get(sidB), ['40', readyFor(222), readyForMatch(222)]);

    // a foreign listId on A's socket is not A's data
    server.push(sidA, scorePacket(111, 3), scorePacket(222, 9), logPacket({ RoundStart: {} }));
    server.push(sidB, scorePacket(222, 5), logPacket({ RoundEnd: {} }), statePacket);
    await flush();
    assert.deepEqual(a.got, ['score 111:3', 'log n=1 reset=true']);
    assert.deepEqual(b.got, ['score 222:5', 'log n=1 reset=true', 'state']);
    assert.deepEqual(sessionA.getRecentLog(), [{ RoundStart: {} }]);
    assert.deepEqual(sessionB.getRecentLog(), [{ RoundEnd: {} }]);
    assert.deepEqual([sessionA.latestUpdateAt(), sessionB.latestUpdateAt()], [START, START]);
    assert.deepEqual([sessionA.connectionState(), sessionB.connectionState()], ['live', 'live']);
  } finally {
    await Promise.all([sessionA.close(), sessionB.close()]);
  }
});

test('9. after a dropped sid the handshake is redone and readyForScores + readyForMatch re-sent exactly once per reconnect', async (t) => {
  fixedClock(t);
  const server = new FakeScorebot();
  const a = recorder();
  const statuses: LiveConnectionStatus[] = [];
  const match = { id: 777, url: 'https://scorebot-alt.hltv.org', token: 'synthetic-match-token' };
  const playerStates: unknown[] = [];
  const session = new ScorebotMatchSession(match, {
    ...a.listener,
    onPlayerState: (state) => playerStates.push(state),
    onStatus: (s) => statuses.push(s),
  }, server.transport);
  try {
    await flush();
    const players = { CT: [{ nick: 'ct-player' }], TERRORIST: [{ nick: 't-player' }] };
    server.push(
      server.latestSid!,
      logPacket({ RoundStart: {} }),
      `42["scoreboard",${JSON.stringify(JSON.stringify(players))}]`,
      '42["scoreboard","invalid-json"]',
    );
    await flush();
    assert.deepEqual(playerStates, [players], 'the scoreboard can arrive as JSON text');
    server.push(server.latestSid!, logPacket({ RoundEnd: {} }));
    await flush();
    assert.deepEqual(a.got, ['log n=1 reset=true', 'log n=1 reset=false'], 'backlog first, then a live increment');

    const sent = (): string[] => server.bodies();
    const subscription = readyForMatch(match.id, match.token);
    for (const reconnect of [1, 2]) {
      const first = server.latestSid!;
      server.drop(first);
      await flush();
      // live reset the counter, so every drop starts a fresh "attempt 1"
      assert.deepEqual(last(statuses), { state: 'reconnecting', updatedAt: START + 2000 * (reconnect - 1), retries: 1 });
      const before = sent().length;
      t.mock.timers.tick(2000);
      await flush();
      assert.deepEqual(sent().slice(before), ['40', readyFor(match.id), subscription]);
      assert.equal(server.latestSid, `sid-${reconnect + 1}`);
      // a fresh socket only counts as live once its first poll answered
      server.push(server.latestSid!, logPacket({ Kill: { killerNick: 'synthetic' } }));
      await flush();
      assert.deepEqual(last(statuses), { state: 'live', updatedAt: START + 2000 * reconnect, retries: 0 });
      // and that first batch is the backlog replay, not a live increment
      assert.equal(last(a.got), 'log n=1 reset=true');
    }
    assert.deepEqual(
      [sent().filter((b) => b === '40').length, sent().filter((b) => b === readyFor(777)).length, sent().filter((b) => b === subscription).length],
      [3, 3, 3],
    );
    assert.ok(server.requests.every((r) => new URL(r.url).origin === match.url), 'the handshake, subscriptions and polls use the match endpoint');
  } finally {
    await session.close();
  }
});

test('shared client: every id only reaches its own listeners', async (t) => {
  fixedClock(t);
  const server = new FakeScorebot();
  const client = new ScorebotClient(server.transport);
  const got: Record<string, number[]> = { only1: [], both: [], only2: [] };
  const listener = (name: string): ScorebotListener => ({ onScore: (frame) => got[name].push(frame.listId) });
  try {
    client.subscribeScores(1, listener('only1'));
    client.subscribeScores(2, listener('only2'));
    client.subscribeScores(1, listener('both'));
    client.subscribeScores(2, listener('both'));
    await flush();
    assert.deepEqual(server.bodies(), ['40', readyFor(1, 2)], 'one id on the wire however many views want it');
    server.push('sid-1', scorePacket(1, 1), scorePacket(2, 1));
    await flush();
    assert.deepEqual(got, { only1: [1], both: [1, 2], only2: [2] });
  } finally {
    await client.dispose();
  }
});

test('a listener that throws never breaks the stream for the others', async (t) => {
  fixedClock(t);
  const server = new FakeScorebot();
  const client = new ScorebotClient(server.transport);
  let delivered = 0;
  const logged: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
  try {
    const broken: ScorebotListener = {
      onScore: () => {
        throw new Error('synthetic consumer bug');
      },
      onStatus: () => {
        throw new Error('synthetic consumer bug');
      },
    };
    client.subscribeScores(1, broken);
    client.subscribeScores(1, { onScore: () => delivered++ });
    await flush();
    server.push('sid-1', scorePacket(1, 1));
    await flush();
    assert.equal(delivered, 1, 'the frame still reached the well-behaved listener');
    assert.equal(client.connectionState(), 'live', 'no reconnect was triggered');
    server.drop('sid-1');
    await flush();
    assert.equal(client.connectionState(), 'reconnecting');
    assert.equal(server.requests.filter((r) => r.kind === 'handshake').length, 1, 'still in backoff, not looping');
    assert.ok(logged.length >= 2, 'each failure is reported, not swallowed silently');
  } finally {
    console.error = original;
    await client.dispose();
  }
});

test('poll timeout follows the pingInterval of the handshake, never under 35s', async (t) => {
  fixedClock(t);
  const server = new FakeScorebot();
  const client = new ScorebotClient(server.transport);
  try {
    for (const [announced, expected] of [[25000, 35000], [null, 35000], [40000, 50000]]) {
      server.pingInterval = announced;
      client.subscribeScores(1, {});
      await flush();
      const poll = last(server.requests.filter((r) => r.kind === 'poll'));
      assert.equal(poll.timeoutMs, expected, `handshake announcing pingInterval=${announced}`);
      await client.dispose();
    }
  } finally {
    await client.dispose();
  }
});

/** One record of the A/B scorebot capture: the real server answering the extension's own requests. */
interface Recorded {
  t: number;
  session: string;
  kind: 'handshake' | 'post' | 'poll';
  status: number;
  body: string;
}

test('REPLAY: a ScorebotMatchSession walks the recorded extension session of match 2400898', async (t) => {
  fixedClock(t);
  // the bundle runs from .test-build/<pid>/live/; the capture is a gitignored local file, so its absence is not a failure
  const file = resolve(__dirname, '..', '..', '..', 'tests', 'fixtures', 'scorebot', 'scorebot-ab-2400898.jsonl');
  if (!existsSync(file)) {
    t.skip(`scorebot recording absent: ${file} (gitignored capture; re-run the capture script to recreate it)`);
    return;
  }
  const records = (readFileSync(file, 'utf8').split('\n').filter(Boolean) as string[])
    .map((line) => JSON.parse(line) as Recorded)
    .filter((r) => r.session === 'extension');
  const recordedPosts = records.filter((r) => r.kind === 'post').map((r) => r.body);
  const polls = records.filter((r) => r.kind === 'poll');
  const sid = (JSON.parse(records[0].body.slice(1)) as { sid: string; pingInterval: number }).sid;
  // what the recording says the server sent, packet by packet
  const events = polls.flatMap((r) =>
    r.body.split('\x1e').filter(Boolean).filter((p) => p.startsWith('42')).map((p) => JSON.parse(p.slice(2)) as [string, unknown]),
  );
  const of = (name: string) => events.filter((e) => e[0] === name);
  const decoded = (event: [string, unknown]) => (JSON.parse(event[1] as string) as { log: LogItem[] }).log;
  const backlog = decoded(of('log')[0]);

  // A server that can only replay the recording, in order and at the recorded
  // pace on the fake clock. A request the recording never saw is collected as
  // a problem instead of answered.
  let cursor = 0;
  let now = 0;
  const problems: string[] = [];
  const pollTimeouts: number[] = [];
  const transport: ScorebotTransport = async (url, init, timeoutMs) => {
    const record = records[cursor];
    if (!record) {
      return new Promise(() => undefined); // recording over: the server falls silent until close()
    }
    const requestSid = new URL(url).searchParams.get('sid');
    const kind = init?.method === 'POST' ? 'post' : requestSid ? 'poll' : 'handshake';
    t.mock.timers.tick(Math.max(0, record.t - now));
    now = record.t;
    if (kind !== record.kind) {
      problems.push(`request #${cursor} is a ${kind}, the recording has a ${record.kind}`);
    } else {
      if (kind === 'post' && init?.body !== record.body) {
        problems.push(`post #${cursor} differs from the recording: ${init?.body}`);
      }
      if (kind !== 'handshake' && requestSid !== sid) {
        problems.push(`${kind} #${cursor} is not on the recorded sid`);
      }
      if (kind === 'poll') {
        pollTimeouts.push(timeoutMs ?? -1);
      }
    }
    cursor++;
    return { status: record.status, body: record.body };
  };

  const scores: ScoreFrame[] = [];
  const logs: Array<{ items: LogItem[]; reset: boolean }> = [];
  const players: [number, number][] = [];
  const stamped: Array<number | null> = [];
  const statuses: LiveConnectionStatus[] = [];
  const session = new ScorebotMatchSession(
    { id: 2400898 },
    {
      onScore: (frame) => scores.push(frame),
      onLog: (items, reset) => logs.push({ items, reset }),
      onPlayerState: (state) => {
        const s = state as { TERRORIST: unknown[]; CT: unknown[] };
        players.push([s.TERRORIST?.length ?? -1, s.CT?.length ?? -1]);
        stamped.push(session.connectionStatus().updatedAt);
      },
      onStatus: (status) => statuses.push(status),
    },
    transport,
  );
  try {
    await flush();

    // the wire: exactly the recorded requests, in the recorded order
    assert.deepEqual(problems, []);
    assert.equal(cursor, records.length, 'the whole recording was played');
    assert.deepEqual(
      recordedPosts.slice(0, 3),
      [
        '40',
        '42["readyForScores","{\\"token\\":\\"\\",\\"listIds\\":[2400898]}"]',
        '42["readyForMatch","{\\"token\\":\\"\\",\\"listId\\":\\"2400898\\"}"]',
      ],
    );
    assert.deepEqual(recordedPosts.slice(3), ['3', '3', '3', '3'], 'each recorded ping answered with a pong');
    assert.ok(pollTimeouts.length === polls.length && pollTimeouts.every((ms) => ms === 35000), 'poll timeout = pingInterval 25s + 10s');

    // the data, counted from the recording itself
    assert.ok(scores.length >= 1);
    assert.deepEqual(scores.map((f) => f.listId), of('score').map(() => 2400898), 'every score frame is for match 2400898');
    assert.equal(logs.length, of('log').length);
    assert.deepEqual(logs[0], { items: backlog, reset: true }, 'the first log is the full backlog, flagged as a replay');
    assert.ok(backlog.length > 500, `${backlog.length} backlog items`);
    // newest first, proven on the data: read from the end (oldest first), every
    // RoundEnd has exactly one round more than the previous one of its map
    const type = (item: LogItem): string => Object.keys(item)[0] ?? '';
    let rounds: number | null = null;
    let roundEnds = 0;
    for (const item of [...backlog].reverse()) {
      if (type(item) === 'MatchStarted') {
        rounds = null;
      } else if (type(item) === 'RoundEnd') {
        const end = item.RoundEnd as { counterTerroristScore: number; terroristScore: number };
        const total = end.counterTerroristScore + end.terroristScore;
        if (rounds !== null) {
          assert.equal(total, rounds + 1, 'one more round than the RoundEnd before it');
        }
        rounds = total;
        roundEnds++;
      }
    }
    assert.ok(roundEnds > 20);
    assert.equal(type(backlog[backlog.length - 1]), 'PlayerJoin', 'and the oldest events (players joining) close the list');
    assert.ok(logs.slice(1).length >= 10, 'plenty of later log batches');
    assert.deepEqual(
      logs.slice(1).map((log) => ({ reset: log.reset, items: log.items })),
      of('log')
        .slice(1)
        .map((event) => ({ reset: false, items: decoded(event) })),
      'later batches are live increments (reset=false) with the recorded items',
    );
    assert.deepEqual(session.getRecentLog(), logs[logs.length - 1].items);

    assert.ok(players.length > 100);
    assert.equal(players.length, of('scoreboard').length);
    assert.ok(players.every(([terrorists, ct]) => terrorists === 5 && ct === 5), 'every scoreboard frame: 5 TERRORIST + 5 CT');

    // the status
    assert.deepEqual(statuses.map((s) => s.state), ['live'], 'a healthy recording goes connecting → live and stays there');
    assert.deepEqual(statuses[0], { state: 'live', updatedAt: START + polls[0].t, retries: 0 });
    assert.ok(session.latestUpdateAt()! > statuses[0].updatedAt!, 'updatedAt advanced with the later polls');
    assert.equal(session.latestUpdateAt(), START + last(polls.filter((p) => p.body.includes('42['))).t);
    assert.ok(stamped.every((v, i) => v !== null && (i === 0 || v >= stamped[i - 1]!)), 'never moves backwards');
    assert.ok(new Set(stamped).size > 1, 'and it does move');
    assert.equal(session.connectionState(), 'live');
  } finally {
    await session.close();
  }
  assert.equal(session.connectionState(), 'disconnected');
});
