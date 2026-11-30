/**
 * LIVE-04 sidebars — the tree views' scorebot bookkeeping, offline. The views
 * subscribe on the real singleton, routed to a scripted FakeScorebot before
 * any test runs, so nothing here can reach the engine or the network.
 *
 * Match and event rows are SYNTHETIC (shape of src/hltv/types.ts): invented
 * ids and team names, live or not as each test needs.
 */
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventSummary, Match, ResultMatch } from '../../src/hltv/types';
import { scorebot } from '../../src/hltv/scorebot';
import { t } from '../../src/i18n';
import { deactivate } from '../../src/extension';
import { MatchNode } from '../../src/views/common';
import { EventNode, EventsView } from '../../src/views/eventsView';
import { MatchesView } from '../../src/views/matchesView';
import { FakeScorebot, fixedClock, flush, readyFor, scorePacket } from '../helpers/fake-scorebot';

// The views talk to the singleton: route it to a scripted server before
// anything can subscribe, so no test can reach the network.
scorebot.setTransport(new FakeScorebot().transport);

/**
 * A clean scripted server for one test. The singleton is shared by every
 * test, so each one must leave it released.
 */
function freshServer(): FakeScorebot {
  assert.deepEqual(scorebot.subscribedMatchIds(), [], 'the previous test released the singleton');
  assert.equal(scorebot.connectionState(), 'disconnected');
  const server = new FakeScorebot();
  scorebot.setTransport(server.transport);
  return server;
}

/** SYNTHETIC Match row (src/hltv/types.ts): ids, teams and event are invented. */
function match(id: number, live: boolean): Match {
  return {
    id,
    url: `/matches/${id}/synthetic-a-vs-synthetic-b`,
    team1: { id: 9001, name: 'Synthetic A' },
    team2: { id: 9002, name: 'Synthetic B' },
    event: { id: 55, name: 'SYNTHETIC Cup' },
    startTime: null,
    format: 'bo3',
    stars: 0,
    live,
    lan: false,
  };
}

/** SYNTHETIC EventSummary (src/hltv/types.ts). */
function event(id: number): EventSummary {
  return {
    id,
    url: `/events/${id}/synthetic-cup`,
    name: `SYNTHETIC Cup ${id}`,
    dateText: '',
    dateStart: null,
    prize: '',
    teamsCount: '',
    location: '',
    type: '',
    big: false,
    ongoing: true,
  };
}

/** A loader whose answer the test reprograms; counts its calls. */
class Loader<T> {
  calls = 0;

  constructor(public result: T | Error) {}

  readonly load = async (): Promise<T> => {
    this.calls++;
    if (this.result instanceof Error) {
      throw this.result;
    }
    return this.result;
  };
}

/** A loader that only answers once the test releases it. */
function heldLoader<T>(): { load: () => Promise<T>; release: (value: T) => void } {
  let release: (value: T) => void = () => undefined;
  return {
    load: () => new Promise<T>((resolve) => {
      release = resolve;
    }),
    release: (value) => release(value),
  };
}

const noResults = async (): Promise<ResultMatch[]> => [];

const ids = (nodes: ReadonlyArray<unknown>): unknown[] =>
  nodes.map((n) => (n instanceof MatchNode ? n.match.id : n instanceof EventNode ? `event ${n.event.id}` : 'other'));

const eventNode = (nodes: ReadonlyArray<unknown>): EventNode => nodes[0] as EventNode;

