/**
 * Media cache and download queue (audit PERF-01 / PERF-02 and the §8.3
 * acceptance list). Everything runs offline: a fake download layer, a
 * controllable clock and a throw-away cache directory — no engine, no browser,
 * no network.
 */
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  clearMediaCaches,
  getMediaImage,
  isAllowedMediaUrl,
  loadMediaImage,
  mediaDir,
  setMediaDir,
  setMediaDiskLookupForTests,
  setMediaFetcherForTests,
} from '../../src/hltv/media';
import type { MediaFetcher, MediaResult } from '../../src/hltv/media';
import type { ImageFetchResult } from '../../src/hltv/engine';

// SYNTHETIC fixtures throughout: the host names are real (that is what the
// allow-list checks), the paths are made up, and the "images" are a format
// signature followed by filler rather than real pictures.
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 0x11)]);
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF'), Buffer.from([28, 0, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(24, 0x22)]);
const SVG_TEXT = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'hltv-media-test-'));
  setMediaDir(dir);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const url = (name: string): string => `https://img-cdn.hltv.org/synthetic/${name}`;
const sha1 = (s: string): string => createHash('sha1').update(s).digest('hex');
const cacheFile = (u: string, ext = 'png'): string => path.join(dir, `${sha1(u)}.${ext}`);
const ok = (bytes = PNG_BYTES, contentType = 'image/png'): ImageFetchResult => ({ base64: bytes.toString('base64'), contentType });
const hoursAgo = (hours: number): Date => new Date(Date.now() - hours * 3_600_000);

/** Yields to the event loop n times so pending disk I/O can complete. */
function turns(n = 1): Promise<void> {
  return new Promise((resolve) => {
    const step = (): void => {
      if (n-- <= 1) {
        resolve();
      } else {
        setImmediate(step);
      }
    };
    setImmediate(step);
  });
}

/** Polls cond() across event loop turns — real disk I/O does not answer within one. */
async function waitFor(what: string, cond: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !cond(); i++) {
    await turns(10);
  }
  assert.ok(cond(), what);
}

// captured at load time: with a test's mocked timers active, the global
// clearTimeout no longer clears a real timer, so both have to be the originals
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

/** Real-time guard for a wait that depends on mocked timers — node:test's own
 *  timeout is neutralised by those too, so a hang would otherwise cancel every
 *  remaining test instead of failing this one. */
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = realSetTimeout(() => reject(new Error(`no answer within ${ms} ms of real time`)), ms);
    work.then(resolve, reject).finally(() => realClearTimeout(timer));
  });
}

interface FakeNet {
  fetcher: MediaFetcher;
  /** Every download started, in start order. */
  started: string[];
  startedAt: number[];
  /** The abort signal each download was handed. */
  signals: (AbortSignal | undefined)[];
  /** The most downloads that were pending at the same moment. */
  readonly maxInFlight: number;
}

type Responder = (call: number, u: string) => ImageFetchResult | Promise<ImageFetchResult>;

function fakeNet(respond: Responder): FakeNet {
  const started: string[] = [];
  const startedAt: number[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetcher: MediaFetcher = async (u, _timeoutMs, signal) => {
    started.push(u);
    startedAt.push(performance.now());
    signals.push(signal);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      return await respond(started.length - 1, u);
    } finally {
      inFlight--;
    }
  };
  return { fetcher, started, startedAt, signals, get maxInFlight(): number {
    return maxInFlight;
  } };
}

/** A download layer whose very first call waits until letGo() is called. */
function heldFirstCall(): { net: FakeNet; letGo: () => void } {
  let letGo!: () => void;
  const gate = new Promise<ImageFetchResult>((resolve) => {
    letGo = () => resolve(ok(PNG_BYTES));
  });
  return { net: fakeNet((call) => (call === 0 ? gate : ok(PNG_BYTES))), letGo };
}

/** A download layer the test lets through one url at a time. openAll() is the
 *  cleanup: from then on everything answers at once — and is not waited for,
 *  since a job stuck behind a blocked slot would hang the cleanup. */
function gatedNet(): { net: FakeNet; release: (u: string) => void; openAll: () => Promise<void> } {
  const gates = new Map<string, () => void>();
  let open = false;
  const net = fakeNet(
    (_call, u) => new Promise<ImageFetchResult>((resolve) => {
      if (open) {
        resolve(ok(PNG_BYTES));
      } else {
        gates.set(u, () => resolve(ok(PNG_BYTES)));
      }
    }),
  );
  return {
    net,
    release: (u) => gates.get(u)!(),
    openAll: async () => {
      open = true;
      for (const gate of gates.values()) {
        gate();
      }
      await turns(20);
    },
  };
}

