/**
 * Engine half of the media pipeline: the parked-page fetch that classifies its
 * failures, and the single-flight initialisation of that page. Everything runs
 * offline — the "parked page" is a stand-in whose evaluate() runs the real
 * in-page function under Node, with fetch swapped out per test. The session
 * context the page lives in is injected directly: nothing is launched here
 * (the launching itself is covered by tests/engine).
 */
import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { engine } from '../../src/hltv/engine';
import type { ImageFetchResult } from '../../src/hltv/engine';

type Evaluate = (fn: (arg: unknown) => unknown, arg: unknown) => Promise<unknown>;

/** Enough of playwright's Page for ensureFetchPage() and fetchImage(). */
interface FakePage {
  isClosed: () => boolean;
  goto: () => Promise<void>;
  content: () => Promise<string>;
  url: () => string;
  waitForTimeout: () => Promise<void>;
  reload: () => Promise<void>;
  close: () => Promise<void>;
  evaluate: Evaluate;
}

/** Enough of playwright's BrowserContext for parkFetchPage(): the session context. */
interface FakeContext {
  pages: () => FakePage[];
  newPage: () => Promise<FakePage>;
}

interface EngineInternals {
  fetchPage: FakePage | null;
  context: FakeContext | null;
  ensureFetchPage: () => Promise<FakePage>;
}

const eng = engine as unknown as EngineInternals;
const debugFlag = engine.constructor as unknown as { debug: boolean };

// SYNTHETIC url: the host is real because the code under test is an hltv
// fetch; the path is made up and never requested.
const IMAGE_URL = 'https://img-cdn.hltv.org/synthetic/logo.png';

function fakePage(): FakePage {
  return {
    isClosed: () => false,
    goto: async () => undefined,
    // SYNTHETIC: any challenge-free hltv.org document is a valid parking spot
    content: async () => '<html><body>rss feed</body></html>',
    url: () => 'https://www.hltv.org/rss/news',
    waitForTimeout: async () => undefined,
    reload: async () => undefined,
    close: async () => undefined,
    evaluate: (fn, arg) => Promise.resolve(fn(arg)),
  };
}

/** A session context whose every newPage() opens a fresh stand-in page; it holds no page of its own. */
function fakeContext(shape: (page: FakePage) => void = () => undefined): { context: FakeContext; pages: FakePage[] } {
  const pages: FakePage[] = [];
  const context: FakeContext = {
    pages: () => [],
    newPage: async () => {
      const page = fakePage();
      shape(page);
      pages.push(page);
      return page;
    },
  };
  return { context, pages };
}

/** Puts the engine in the given state for the duration of run(). */
async function withEngine<T>(patch: Partial<EngineInternals>, run: () => Promise<T>): Promise<T> {
  const saved: Partial<EngineInternals> = { fetchPage: eng.fetchPage, context: eng.context };
  Object.assign(eng, patch);
  try {
    return await run();
  } finally {
    Object.assign(eng, saved);
  }
}

async function withFetch<T>(fake: typeof fetch, run: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = fake;
  try {
    return await run();
  } finally {
    globalThis.fetch = real;
  }
}

type Credentials = 'omit' | 'include';

/** fetch() stand-in: records the credential mode of every request. */
function fetchRecorder(
  answer: (mode: Credentials, signal: AbortSignal) => Response | Promise<Response>,
): { fake: typeof fetch; calls: Credentials[] } {
  const calls: Credentials[] = [];
  const fake: typeof fetch = async (_input, init) => {
    const mode = (init?.credentials ?? 'same-origin') as Credentials;
    calls.push(mode);
    return answer(mode, init?.signal as AbortSignal);
  };
  return { fake, calls };
}