test('matches view: concurrent root requests share one load; an error reaches them all and is not cached', async () => {
  freshServer();
  const loader = new Loader<Match[]>([match(1, true), match(2, false)]);
  const view = new MatchesView(loader.load);
  try {
    const [a, b] = await Promise.all([view.getChildren(), view.getChildren()]);
    assert.equal(loader.calls, 1, 'loaded once for both callers');
    assert.equal(a, b, 'and both got the very same list');
    assert.deepEqual(ids(a), [1, 2]);
    await view.getChildren();
    assert.equal(loader.calls, 2, 'a later request loads again: nothing is cached');

    loader.result = new Error('synthetic failure');
    const [x, y] = await Promise.all([view.getChildren(), view.getChildren()]);
    assert.equal(loader.calls, 3, 'the failing load was shared as well');
    assert.deepEqual([x.length, y.length], [1, 1]);
    const label = t('view.loadError', { msg: 'Error: synthetic failure' });
    assert.deepEqual([x[0].label, y[0].label], [label, label], 'both callers see the error card');

    loader.result = [match(1, true)];
    assert.deepEqual(ids(await view.getChildren()), [1], 'the next request recovers');
    assert.equal(loader.calls, 4);
  } finally {
    view.dispose();
  }
  assert.deepEqual(scorebot.subscribedMatchIds(), [], 'the live row the lists carried was released');
});

test('matches view: live ids follow the list (one coalesced request per change), cards are kept, dispose releases', async () => {
  const server = freshServer();
  const loader = new Loader<Match[]>([match(1, true), match(2, false)]);
  const view = new MatchesView(loader.load);
  try {
    const first = await view.getChildren();
    await flush();
    assert.deepEqual(scorebot.subscribedMatchIds(), [1]);
    assert.deepEqual(server.bodies(), ['40', readyFor(1)], 'the handshake announces the live id');

    // 连续刷新: three more loads with the same list, no extra subscription traffic
    await view.getChildren();
    await view.getChildren();
    await view.getChildren();
    await flush();
    assert.deepEqual(scorebot.subscribedMatchIds(), [1]);
    assert.deepEqual(server.bodies(), ['40', readyFor(1)], 'nothing re-sent for an unchanged list');

    // a new match goes live
    loader.result = [match(1, true), match(2, false), match(3, true)];
    const second = await view.getChildren();
    await flush();
    assert.deepEqual(scorebot.subscribedMatchIds(), [1, 3]);
    assert.deepEqual(server.bodies(), ['40', readyFor(1), readyFor(1, 3)], 'one readyForScores for the change');

    // the whole live list turns over (1 and 3 ended, 4 went live): still one
    // request on the same socket, not a re-handshake
    loader.result = [match(2, false), match(4, true)];
    const turnover = await view.getChildren();
    await flush();
    assert.deepEqual(scorebot.subscribedMatchIds(), [4]);
    assert.deepEqual(server.bodies(), ['40', readyFor(1), readyFor(1, 3), readyFor(4)]);
    assert.equal(server.latestSid, 'sid-1');

    // nothing live any more
    loader.result = [match(2, false), match(4, false)];
    const third = await view.getChildren();
    await flush();
    assert.deepEqual(scorebot.subscribedMatchIds(), []);
    assert.equal(scorebot.connectionState(), 'disconnected', 'the last id gone closes the socket');
    assert.deepEqual(server.bodies(), ['40', readyFor(1), readyFor(1, 3), readyFor(4)], 'nothing is sent for a socket that closes');

    // the card objects survive every reload (live rows sort first), so the
    // expansion state does too
    assert.deepEqual([ids(first), ids(second), ids(turnover), ids(third)], [[1, 2], [1, 3, 2], [4, 2], [2, 4]]);
    assert.equal(second[0], first[0]);
    assert.equal(second[2], first[1]);
    assert.equal(turnover[1], first[1]);
    assert.equal(third[0], first[1]);
    assert.equal(third[1], turnover[0]);

    // back live: a fresh socket
    loader.result = [match(1, true)];
    await view.getChildren();
    await flush();
    assert.deepEqual(scorebot.subscribedMatchIds(), [1]);
    assert.equal(server.latestSid, 'sid-2');
    assert.deepEqual(server.bodies().slice(-2), ['40', readyFor(1)]);
  } finally {
    view.dispose();
  }
  assert.deepEqual(scorebot.subscribedMatchIds(), [], 'dispose() unsubscribes the view listener');
  assert.equal(scorebot.connectionState(), 'disconnected');
});