describe('media: url allow-list', () => {
  it('refuses everything but https hltv.org hosts, before any download', async () => {
    const net = fakeNet(() => ok(PNG_BYTES));
    setMediaFetcherForTests(net.fetcher);
    const refused = [
      'http://img-cdn.hltv.org/a.png',
      'javascript:alert(1)',
      'https://evil.example/x.png',
      'https://hltv.org.evil.example/a.png',
      'https://img-cdn.hltv.org@evil.example/a.png',
      '//img-cdn.hltv.org/a.png',
      'data:image/png;base64,AAAA',
      'file:///etc/passwd',
      'ftp://hltv.org/a.png',
      '',
      'not a url',
    ];
    for (const bad of refused) {
      assert.equal(isAllowedMediaUrl(bad), false, bad);
      assert.deepEqual(await loadMediaImage(bad), { uri: null, failure: 'unsupported', attempts: 0 }, bad);
    }
    // webview messages are untrusted: whatever is not a string is refused too
    assert.equal(isAllowedMediaUrl(42 as unknown as string), false);
    assert.deepEqual(await loadMediaImage(null as unknown as string), { uri: null, failure: 'unsupported', attempts: 0 });
    assert.equal(net.started.length, 0, 'not a single download');
    const allowed = ['https://hltv.org/a.png', 'https://www.hltv.org/img/static/flags/30x20/EU.gif', 'https://IMG-CDN.HLTV.ORG/teamlogo/X.png'];
    for (const good of allowed) {
      assert.equal(isAllowedMediaUrl(good), true, good);
    }
  });
});