function turn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test('ensureFetchPage: concurrent callers share one park instead of each opening a page', async () => {
  // hold the navigation so every caller arrives while the first park is in flight
  let arrive!: () => void;
  const gate = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  const { context, pages } = fakeContext((page) => {
    page.goto = () => gate;
  });
  await withEngine({ context, fetchPage: null }, async () => {
    const callers = Array.from({ length: 5 }, () => eng.ensureFetchPage());
    await turn();
    assert.equal(pages.length, 1, 'one page, for five callers');
    arrive();
    const parked = await Promise.all(callers);
    assert.equal(parked.length, 5);
    assert.ok(parked.every((page) => page === pages[0]), 'everyone gets the same page');
    assert.equal(pages.length, 1);
    // from now on the parked page is handed out without touching the browser
    assert.equal(await eng.ensureFetchPage(), pages[0]);
    assert.equal(pages.length, 1);
    // a page that died is replaced by exactly one new park
    pages[0].isClosed = () => true;
    assert.equal(await eng.ensureFetchPage(), pages[1]);
    assert.equal(pages.length, 2);
  });
});

test('ensureFetchPage: a failed park reaches every caller and is retried by the next one', async () => {
  // SYNTHETIC: the Cloudflare interstitial for as long as clearance is missing
  let challenged = true;
  const { context, pages } = fakeContext((page) => {
    page.content = async () => (challenged ? '<html><title>Just a moment...</title></html>' : '<html><body>rss feed</body></html>');
  });
  await withEngine({ context, fetchPage: null }, async () => {
    // a park that somehow succeeds shows up as a non-error message instead
    const callers = Array.from({ length: 4 }, () =>
      eng.ensureFetchPage().then(
        (): string => 'parked',
        (e: Error): string => e.message,
      ),
    );
    const messages = await Promise.all(callers);
    assert.equal(pages.length, 1, 'the four callers waited on one park');
    for (const message of messages) {
      assert.match(message, /stuck on Cloudflare challenge/);
    }
    assert.equal(eng.fetchPage, null);
    challenged = false;
    assert.equal(await eng.ensureFetchPage(), pages[1]);
    assert.equal(pages.length, 2);
  });
});

test('fetchImage: returns body + Content-Type, credentials omitted first', async () => {
  const { fake, calls } = fetchRecorder(
    async () => new Response(new Uint8Array([1, 2, 3, 255]), { headers: { 'content-type': 'image/png' } }),
  );
  await withEngine({ fetchPage: fakePage() }, async () => {
    const result = await withFetch(fake, () => engine.fetchImage(IMAGE_URL));
    assert.deepEqual(result, { base64: Buffer.from([1, 2, 3, 255]).toString('base64'), contentType: 'image/png' });
    assert.deepEqual(calls, ['omit']);
  });
});

test('fetchImage: falls back to a credentialed request when the plain one is refused', async () => {
  // SYNTHETIC: what the site does for same-origin assets behind cf_clearance
  const { fake, calls } = fetchRecorder((mode) =>
    mode === 'omit'
      ? new Response('forbidden', { status: 403, headers: { 'content-type': 'text/html' } })
      : new Response(new Uint8Array([9, 8]), { headers: { 'content-type': 'image/gif' } }),
  );
  await withEngine({ fetchPage: fakePage() }, async () => {
    const result = await withFetch(fake, () => engine.fetchImage(IMAGE_URL));
    assert.deepEqual(result, { base64: Buffer.from([9, 8]).toString('base64'), contentType: 'image/gif' });
    assert.deepEqual(calls, ['omit', 'include']);
  });
});

test('fetchImage: base64-encodes bodies larger than one chunk without corrupting them', async () => {
  // three full 32 KiB chunks plus a remainder, walking every byte value
  const body = new Uint8Array(3 * 0x8000 + 5).map((_, i) => (i * 7) % 256);
  const { fake } = fetchRecorder(async () => new Response(body, { headers: { 'content-type': 'image/webp' } }));
  await withEngine({ fetchPage: fakePage() }, async () => {
    const result = await withFetch(fake, () => engine.fetchImage(IMAGE_URL));
    assert.deepEqual(result, { base64: Buffer.from(body).toString('base64'), contentType: 'image/webp' });
  });
});