test('matches view: a score frame and a connection change re-render the live cards', async (t) => {
  fixedClock(t);
  const server = freshServer();
  const view = new MatchesView(async () => [match(1, true), match(2, false)]);
  const rendered: unknown[] = [];
  view.onDidChangeTreeData((element) => rendered.push(element));
  try {
    const first = await view.getChildren();
    await flush();
    server.push(server.latestSid!, '6'); // a bare noop, like the connect ack: live before any data
    await flush();
    assert.equal(scorebot.connectionState(), 'live');
    assert.deepEqual(rendered, [first[0]], 'going live re-renders the live card only');
    server.push(server.latestSid!, scorePacket(1, 7));
    await flush();
    assert.equal(scorebot.getLatestScore(1)?.mapScores['1'].scores['9001'], 7, 'the card reads the latest frame');
    assert.deepEqual(rendered, [first[0], first[0]], 'so does a score frame');

    // the stream goes quiet: the card must be told, it is the only way a stale score gets visible
    t.mock.timers.tick(45001);
    await flush();
    assert.equal(scorebot.connectionState(), 'stale');
    assert.deepEqual(rendered, [first[0], first[0], first[0]]);
    server.push(server.latestSid!, '2');
    await flush();
    assert.deepEqual(rendered, [first[0], first[0], first[0], first[0]], 'and again once data flows');
    assert.equal(scorebot.connectionState(), 'live');
  } finally {
    view.dispose();
  }
});

test('matches view: dispose() during a pending load leaves nothing subscribed when the load lands', async () => {
  const server = freshServer();
  const loader = heldLoader<Match[]>();
  const view = new MatchesView(loader.load);
  const pending = view.getChildren();
  view.dispose();
  loader.release([match(1, true), match(2, true)]);
  await pending;
  await flush();
  assert.deepEqual(scorebot.subscribedMatchIds(), []);
  assert.equal(server.requests.length, 0, 'not even a handshake');
});

test('events view: the live cards of an event are subscribed once per node, follow its list, and go on root reload and dispose', async () => {
  const server = freshServer();
  const events = new Loader<EventSummary[]>([event(55)]);
  const matches = new Loader<Match[]>([match(10, true), match(11, false)]);
  const view = new EventsView(events.load, matches.load, noResults);
  try {
    const root = await view.getChildren();
    const children = await view.getChildren(eventNode(root));
    assert.deepEqual(ids(children), [10, 11], 'the same children as before');
    await flush();
    assert.deepEqual(scorebot.subscribedMatchIds(), [10]);
    assert.deepEqual(server.bodies(), ['40', readyFor(10)]);

    // the same node asked again (collapse and expand): nothing is subscribed twice
    await view.getChildren(eventNode(root));
    await flush();
    assert.deepEqual(scorebot.subscribedMatchIds(), [10]);
    assert.deepEqual(server.bodies(), ['40', readyFor(10)]);

    // 10 ended, 12 went live
    matches.result = [match(10, false), match(11, false), match(12, true)];
    await view.getChildren(eventNode(root));
    await flush();
    assert.deepEqual(scorebot.subscribedMatchIds(), [12]);
    assert.deepEqual(server.bodies(), ['40', readyFor(10), readyFor(12)]);

    // root reload: the previous nodes are gone, their subscriptions with them
    await view.getChildren();
    await flush();
    assert.deepEqual(scorebot.subscribedMatchIds(), []);
    assert.equal(scorebot.connectionState(), 'disconnected');
    assert.deepEqual(server.bodies(), ['40', readyFor(10), readyFor(12)]);

    // the expanded event subscribes again as soon as its children are requested
    const fresh = await view.getChildren();
    matches.result = [match(12, true)];
    await view.getChildren(eventNode(fresh));
    await flush();
    assert.deepEqual(scorebot.subscribedMatchIds(), [12]);
    assert.equal(server.latestSid, 'sid-2', 'on a fresh socket');
    assert.deepEqual(server.bodies().slice(-2), ['40', readyFor(12)]);
  } finally {
    view.dispose();
  }
  assert.deepEqual(scorebot.subscribedMatchIds(), [], 'dispose() releases everything');
  assert.equal(scorebot.connectionState(), 'disconnected');
});