describe('media: download queue', () => {
  it('downloads 20 images four at a time: about 2.5 s where the old serial loop needed 13 s', { timeout: 10_000 }, async () => {
    const LATENCY_MS = 500;
    const net = fakeNet(() => new Promise((resolve) => setTimeout(() => resolve(ok(PNG_BYTES)), LATENCY_MS)));
    setMediaFetcherForTests(net.fetcher);
    const urls = Array.from({ length: 20 }, (_, i) => url(`photo-${i}.png`));
    const t0 = performance.now();
    const results = await Promise.all(urls.map((u) => loadMediaImage(u)));
    const elapsed = performance.now() - t0;
    assert.ok(results.every((r) => r.uri && r.attempts === 1 && !r.failure), 'every image arrived');
    assert.equal(new Set(net.started).size, 20);
    // the requests overlapped: four at a time, never more
    assert.equal(net.maxInFlight, 4);
    // the first four started together; the fifth only once a slot freed up
    assert.ok(net.startedAt[3]! - net.startedAt[0]! < LATENCY_MS / 2, 'four requests started together');
    assert.ok(net.startedAt[4]! - net.startedAt[0]! >= LATENCY_MS - 50, 'the fifth waited for a slot');
    // five rounds of 500 ms. The old loop: one download plus a fixed 150 ms pause, per image.
    const serialMs = urls.length * (LATENCY_MS + 150);
    assert.ok(elapsed <= 3200, `download phase took ${elapsed.toFixed(0)} ms`);
    assert.ok(elapsed <= serialMs / 2, `download phase took ${elapsed.toFixed(0)} ms, serial baseline ${serialMs} ms`);
  });

  it('collapses concurrent requests for one url into a single download with identical results', { timeout: 10_000 }, async () => {
    const { net, letGo } = heldFirstCall();
    setMediaFetcherForTests(net.fetcher);
    const shared = url('shared.png');
    try {
      const requests = Array.from({ length: 8 }, () => loadMediaImage(shared));
      await waitFor('the shared download started', () => net.started.length === 1);
      assert.equal(net.started.length, 1, 'eight callers, one download');
      letGo();
      const results = await Promise.all(requests);
      assert.equal(new Set(results).size, 1, 'every caller got the very same result');
      assert.deepEqual(results[0], { uri: cacheFile(shared), attempts: 1 });
      assert.equal(net.started.length, 1);
      assert.deepEqual(await loadMediaImage(shared), { uri: cacheFile(shared), fromCache: 'memory', attempts: 0 });
      assert.equal(net.started.length, 1);
    } finally {
      letGo(); // a held call keeps its deadline timer, and so the process, alive
    }
  });

  it('a url that never answers fails on its own after two timeouts; the other 19 are not delayed', { timeout: 10_000 }, async (t) => {
    // the 12 s deadline is real time in media.ts — drive it with a fake clock
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const bad = url('never-answers.png');
    // the healthy answers take one event loop turn, so the slots they hold are observable
    const net = fakeNet((_call, u) => (u === bad
      ? new Promise<ImageFetchResult>(() => {})
      : new Promise<ImageFetchResult>((resolve) => setImmediate(() => resolve(ok(PNG_BYTES))))));
    setMediaFetcherForTests(net.fetcher);
    const good = Array.from({ length: 19 }, (_, i) => url(`good-${i}.png`));
    try {
      let badSettled = false;
      const badResult = loadMediaImage(bad).then((r) => {
        badSettled = true;
        return r;
      });
      const goodResults = await Promise.all(good.map((u) => loadMediaImage(u)));
      assert.ok(goodResults.every((r) => r.uri && r.attempts === 1), 'the healthy images flow through the three other slots');
      assert.equal(badSettled, false, 'the dead url is still waiting');
      assert.equal(net.started.length, 20);
      assert.equal(net.maxInFlight, 4, 'the dead url holds one slot; the other three keep flowing');
      const badCalls = (): number => net.started.filter((u) => u === bad).length;
      assert.equal(badCalls(), 1);
      t.mock.timers.tick(12_000);
      await turns(20);
      assert.equal(badCalls(), 2, 'first timeout: retried once');
      assert.equal(badSettled, false);
      t.mock.timers.tick(12_000);
      await turns(20);
      assert.deepEqual(await within(2000, badResult), { uri: null, failure: 'timeout', attempts: 2 });
      assert.equal(badCalls(), 2, 'no third attempt');
    } finally {
      // a failed assertion must not leave the job holding a slot for the next tests
      t.mock.timers.tick(60_000);
      await turns(20);
    }
  });

  it('retries a transient failure exactly once, then keeps the result', async () => {
    const blips: Record<string, ImageFetchResult | Error> = {
      timeout: { failure: 'timeout' },
      network: { failure: 'network' },
      'http-5xx': { failure: 'http', status: 503 },
      thrown: new Error('no browser available'),
    };
    // every url costs exactly two calls here (failure, success), so even call numbers are first attempts
    const net = fakeNet((call, u) => {
      if (call % 2 === 0) {
        const name = /retry-(.+)\.png$/.exec(u)![1] as string;
        const blip = blips[name]!;
        if (blip instanceof Error) {
          throw blip;
        }
        return blip;
      }
      return ok(PNG_BYTES);
    });
    setMediaFetcherForTests(net.fetcher);
    for (const name of Object.keys(blips)) {
      const u = url(`retry-${name}.png`);
      assert.deepEqual(await loadMediaImage(u), { uri: cacheFile(u), attempts: 2 }, name);
      // the blip is not remembered as a failure
      assert.deepEqual(await loadMediaImage(u), { uri: cacheFile(u), fromCache: 'memory', attempts: 0 }, name);
    }
    assert.equal(net.started.length, 8);
  });

  it('does not retry a dead url or a non-image body', async () => {
    const cases: [string, ImageFetchResult][] = [
      ['404', { failure: 'http', status: 404 }],
      ['403', { failure: 'http', status: 403 }],
      ['non-image', { failure: 'invalid' }],
      ['empty', { base64: '', contentType: 'image/png' }],
    ];
    const net = fakeNet((_call, u) => cases.find(([name]) => u.endsWith(`dead-${name}.png`))![1]);
    setMediaFetcherForTests(net.fetcher);
    for (const [name] of cases) {
      const before = net.started.length;
      const result = await loadMediaImage(url(`dead-${name}.png`));
      assert.deepEqual(result, { uri: null, failure: 'invalid', attempts: 1 }, name);
      assert.equal(net.started.length - before, 1, `${name}: one attempt, no retry`);
    }
    // a 5xx stays a retryable failure once the retry is spent
    const net503 = fakeNet(() => ({ failure: 'http', status: 503 }));
    setMediaFetcherForTests(net503.fetcher);
    assert.deepEqual(await loadMediaImage(url('unavailable.png')), { uri: null, failure: 'http', attempts: 2 });
  });

  it('an aborting caller only detaches itself; the download others share goes on', { timeout: 10_000 }, async () => {
    const { net, letGo } = heldFirstCall();
    setMediaFetcherForTests(net.fetcher);
    const shared = url('shared-abort.png');
    const leaving = new AbortController();
    const a = loadMediaImage(shared, { signal: leaving.signal });
    const b = loadMediaImage(shared);
    try {
      await waitFor('the shared download started', () => net.started.length === 1);
      leaving.abort();
      await assert.rejects(a, { name: 'AbortError' });
      assert.equal(net.signals[0]?.aborted, false, 'one caller left, one still waits: nothing is cancelled');
      letGo();
      assert.deepEqual(await b, { uri: cacheFile(shared), attempts: 1 });
      assert.equal(net.started.length, 1, 'still a single download');
    } finally {
      letGo(); // a held call keeps its deadline timer, and so the process, alive
    }
  });

  it('the last waiting caller to abort cancels the download; no failure is remembered', { timeout: 10_000 }, async () => {
    const { net, letGo } = heldFirstCall();
    setMediaFetcherForTests(net.fetcher);
    const shared = url('abandoned.png');
    const a = new AbortController();
    const b = new AbortController();
    const pa = loadMediaImage(shared, { signal: a.signal });
    const pb = loadMediaImage(shared, { signal: b.signal });
    try {
      await waitFor('the shared download started', () => net.started.length === 1);
      a.abort();
      await assert.rejects(pa, { name: 'AbortError' });
      assert.equal(net.signals[0]?.aborted, false);
      b.abort();
      await assert.rejects(pb, { name: 'AbortError' });
      assert.equal(net.signals[0]?.aborted, true, 'nobody waits any more: the download is cancelled');
      // a cancellation is not a failure — the next request starts over at once
      assert.deepEqual(await loadMediaImage(shared), { uri: cacheFile(shared), attempts: 1 });
      assert.equal(net.started.length, 2);
    } finally {
      letGo(); // a held call keeps its deadline timer, and so the process, alive
    }
  });

  it('a queued download nobody waits for any more is dropped before it starts', { timeout: 10_000 }, async () => {
    const { net, release, openAll } = gatedNet();
    setMediaFetcherForTests(net.fetcher);
    const holders = [0, 1, 2, 3].map((i) => url(`holder-${i}.png`));
    const held = holders.map((u) => loadMediaImage(u));
    try {
      await waitFor('all four slots taken', () => net.started.length === 4);
      const dropped = url('dropped.png');
      const leaving = new AbortController();
      const queued = loadMediaImage(dropped, { signal: leaving.signal });
      await turns(20);
      assert.equal(net.started.length, 4, 'the request is queued behind the slots');
      leaving.abort();
      await assert.rejects(queued, { name: 'AbortError' });
      for (const u of holders) {
        release(u);
      }
      assert.ok((await Promise.all(held)).every((r) => r.uri));
      assert.equal(net.started.length, 4, 'the dropped request never started');
    } finally {
      await openAll();
    }
  });

  it('a late answer to a cancelled download is still cached', { timeout: 10_000 }, async () => {
    const { net, letGo } = heldFirstCall();
    setMediaFetcherForTests(net.fetcher);
    const u = url('late.png');
    const leaving = new AbortController();
    const p = loadMediaImage(u, { signal: leaving.signal });
    try {
      await waitFor('the download started', () => net.started.length === 1);
      leaving.abort();
      await assert.rejects(p, { name: 'AbortError' });
      letGo(); // the in-page fetch cannot be stopped from the host
      await waitFor('the late answer stored', () => existsSync(cacheFile(u)));
      // the rename lands on a worker thread: the file is visible one loop turn
      // before the main thread has processed it and recorded the entry
      await turns(5);
      assert.deepEqual(await loadMediaImage(u), { uri: cacheFile(u), fromCache: 'memory', attempts: 0 });
      assert.equal(net.started.length, 1);
    } finally {
      letGo();
    }
  });

  it('a caller that is already aborted is rejected without touching the queue', async () => {
    const net = fakeNet(() => ok(PNG_BYTES));
    setMediaFetcherForTests(net.fetcher);
    await assert.rejects(loadMediaImage(url('never.png'), { signal: AbortSignal.abort() }), { name: 'AbortError' });
    assert.equal(net.started.length, 0);
  });

  it('lets a later urgent request overtake the low-priority backlog', { timeout: 10_000 }, async () => {
    const { net, release, openAll } = gatedNet();
    setMediaFetcherForTests(net.fetcher);
    const holders = [0, 1, 2, 3].map((i) => url(`holder-${i}.png`));
    const held = holders.map((u) => loadMediaImage(u));
    try {
      await waitFor('all four slots taken', () => net.started.length === 4);
      assert.equal(net.maxInFlight, 4);

      const backlog = [0, 1, 2].map((i) => loadMediaImage(url(`backlog-${i}.png`), { priority: 5 }));
      const urgentUrl = url('urgent.png');
      const urgent = loadMediaImage(urgentUrl, { priority: 0 });
      await turns(20);
      assert.equal(net.started.length, 4, 'everything else waits for a free slot');

      release(holders[0]!);
      await waitFor('a slot freed', () => net.started.length === 5);
      assert.equal(net.started[4], urgentUrl, 'the freed slot goes to the urgent request, not to the backlog queued before it');

      release(holders[1]!);
      await waitFor('another slot freed', () => net.started.length === 6);
      assert.equal(net.started[5], url('backlog-0.png'), 'equal priorities: first come, first served');

      // a second, urgent request for a url still waiting in the queue moves it up
      const promoted = loadMediaImage(url('backlog-2.png'), { priority: 0 });
      release(holders[2]!);
      await waitFor('third slot freed', () => net.started.length === 7);
      assert.equal(net.started[6], url('backlog-2.png'), 'promoted ahead of backlog-1');

      release(holders[3]!);
      await waitFor('fourth slot freed', () => net.started.length === 8);
      assert.equal(net.started[7], url('backlog-1.png'));

      for (const u of net.started) {
        release(u);
      }
      const everything: Promise<MediaResult>[] = [...held, ...backlog, urgent, promoted];
      const all = await Promise.all(everything);
      assert.ok(all.every((r) => r.uri), 'every request got its image');
      assert.equal(new Set(all.map((r) => r.uri)).size, 8, 'nine results, eight images: the promoted pair shares one');
    } finally {
      await openAll();
    }
  });

  /** A disk lookup that answers every url at once but one, which waits for letGo(). */
  function slowLookupFor(slow: string, answer: () => { file: string; mtimeMs: number } | null): { letGo: () => void } {
    let letGo!: () => void;
    const gate = new Promise<{ file: string; mtimeMs: number } | null>((resolve) => {
      letGo = () => resolve(answer());
    });
    setMediaDiskLookupForTests((u) => (u === slow ? gate : Promise.resolve(null)));
    return { letGo };
  }

  it('a request still reading the disk keeps its place: nothing less urgent starts before it is known', { timeout: 10_000 }, async () => {
    // Under load the lookups of one page come back out of order (each scans
    // the cache directory): the first picture of the page may be the last
    // one whose lookup answers, and must still be the first download.
    const first = url('first.png');
    const { letGo } = slowLookupFor(first, () => null);
    const { net, release, openAll } = gatedNet();
    setMediaFetcherForTests(net.fetcher);
    const order = [first, ...[1, 2, 3, 4].map((i) => url(`next-${i}.png`))];
    const all = order.map((u, i) => loadMediaImage(u, { priority: i }));
    try {
      await turns(20);
      assert.equal(net.started.length, 0, 'the four slots stay free while the most urgent request is still reading the disk');
      letGo();
      await waitFor('the first four downloads started', () => net.started.length === 4);
      assert.deepEqual(net.started, order.slice(0, 4), 'page order, the slow lookup first');
      for (const u of net.started) {
        release(u);
      }
      await waitFor('the fifth download started', () => net.started.length === 5);
      assert.equal(net.started[4], order[4]);
      release(order[4]!);
      assert.ok((await Promise.all(all)).every((r) => r.uri), 'every request got its image');
    } finally {
      setMediaDiskLookupForTests(null);
      await openAll();
    }
  });

  it('a slow lookup that finds the picture on disk answers without a download, and the queue goes on at once', { timeout: 10_000 }, async () => {
    const cached = url('cached.png');
    writeFileSync(cacheFile(cached), PNG_BYTES);
    const { letGo } = slowLookupFor(cached, () => ({ file: cacheFile(cached), mtimeMs: statSync(cacheFile(cached)).mtimeMs }));
    const { net, release, openAll } = gatedNet();
    setMediaFetcherForTests(net.fetcher);
    const order = [cached, ...[1, 2, 3, 4].map((i) => url(`after-${i}.png`))];
    const all = order.map((u, i) => loadMediaImage(u, { priority: i }));
    try {
      await turns(20);
      assert.equal(net.started.length, 0, 'nothing starts while the most urgent lookup is pending');
      letGo();
      assert.deepEqual(await all[0], { uri: cacheFile(cached), fromCache: 'disk', attempts: 0 }, 'the lookup alone answered it');
      // the queue was waiting for that lookup, not for a download to end: nothing else has to finish for it to move
      await waitFor('the four downloads started', () => net.started.length === 4);
      assert.deepEqual(net.started, order.slice(1));
      for (const u of net.started) {
        release(u);
      }
      assert.ok((await Promise.all(all)).every((r) => r.uri), 'every request got its image');
      assert.equal(net.started.includes(cached), false, 'a disk hit costs no download');
    } finally {
      setMediaDiskLookupForTests(null);
      await openAll();
    }
  });
});