test('fetchImage: classifies what went wrong so the cache can decide whether to retry', async () => {
  const cases: { name: string; answer: (mode: Credentials) => Response | Promise<Response>; expected: ImageFetchResult }[] = [
    {
      name: 'a 4xx carries its status',
      answer: () => new Response('nope', { status: 404 }),
      expected: { failure: 'http', status: 404 },
    },
    {
      name: 'a 5xx carries its status',
      answer: () => new Response('later', { status: 503 }),
      expected: { failure: 'http', status: 503 },
    },
    {
      name: 'a non-image body is invalid',
      answer: () => new Response('<!DOCTYPE html><title>Just a moment...</title>', { headers: { 'content-type': 'text/html' } }),
      expected: { failure: 'invalid' },
    },
    {
      name: 'a network error on both attempts is a network failure',
      answer: () => Promise.reject(new TypeError('Failed to fetch')),
      expected: { failure: 'network' },
    },
    {
      name: 'a network error on the credentialed retry does not hide the status the first attempt got',
      answer: (mode) =>
        mode === 'omit' ? new Response('gone', { status: 404 }) : Promise.reject(new TypeError('Failed to fetch')),
      expected: { failure: 'http', status: 404 },
    },
  ];
  await withEngine({ fetchPage: fakePage() }, async () => {
    for (const c of cases) {
      const { fake, calls } = fetchRecorder(c.answer);
      const result = await withFetch(fake, () => engine.fetchImage(IMAGE_URL));
      assert.deepEqual(result, c.expected, c.name);
      assert.deepEqual(calls, ['omit', 'include'], c.name);
    }
  });
});

test('fetchImage: reports a timeout once the in-page timer aborts the request', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // like the real fetch: an aborted signal rejects at once, a live one waits
  const { fake, calls } = fetchRecorder((_mode, signal) => {
    if (signal.aborted) {
      return Promise.reject(new DOMException('This operation was aborted', 'AbortError'));
    }
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')), {
        once: true,
      });
    });
  });
  await withEngine({ fetchPage: fakePage() }, async () => {
    let settled = false;
    const pending = withFetch(fake, () => engine.fetchImage(IMAGE_URL, 15000)).then((r) => {
      settled = true;
      return r;
    });
    await turn();
    assert.deepEqual(calls, ['omit']);
    t.mock.timers.tick(14999);
    await turn();
    assert.equal(settled, false, 'still waiting one millisecond before the deadline');
    t.mock.timers.tick(1);
    assert.deepEqual(await pending, { failure: 'timeout' });
    assert.deepEqual(calls, ['omit', 'include']);
  });
});

test('fetchImage: never rejects — a lost evaluate or a missing parked page is a network failure', async () => {
  const lost = fakePage();
  lost.evaluate = async () => {
    throw new Error('Execution context was destroyed');
  };
  await withEngine({ fetchPage: lost }, async () => {
    assert.deepEqual(await engine.fetchImage(IMAGE_URL), { failure: 'network' });
  });
  const broken: FakeContext = {
    pages: () => [],
    newPage: async () => {
      throw new Error('Target closed');
    },
  };
  await withEngine({ context: broken, fetchPage: null }, async () => {
    assert.deepEqual(await engine.fetchImage(IMAGE_URL), { failure: 'network' });
    assert.deepEqual(await engine.fetchImageBase64(IMAGE_URL), null);
  });
});

test('fetchImage: leaves the per-attempt reasons on the page for the dev scripts (debug only)', async () => {
  const { fake } = fetchRecorder((mode) => new Response('nope', { status: mode === 'omit' ? 403 : 404 }));
  const reasons = globalThis as unknown as { __hltvImgErr?: string[] };
  await withEngine({ fetchPage: fakePage() }, async () => {
    debugFlag.debug = true;
    try {
      await withFetch(fake, () => engine.fetchImage(IMAGE_URL));
      assert.deepEqual(reasons.__hltvImgErr, ['omit:HTTP403', 'include:HTTP404']);
    } finally {
      debugFlag.debug = false;
      delete reasons.__hltvImgErr;
    }
    await withFetch(fake, () => engine.fetchImage(IMAGE_URL));
    assert.equal(reasons.__hltvImgErr, undefined);
  });
});

test('fetchImageBase64: the legacy view kept for the dev probe scripts', async () => {
  const { fake } = fetchRecorder(() => new Response(new Uint8Array([5, 6]), { headers: { 'content-type': 'image/png' } }));
  await withEngine({ fetchPage: fakePage() }, async () => {
    const b64 = await withFetch(fake, () => engine.fetchImageBase64(IMAGE_URL));
    assert.equal(b64, Buffer.from([5, 6]).toString('base64'));
  });
});