test('events view: a children load landing for a node the root reload replaced subscribes nothing', async () => {
  const server = freshServer();
  const events = new Loader<EventSummary[]>([event(55)]);
  const loader = heldLoader<Match[]>();
  const view = new EventsView(events.load, loader.load, noResults);
  try {
    const root = await view.getChildren();
    const pending = view.getChildren(eventNode(root)); // still loading…
    const fresh = await view.getChildren(); // …when the root reloads (refresh, view shown again)
    loader.release([match(10, true)]);
    await pending;
    await flush();
    assert.deepEqual(scorebot.subscribedMatchIds(), [], 'nobody would ever ask for the old node again, nobody would release it');

    const again = view.getChildren(eventNode(fresh));
    loader.release([match(10, true)]);
    await again;
    await flush();
    assert.deepEqual(scorebot.subscribedMatchIds(), [10], 'the current node of the same event does subscribe');
  } finally {
    view.dispose();
  }
});

test('matches and events views on the same live match share one subscription; each is released on its own', async () => {
  const server = freshServer();
  const matchesView = new MatchesView(async () => [match(10, true)]);
  const eventsView = new EventsView(async () => [event(55)], async () => [match(10, true), match(11, false)], noResults);
  try {
    await matchesView.getChildren();
    await flush();
    assert.deepEqual(server.bodies(), ['40', readyFor(10)]);
    const root = await eventsView.getChildren();
    await eventsView.getChildren(eventNode(root));
    await flush();
    assert.deepEqual(scorebot.subscribedMatchIds(), [10]);
    assert.deepEqual(server.bodies(), ['40', readyFor(10)], 'the id counts once on the wire whoever asks for it');

    let matchesRenders = 0;
    const eventRenders: unknown[] = [];
    matchesView.onDidChangeTreeData(() => matchesRenders++);
    eventsView.onDidChangeTreeData((element) => eventRenders.push(element));
    server.push(server.latestSid!, '6'); // live before any data, so only the score counts below
    await flush();
    assert.equal(scorebot.connectionState(), 'live');
    matchesRenders = 0;
    eventRenders.length = 0;
    server.push(server.latestSid!, scorePacket(10, 1));
    await flush();
    assert.equal(matchesRenders, 1, 'the matches view re-rendered its card');
    assert.deepEqual(eventRenders.map((element) => (element as MatchNode).match.id), [10], 'and so did the events view');

    matchesView.dispose();
    assert.deepEqual(scorebot.subscribedMatchIds(), [10], 'the events view still needs it');
    eventsView.dispose();
    assert.deepEqual(scorebot.subscribedMatchIds(), []);
  } finally {
    matchesView.dispose();
    eventsView.dispose();
  }
});

test('deactivate() releases every scorebot subscription of the tree views', async () => {
  const server = freshServer();
  const matchesView = new MatchesView(async () => [match(1, true)]);
  const eventsView = new EventsView(async () => [event(55)], async () => [match(2, true)], noResults);
  try {
    await matchesView.getChildren();
    const root = await eventsView.getChildren();
    await eventsView.getChildren(eventNode(root));
    await flush();
    assert.deepEqual(scorebot.subscribedMatchIds(), [1, 2]);

    const sent = server.requests.length;
    let renders = 0;
    matchesView.onDidChangeTreeData(() => renders++);
    deactivate();
    await flush();
    assert.deepEqual(scorebot.subscribedMatchIds(), []);
    assert.equal(scorebot.connectionState(), 'disconnected');
    server.push(server.latestSid!, scorePacket(1, 1));
    await flush();
    assert.equal(renders, 0, 'no view callback after deactivation');
    assert.equal(server.requests.length, sent, 'and no request');
  } finally {
    matchesView.dispose();
    eventsView.dispose();
  }
});