describe('media: caches', () => {
  it('serves a memory hit without a download, and a disk hit once the memory is gone', async () => {
    const net = fakeNet(() => ok(PNG_BYTES));
    setMediaFetcherForTests(net.fetcher);
    const u = url('cached.png');
    const first = await loadMediaImage(u);
    assert.deepEqual(first, { uri: cacheFile(u), attempts: 1 });
    assert.deepEqual(await loadMediaImage(u), { uri: first.uri, fromCache: 'memory', attempts: 0 });
    assert.equal(net.started.length, 1);
    // a new session: same directory, nothing in memory
    clearMediaCaches();
    assert.deepEqual(await loadMediaImage(u), { uri: first.uri, fromCache: 'disk', attempts: 0 });
    assert.equal(net.started.length, 1, 'a disk hit costs no download');
    assert.equal(readFileSync(first.uri!).length, PNG_BYTES.length);
  });

  it('remembers a failure for 30 s, unless asked to bypass it', async () => {
    let now = Date.now();
    let down = true;
    const net = fakeNet(() => (down ? { failure: 'network' } : ok(PNG_BYTES)));
    setMediaFetcherForTests(net.fetcher, () => now);
    const u = url('down.png');
    assert.deepEqual(await loadMediaImage(u), { uri: null, failure: 'network', attempts: 2 });
    assert.equal(net.started.length, 2);
    now += 10_000;
    assert.deepEqual(await loadMediaImage(u), { uri: null, failure: 'network', attempts: 0 }, 'inside the TTL: answered from memory');
    now += 10_000;
    assert.deepEqual(await loadMediaImage(u), { uri: null, failure: 'network', attempts: 0 });
    assert.equal(net.started.length, 2, 'no download inside the TTL');
    // a user-triggered retry does not wait for the TTL
    assert.deepEqual(await loadMediaImage(u, { bypassFailureCache: true }), { uri: null, failure: 'network', attempts: 2 });
    assert.equal(net.started.length, 4);
    now += 29_999;
    assert.deepEqual(await loadMediaImage(u), { uri: null, failure: 'network', attempts: 0 });
    assert.equal(net.started.length, 4);
    now += 1;
    assert.deepEqual(await loadMediaImage(u), { uri: null, failure: 'network', attempts: 2 }, 'the TTL has passed: tried again');
    assert.equal(net.started.length, 6);
    // once it works again the failure is forgotten for good
    down = false;
    assert.deepEqual(await loadMediaImage(u, { bypassFailureCache: true }), { uri: cacheFile(u), attempts: 1 });
    assert.deepEqual(await loadMediaImage(u), { uri: cacheFile(u), fromCache: 'memory', attempts: 0 });
    assert.equal(net.started.length, 7);
  });

  it('names the cache file after the Content-Type, not after the url', async () => {
    const answers: [string, ImageFetchResult][] = [
      ['bare', ok(WEBP_BYTES, 'image/webp')],
      ['photo.JPG', ok(PNG_BYTES, 'image/jpeg')],
      ['says-png.png', ok(PNG_BYTES, 'image/webp')],
      ['stream', ok(PNG_BYTES, 'application/octet-stream')],
      ['exotic', ok(Buffer.from('no known signature here'), 'image/x-exotic')],
    ];
    const net = fakeNet((_call, u) => answers.find(([name]) => u.endsWith(`/${name}`))![1]);
    setMediaFetcherForTests(net.fetcher);
    const expected: [string, string][] = [
      ['bare', 'webp'], // no extension at all: the MIME type decides
      ['photo.JPG', 'jpg'],
      ['says-png.png', 'webp'], // the url's own suffix loses
      ['stream', 'png'], // no usable type: the bytes are sniffed
      ['exotic', 'bin'], // nothing recognisable: still shown, the browser sniffs
    ];
    for (const [name, ext] of expected) {
      const u = url(`mime/${name}`);
      assert.equal((await loadMediaImage(u)).uri, cacheFile(u, ext), name);
    }
    assert.equal(net.started.length, expected.length);
  });

  it('hands SVG out as a data URI and keeps it off the disk', async () => {
    const svgBytes = Buffer.from(SVG_TEXT);
    const net = fakeNet((_call, u) => ok(svgBytes, u.endsWith('stream') ? 'application/octet-stream' : 'image/svg+xml;charset=utf-8'));
    setMediaFetcherForTests(net.fetcher);
    const expected = `data:image/svg+xml;base64,${svgBytes.toString('base64')}`;
    const u = url('logo.svg');
    assert.equal((await loadMediaImage(u)).uri, expected);
    // no type and no suffix either: the markup is sniffed
    assert.equal((await loadMediaImage(url('logo-stream'))).uri, expected);
    assert.deepEqual(readdirSync(dir), [], 'nothing written: the webview resource server will not serve a local .svg');
    // as before, an SVG lives in memory only
    clearMediaCaches();
    assert.deepEqual(await loadMediaImage(u), { uri: expected, attempts: 1 });
    assert.equal(net.started.length, 3);
  });

  it('hands the image out as a data URI when the cache dir cannot be written', async () => {
    // a regular file where the directory should be: unwritable for root and
    // non-root alike (a chmod would not stop root)
    const blocked = path.join(dir, 'not-a-directory');
    writeFileSync(blocked, 'occupied');
    setMediaDir(blocked);
    const net = fakeNet(() => ok(PNG_BYTES, 'image/png'));
    setMediaFetcherForTests(net.fetcher);
    const expected = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
    const u = url('blocked.png');
    const result = await loadMediaImage(u);
    assert.equal(result.uri, expected);
    assert.equal(result.failure, undefined);
    assert.equal(result.attempts, 1);
    // never remembered as a failure: the next request is served at once
    assert.deepEqual(await loadMediaImage(u), { uri: expected, fromCache: 'memory', attempts: 0 });
    assert.equal(net.started.length, 1);
  });

  it('hands the image out as a data URI when the cache dir is read-only', async () => {
    if (process.getuid?.() === 0) {
      return; // root writes through file modes: nothing to test here
    }
    const net = fakeNet(() => ok(PNG_BYTES, 'image/png'));
    setMediaFetcherForTests(net.fetcher);
    const u = url('read-only.png');
    chmodSync(dir, 0o500);
    try {
      const result = await loadMediaImage(u);
      assert.equal(result.uri, `data:image/png;base64,${PNG_BYTES.toString('base64')}`);
      assert.equal(result.failure, undefined);
    } finally {
      chmodSync(dir, 0o700);
    }
    assert.equal(readdirSync(dir).length, 0, 'nothing could be written');
    assert.deepEqual(await loadMediaImage(u), { uri: `data:image/png;base64,${PNG_BYTES.toString('base64')}`, fromCache: 'memory', attempts: 0 });
    assert.equal(net.started.length, 1);
  });

  it('deletes an empty or corrupt cache file and downloads the image again', async () => {
    const empty = url('empty.png');
    const corrupt = url('corrupt.png');
    const legacySvg = url('legacy.svg');
    const switched = url('switched-format.png');
    const foreign = url('foreign.png');
    writeFileSync(cacheFile(empty), '');
    // SYNTHETIC: what a saved challenge page looks like
    writeFileSync(cacheFile(corrupt), '<!DOCTYPE html><title>Just a moment...</title>');
    writeFileSync(cacheFile(legacySvg, 'svg'), SVG_TEXT);
    // the server switched formats once: the copy written last wins
    writeFileSync(cacheFile(switched, 'webp'), PNG_BYTES);
    utimesSync(cacheFile(switched, 'webp'), hoursAgo(48), hoursAgo(48));
    writeFileSync(cacheFile(switched), PNG_BYTES);
    utimesSync(cacheFile(switched), hoursAgo(24), hoursAgo(24));
    // written by another window and perfectly fine: used as is
    writeFileSync(cacheFile(foreign), PNG_BYTES);

    const net = fakeNet(() => ok(PNG_BYTES));
    setMediaFetcherForTests(net.fetcher);
    for (const u of [empty, corrupt, legacySvg]) {
      assert.deepEqual(await loadMediaImage(u), { uri: cacheFile(u), attempts: 1 }, u);
    }
    assert.equal(net.started.length, 3, 'only the unusable entries were downloaded again');
    for (const u of [empty, corrupt, legacySvg]) {
      assert.ok(readFileSync(cacheFile(u)).equals(PNG_BYTES), `${u}: replaced by the fresh copy`);
    }
    assert.equal(existsSync(cacheFile(legacySvg, 'svg')), false, 'legacy svg copy removed');
    assert.deepEqual(await loadMediaImage(switched), { uri: cacheFile(switched), fromCache: 'disk', attempts: 0 });
    assert.equal(existsSync(cacheFile(switched, 'webp')), false, 'superseded copy removed');
    assert.deepEqual(await loadMediaImage(foreign), { uri: cacheFile(foreign), fromCache: 'disk', attempts: 0 });
    assert.equal(net.started.length, 3);
    const expected = [empty, corrupt, legacySvg, switched, foreign].map((u) => path.basename(cacheFile(u))).sort();
    assert.deepEqual(readdirSync(dir).sort(), expected);
  });

  it('downloads again when a file it remembered was removed by another window', async () => {
    const net = fakeNet(() => ok(PNG_BYTES));
    setMediaFetcherForTests(net.fetcher);
    const u = url('evicted-elsewhere.png');
    await loadMediaImage(u);
    rmSync(cacheFile(u));
    assert.deepEqual(await loadMediaImage(u), { uri: cacheFile(u), attempts: 1 });
    assert.equal(net.started.length, 2);
    assert.ok(existsSync(cacheFile(u)));
  });

  it('refetches a disk entry older than 7 days and keeps the younger ones', async () => {
    const net = fakeNet(() => ok(PNG_BYTES));
    setMediaFetcherForTests(net.fetcher);
    const stale = url('stale.png');
    const fresh = url('fresh.png');
    await loadMediaImage(stale);
    await loadMediaImage(fresh);
    utimesSync(cacheFile(stale), hoursAgo(8 * 24), hoursAgo(8 * 24));
    utimesSync(cacheFile(fresh), hoursAgo(6 * 24), hoursAgo(6 * 24));
    clearMediaCaches(); // a new session
    assert.deepEqual(await loadMediaImage(fresh), { uri: cacheFile(fresh), fromCache: 'disk', attempts: 0 });
    assert.deepEqual(await loadMediaImage(stale), { uri: cacheFile(stale), attempts: 1 });
    assert.equal(net.started.length, 3);
    // rewritten, hence young again
    clearMediaCaches();
    assert.deepEqual(await loadMediaImage(stale), { uri: cacheFile(stale), fromCache: 'disk', attempts: 0 });
  });

  it('shows the stale copy when refreshing it fails, instead of a broken image', async () => {
    let down = false;
    const net = fakeNet(() => (down ? { failure: 'http', status: 503 } : ok(PNG_BYTES)));
    setMediaFetcherForTests(net.fetcher);
    const u = url('old-logo.png');
    await loadMediaImage(u);
    utimesSync(cacheFile(u), hoursAgo(8 * 24), hoursAgo(8 * 24));
    clearMediaCaches();
    down = true;
    assert.deepEqual(await loadMediaImage(u), { uri: cacheFile(u), fromCache: 'disk', attempts: 2 });
    assert.equal(net.started.length, 3);
    // the failed refresh is remembered like any failure: no hammering for 30 s
    assert.deepEqual(await loadMediaImage(u), { uri: cacheFile(u), fromCache: 'disk', attempts: 0 });
    assert.equal(net.started.length, 3);
  });

  it('keeps at most 300 images in memory, dropping the least recently used', async () => {
    const net = fakeNet(() => ok(PNG_BYTES));
    setMediaFetcherForTests(net.fetcher);
    const urls = Array.from({ length: 300 }, (_, i) => url(`lru-${i}.png`));
    for (const u of urls) {
      await loadMediaImage(u);
    }
    assert.equal(net.started.length, 300);
    // using the first entry makes the second one the least recently used
    assert.equal((await loadMediaImage(urls[0]!)).fromCache, 'memory');
    await loadMediaImage(url('one-more.png')); // one entry too many: the second one goes
    assert.equal((await loadMediaImage(urls[1]!)).fromCache, 'disk', 'evicted from memory, still on disk');
    assert.equal((await loadMediaImage(urls[0]!)).fromCache, 'memory');
    assert.equal((await loadMediaImage(urls[299]!)).fromCache, 'memory');
    assert.equal((await loadMediaImage(url('one-more.png'))).fromCache, 'memory');
    assert.equal(net.started.length, 301, 'nothing was downloaded again');
  });

  it('keeps the disk cache under 64 MB, dropping the oldest written files first', async () => {
    const MiB = 1024 * 1024;
    // SYNTHETIC: 65 one-mebibyte "images" written straight into the cache dir,
    // as other windows would have left them. Sparse files: the test needs
    // neither the 65 MB of content nor the disk space.
    const seeds = Array.from({ length: 65 }, (_, i) => {
      const file = path.join(dir, `${sha1(`seed-${i}`)}.png`);
      writeFileSync(file, '');
      truncateSync(file, MiB);
      const at = hoursAgo(65 - i);
      utimesSync(file, at, at);
      return file;
    });
    const bystander = path.join(dir, 'README.txt');
    writeFileSync(bystander, 'not ours to touch');
    const youngTemp = path.join(dir, '.tmp-abc-1');
    const oldTemp = path.join(dir, '.tmp-abc-2');
    writeFileSync(youngTemp, 'x');
    writeFileSync(oldTemp, 'x');
    utimesSync(oldTemp, hoursAgo(48), hoursAgo(48));

    const net = fakeNet(() => ok(PNG_BYTES));
    setMediaFetcherForTests(net.fetcher);
    const fresh = url('trigger.png');
    await loadMediaImage(fresh); // the first write of a session runs the eviction pass
    await waitFor('the two oldest entries evicted', () => !existsSync(seeds[0]!) && !existsSync(seeds[1]!));
    // 65 MiB plus one small image: two of the oldest go, everything younger stays
    assert.ok(seeds.slice(2).every((file) => existsSync(file)), 'younger entries kept');
    assert.ok(existsSync(cacheFile(fresh)), 'the new image survives');
    const total = readdirSync(dir)
      .filter((name) => /^[0-9a-f]{40}\.[a-z0-9]+$/.test(name))
      .reduce((sum, name) => sum + statSync(path.join(dir, name)).size, 0);
    assert.ok(total <= 64 * MiB, `cache is ${(total / MiB).toFixed(1)} MiB`);
    assert.ok(existsSync(bystander), 'unrelated files are left alone');
    assert.ok(existsSync(youngTemp), 'a young temp file may belong to a write in progress');
    assert.equal(existsSync(oldTemp), false, 'the leftover of a dead write is swept');
  });

  it('getMediaImage: the legacy wrapper hands back the uri alone', async () => {
    const net = fakeNet((call) => (call === 0 ? ok(PNG_BYTES) : { failure: 'http', status: 404 }));
    setMediaFetcherForTests(net.fetcher);
    assert.equal(await getMediaImage(url('ok.png')), cacheFile(url('ok.png')));
    assert.equal(await getMediaImage(url('missing.png')), null);
    assert.equal(await getMediaImage('https://evil.example/x.png'), null);
    assert.equal(mediaDir(), dir);
  });
});
