/**
 * Session model of the browser engine: one persistent profile, one shared
 * headless context, blocked → verify → resume. Everything runs offline — the
 * browser is the stand-in in tests/helpers/fake-playwright.cjs and every wait
 * runs on its fake clock — so there is no network and no real browser. The
 * hltv.org URLs below name real pages but are never requested: the engine
 * only hands them to goto() of the stand-in.
 */
import * as assert from 'node:assert/strict';
import { test, afterEach } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
// the stand-in for 'playwright-core' must be evaluated before the engine: it hooks Module._load
import * as fake from '../helpers/fake-playwright.cjs';
import { HltvEngine, engineTiming } from '../../src/hltv/engine';
import type { EngineStatus } from '../../src/hltv/engine';
import { t } from '../../src/i18n';

// the engine's clock and pauses run on the fake clock
engineTiming.now = () => fake.clock.now;
engineTiming.sleep = async (ms) => {
  fake.clock.advance(ms);
};

const MATCHES = 'https://www.hltv.org/matches';
const RESULTS = 'https://www.hltv.org/results';
const EVENTS = 'https://www.hltv.org/events';
const PARKED = 'https://www.hltv.org/rss/news';
const CSS = 'https://www.hltv.org/css/synthetic.min.css';
// SYNTHETIC: the hosts are real because that is what the code under test
// addresses; the paths are made up and never requested
const SCOREBOT = 'https://scorebot-lb.hltv.org/socket.io/?EIO=4&transport=polling';
const IMAGE_URL = 'https://img-cdn.hltv.org/synthetic/logo.png';

const CF_REQUIRED = 'Cloudflare verification required';
/** The nav link isRealSite() accepts a page by (F9). */
const REAL_NAV = 'href="/matches"';
/** The stand-in binary's UA for a major version, headless token sanitized. */
const ua = (major: number): string =>
  `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
/** The time a challenge gets to clear before the session counts as blocked. */
const BLOCKED_WAIT = 20_000;
/** The time after an episode in which no second one starts. */
const COOLDOWN = 120_000;

interface Launch {
  dir: string;
  headless: boolean;
  options: Record<string, unknown>;
}

interface FakeContext {
  launch: Launch;
  closed: boolean;
  cookiesAdded: unknown[];
  /** every CDP call the engine made on the context's session: setWindowBounds and the like */
  bounds: { method: string; params: unknown; page: unknown }[];
  close: () => Promise<void>;
}

interface FakePage {
  url: () => string;
  isClosed: () => boolean;
  context: () => FakeContext;
}

interface StatusEvent {
  status: EngineStatus;
  reason: string;
  at: number;
}

interface Sandbox {
  engine: HltvEngine;
  /** the extension global storage the engine was pointed at */
  dir: string;
  /** an empty HOME: no Chrome for Testing is found unless a test plants one */
  home: string;
  events: StatusEvent[];
  /** the statuses so far, live */
  statuses: EngineStatus[];
}

const settings = (values: Record<string, unknown>): void => {
  (vscode.workspace as unknown as { __configuration: Record<string, unknown> }).__configuration = values;
};

const realHome = process.env.HOME;
const realWarning = vscode.window.showWarningMessage;
const realError = vscode.window.showErrorMessage;
const roots: string[] = [];
/** Every showWarningMessage() call of the current test, as its list of items. */
const warnings: string[][] = [];
/** Every showErrorMessage() call of the current test (first item only). */
const errors: string[] = [];

/** Routes the message boxes of the current test into warnings / errors. */
function recordMessages(): void {
  type WarningBox = typeof vscode.window.showWarningMessage;
  type ErrorBox = typeof vscode.window.showErrorMessage;
  vscode.window.showWarningMessage = (async (...items: string[]) => {
    warnings.push(items);
    return undefined;
  }) as unknown as WarningBox;
  vscode.window.showErrorMessage = (async (message: string) => {
    errors.push(message);
    return undefined;
  }) as unknown as ErrorBox;
}

function sandbox(): Sandbox {
  fake.reset();
  warnings.length = 0;
  errors.length = 0;
  recordMessages();
  settings({});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hltv-engine-test-'));
  roots.push(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  process.env.HOME = home;
  const dir = path.join(root, 'storage');
  const engine = new HltvEngine();
  engine.setStoragePath(dir);
  const events: StatusEvent[] = [];
  const statuses: EngineStatus[] = [];
  engine.onStatus((status, reason) => {
    statuses.push(status);
    events.push({ status, reason, at: fake.clock.now });
  });
  return { engine, dir, home, events, statuses };
}

afterEach(() => {
  process.env.HOME = realHome;
  vscode.window.showWarningMessage = realWarning;
  vscode.window.showErrorMessage = realError;
  while (roots.length) {
    fs.rmSync(roots.pop() as string, { recursive: true, force: true });
  }
});

/** A Chrome for Testing binary in the given layout under HOME (an empty file where detectChromeForTesting() looks). */
function plant(home: string, root: string, version: string): string {
  const file = path.join(home, root, `linux-${version}`, 'chrome-linux64', 'chrome');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  return file;
}

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Lets the engine run on until the condition holds; bounded, so a hang fails instead of blocking. */
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; !condition(); i++) {
    assert.ok(i < 5000, 'the engine did not reach the expected state');
    await turn();
  }
}

/** Launches that start a session or a window; the UA probe (which cannot set the UA yet) is not one. */
const sessions = (): Launch[] => fake.state.launches.filter((l) => l.options.userAgent !== undefined);
/** Launches of a verification window. */
const windows = (): Launch[] => fake.state.launches.filter((l) => !l.headless);
const liveContexts = (): FakeContext[] => fake.state.contexts.filter((c: FakeContext) => !c.closed);
/** Page loads of the headless session (the window's own navigation excluded). */
const headlessLoads = (): string[] =>
  fake.state.navigations.filter((n) => n.context.launch.headless).map((n) => n.url);
const windowContext = (): FakeContext =>
  fake.state.contexts.filter((c: FakeContext) => !c.launch.headless).at(-1) as FakeContext;

/** Holds the window's navigation until release(); then the site script decides what the user sees. */
function windowGate(): { release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  fake.state.onGoto = (_url: string, page: FakePage) => (page.context().launch.headless ? undefined : gate);
  return {
    release: () => {
      fake.state.onGoto = null;
      release();
    },
  };
}

/** Holds the window's navigation until release(); one poll later the user gives up and closes it. */
function windowHeldByUser(): { release: () => void } {
  const held = windowGate();
  return {
    release: () => {
      fake.state.onWait = (_ms: number, page: FakePage) => {
        fake.state.onWait = null;
        return page.context().close();
      };
      held.release();
    },
  };
}

/**
 * The human's click on a window that already exists (the session window):
 * every clearance poll of that window (1 s) waits for click(). A load's own
 * challenge wait (2 s polls) is not held, so it still times out into a block.
 */
function humanClick(): { click: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holding = true;
  fake.state.onWait = (ms: number, page: FakePage) => {
    if (!holding || page.context().launch.headless || ms !== 1000) {
      return undefined;
    }
    return gate;
  };
  return {
    click: () => {
      holding = false;
      fake.state.onWait = null;
      release();
    },
  };
}

/**
 * Nobody answers a window that already exists: its first clearance poll
 * waits until release(), and then the user closes the window.
 */
function unanswered(): { release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holding = true;
  fake.state.onWait = (ms: number, page: FakePage) => {
    if (!holding || page.context().launch.headless || ms !== 1000) {
      return undefined;
    }
    holding = false;
    return gate.then(() => page.context().close());
  };
  return { release };
}

type Mode = 'omit' | 'include';

/** fetch() stand-in for the in-page helpers: a fresh Response per call, recording the credential mode. */
function fetchRecorder(answer: () => Response): { fake: typeof fetch; calls: Mode[] } {
  const calls: Mode[] = [];
  const fakeFetch = (async (_input: unknown, init?: RequestInit) => {
    calls.push((init?.credentials ?? 'same-origin') as Mode);
    return answer();
  }) as unknown as typeof fetch;
  return { fake: fakeFetch, calls };
}

async function withFetch<T>(fakeFetch: typeof fetch, run: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = fakeFetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = real;
  }
}

/** What a load ended as: 'loaded', or the error message it rejected with. */
const outcome = (load: Promise<string>): Promise<string> => load.then(() => 'loaded', (e: Error) => e.message);

test('nothing is launched before the first request; the first getHtml brings up one headless session on a profile under the storage path', async () => {
  const { engine, dir, events, statuses } = sandbox();
  assert.equal(fake.state.launches.length, 0);

  const html = await engine.getHtml(MATCHES);

  assert.ok(html.includes(REAL_NAV));
  // The UA is a launch option (F2/F3): the binary's genuine one is read in a
  // short-lived launch of the same recipe first, then the session starts.
  assert.equal(fake.state.launches.length, 2, 'one UA probe, one session');
  const [probe, session] = fake.state.launches;
  assert.equal(probe.options.userAgent, undefined);
  assert.deepEqual(Object.keys(probe.options).sort(), ['channel', 'headless', 'ignoreDefaultArgs']);
  assert.equal(fake.state.contexts[0].closed, true, 'the probe context is gone before the session starts');
  assert.equal(fake.state.contexts[1].closed, false);

  const profile = path.join(dir, 'browser-profile', 'google-chrome');
  assert.equal(session.dir, profile);
  assert.equal(probe.dir, profile, 'the probe runs on the very profile the session then uses');
  assert.ok(fs.statSync(profile).isDirectory(), 'the profile directory is created on first use');
  assert.equal(session.headless, true);
  assert.equal(session.options.userAgent, ua(153), "the binary's UA, headless token sanitized");
  assert.equal(session.options.channel, 'chrome', 'no Chrome for Testing under an empty HOME: the system Chrome channel');
  // the recipe is Playwright's defaults plus the above — none of the old
  // args, headers or overrides (F5/F6)
  assert.deepEqual(Object.keys(session.options).sort(), ['channel', 'headless', 'ignoreDefaultArgs', 'userAgent']);
  assert.deepEqual(session.options.ignoreDefaultArgs, ['--enable-automation']);
  assert.deepEqual(fake.state.forbidden, []);
  assert.deepEqual(
    events.map((e) => [e.status, e.reason]),
    [
      ['launching', `headless session on ${path.join(dir, 'browser-profile')}`],
      ['ready', 'Google Chrome'],
      ['navigating', MATCHES],
    ],
  );
  assert.deepEqual(statuses, ['launching', 'ready', 'navigating']);
});

test('browser preference: configured path → Chrome for Testing (~/chrome before the puppeteer cache) → Google Chrome → Edge → bundled Chromium', async () => {
  // auto-detect: two Chrome for Testing installs, the newer one in the cache layout
  let box = sandbox();
  const verified = plant(box.home, 'chrome', '153.0.8010.47');
  plant(box.home, path.join('.cache', 'puppeteer', 'chrome'), '154.0.2000.0');
  await box.engine.getHtml(MATCHES);
  let session = sessions()[0];
  assert.equal(session.options.executablePath, verified, '~/chrome wins over a newer binary in the cache: it is the verified one (F1)');
  assert.equal(session.options.channel, undefined);
  assert.equal(session.dir, path.join(box.dir, 'browser-profile', 'chrome-for-testing-153.0.8010.47'));
  assert.equal(session.options.userAgent, ua(153), 'the UA follows the binary actually launched');
  assert.equal(fake.state.launches.length, 2, 'the first choice worked: nothing else was tried');

  // a configured binary comes first and gets a profile of its own
  box = sandbox();
  const configured = '/opt/chrome-for-testing/120.0.6099.109/chrome';
  settings({ browserPath: configured });
  plant(box.home, 'chrome', '153.0.8010.47');
  await box.engine.getHtml(MATCHES);
  session = sessions()[0];
  assert.equal(fake.state.launches[0].options.executablePath, configured);
  assert.equal(session.dir, path.join(box.dir, 'browser-profile', 'configured-120.0.6099.109'));
  assert.equal(session.options.userAgent, ua(120));
  assert.equal(fake.state.launches.length, 2);

  // the whole ladder when nothing works, in order
  box = sandbox();
  const testing = plant(box.home, 'chrome', '153.0.8010.47');
  fake.state.onLaunch = () => {
    throw new Error("Executable doesn't exist");
  };
  await assert.rejects(box.engine.getHtml(MATCHES), (e: Error) => {
    assert.ok(e.message.includes(t('engine.noBrowser')));
    // the ladder lines follow the headline (which names the browsers too)
    const ladder = e.message.slice(e.message.indexOf('\n'));
    let last = -1;
    for (const label of [`Chrome for Testing (${testing})`, 'Google Chrome', 'Microsoft Edge', 'Chromium (Playwright-managed)']) {
      const at = ladder.indexOf(label);
      assert.ok(at > last, `${label} is reported in ladder order`);
      last = at;
    }
    return true;
  });
  assert.deepEqual(
    fake.state.launches.map((l) => l.options.executablePath ?? l.options.channel ?? 'bundled'),
    [testing, 'chrome', 'msedge', 'bundled'],
  );
  assert.deepEqual(box.statuses, ['launching', 'error']);
  assert.deepEqual(errors, [t('engine.noBrowser')], 'the "no browser" box, once');

  // a choice that stops working is skipped, and the one that worked is remembered
  box = sandbox();
  plant(box.home, 'chrome', '153.0.8010.47');
  fake.state.onLaunch = (launch: Launch) => {
    if (launch.options.executablePath) {
      throw new Error("Executable doesn't exist");
    }
  };
  await box.engine.getHtml(MATCHES);
  assert.equal(sessions()[0].options.channel, 'chrome');
  assert.equal(sessions()[0].dir, path.join(box.dir, 'browser-profile', 'google-chrome'));
  const before = fake.state.launches.length;
  await liveContexts()[0].close();
  assert.ok((await box.engine.getHtml(MATCHES)).includes(REAL_NAV));
  assert.equal(fake.state.launches.length, before + 1, 'one launch for the relaunch');
  assert.equal(fake.state.launches.at(-1).options.channel, 'chrome', 'straight to the attempt that worked: no failed attempt, no new UA probe');
});

test('ten sequential loads share one context and one navigation page, a throttle gap apart', async () => {
  const { engine } = sandbox();
  const urls = Array.from({ length: 10 }, (_, i) => `https://www.hltv.org/results?offset=${i * 100}`);
  for (const url of urls) {
    assert.ok((await engine.getHtml(url)).includes(REAL_NAV));
  }
  assert.equal(sessions().length, 1, 'one session context for ten loads');
  assert.equal(fake.state.newPages.length, 0, "the context's initial blank page is the navigation page");
  const loads = fake.state.navigations;
  assert.deepEqual(
    loads.map((n) => n.url),
    urls,
  );
  assert.ok(loads.every((n) => n.page === loads[0].page), 'always the same page');
  for (let i = 1; i < loads.length; i++) {
    const gap = loads[i].at - loads[i - 1].at;
    assert.ok(gap >= 1500 && gap < 3000, `a politeness gap of ${gap} ms before load ${i}`);
  }
});

test('loads requested at the same time run strictly one at a time', async () => {
  const { engine } = sandbox();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = true;
  fake.state.onGoto = () => (held ? gate : undefined);
  const urls = [RESULTS, EVENTS, MATCHES];
  const loads = urls.map((url) => engine.getHtml(url));
  await until(() => fake.state.navigations.length === 1);
  for (let i = 0; i < 5; i++) {
    await turn();
  }
  assert.equal(fake.state.navigations.length, 1, 'the other two wait for the running navigation');
  held = false;
  release();
  const out = await Promise.all(loads);
  assert.ok(out.every((html) => html.includes(REAL_NAV)));
  assert.deepEqual(
    fake.state.navigations.map((n) => n.url),
    urls,
    'in request order',
  );
  const gap = fake.state.navigations[1].at - fake.state.navigations[0].at;
  assert.ok(gap >= 1500 && gap < 3500, `the next load keeps the politeness gap (${gap} ms)`);
});

test('a challenge nobody answers: bounded wait, blocked reported, one window on the blocked page, the load fails when the user closes it', async () => {
  const { engine, events, statuses } = sandbox();
  // SYNTHETIC (F4/F11): every page shows the interstitial, headless and headful
  fake.state.site = () => false;
  // the window stays open until the test lets its navigation go (the user is looking at it)
  const user = windowHeldByUser();
  const loads = [MATCHES, RESULTS, EVENTS].map((url) => outcome(engine.getHtml(url)));
  await until(() => windows().length === 1);

  // declared blocked after the bounded wait, not before, and the window goes to the blocked url
  const block = events.find((e) => e.status === 'blocked') as StatusEvent;
  assert.equal(block.at - fake.state.navigations[0].at, BLOCKED_WAIT);
  assert.deepEqual(
    fake.state.navigations.map((n) => n.url),
    [MATCHES, MATCHES],
  );
  assert.equal(events.at(-1)?.status, 'verifying');
  assert.equal(windows()[0].dir, sessions()[0].dir, 'the window opens the session profile, no other');
  assert.ok(fake.state.front.length >= 1, 'the window is put in front of the user right away');
  assert.deepEqual(windowContext().bounds.at(-1)?.params, { windowId: 1, bounds: { windowState: 'normal' } }, 'a human is needed: the window is restored, not kept small');
  await turn();
  await turn();
  assert.equal(fake.state.navigations.length, 2, 'the two loads requested behind the blocked one have not started');

  // the user closes the window: the wait ends with it (two polls in, not after ten minutes)
  user.release();
  assert.deepEqual(await Promise.all(loads), [CF_REQUIRED, CF_REQUIRED, CF_REQUIRED]);
  assert.equal(windowContext().closed, true);
  assert.equal(liveContexts().length, 0, 'nothing is relaunched behind the user’s back');
  assert.equal(fake.state.launches.length, 3, 'no headless relaunch, no second window');
  assert.deepEqual(statuses, [
    'launching',
    'ready',
    'navigating',
    'blocked',
    'verifying',
    'error',
    'blocked', // the load queued behind the blocked one is refused
    'blocked', // and the next one
  ]);
  assert.deepEqual(warnings, [[t('cf.verifyPrompt'), t('cf.verifyNow')]]);

  // inside the backoff a load is refused outright — no challenge page is
  // loaded (F11: do not hammer), a stylesheet is not even tried, and the
  // user is not asked again
  const loadsSoFar = fake.state.navigations.length;
  await assert.rejects(engine.getHtml(RESULTS), new RegExp(CF_REQUIRED));
  assert.equal(await engine.getText(CSS), '');
  assert.equal(fake.state.navigations.length, loadsSoFar);
  assert.equal(fake.state.launches.length, 3);
  assert.equal(warnings.length, 1, 'one warning for the whole block');
  await assert.rejects(engine.contextFetch(SCOREBOT), new RegExp(CF_REQUIRED));
  assert.equal(fake.state.navigations.length, loadsSoFar, 'nothing is parked for a known-blocked session either');

  // after the backoff the next request opens a window again (a human was
  // needed once) and, the site now letting it through, loads normally
  fake.state.site = () => true;
  fake.clock.advance(COOLDOWN + 1);
  assert.ok((await engine.getHtml(RESULTS)).includes(REAL_NAV));
  assert.equal(windows().length, 2);
  assert.deepEqual(statuses.slice(8), ['blocked', 'launching', 'ready', 'navigating']);
  const settled = windowContext().bounds.at(-1)?.params as { bounds: Record<string, unknown> };
  assert.equal(settled.bounds.windowState, 'normal');
  assert.ok((settled.bounds.width as number) <= 600, 'and goes back to a small window');
});

test('verification: the blocked page is what the human is shown; once cleared the load answers with that very page and the window is the session', async () => {
  const { engine, dir, statuses } = sandbox();
  // SYNTHETIC (F3/F4/F8): headless is challenged; the window shows the real site once a human has cleared it
  let acceptWindow = false;
  fake.state.site = (_url: string, page: FakePage) => (page.context().launch.headless ? false : acceptWindow);
  const human = humanClick();
  const first = engine.getHtml(MATCHES);
  // requested while the window is open: they wait for the human instead of starting their own
  const queued = [RESULTS, EVENTS].map((url) => engine.getHtml(url));
  await until(() => statuses.at(-1) === 'verifying');
  assert.deepEqual(statuses, ['launching', 'ready', 'navigating', 'blocked', 'verifying']);
  assert.equal(windows().length, 1);
  assert.ok(fake.state.contexts[1].closed, 'the headless session gave way to the window');
  assert.deepEqual(
    fake.state.navigations.map((n) => n.url),
    [MATCHES, MATCHES],
    'the window shows the page whose load was blocked'
  );
  const joined = engine.verifyInteractive();
  await turn();
  await turn();
  assert.equal(windows().length, 1, 'verifyInteractive() joins the running wait, opens nothing');
  assert.equal(statuses.at(-1), 'verifying');

  // the human click (F8): the window now shows the real site
  acceptWindow = true;
  human.click();
  assert.ok((await first).includes(REAL_NAV), 'the blocked load answers with the page the human cleared');
  assert.equal(await joined, true);
  assert.ok((await Promise.all(queued)).every((html) => html.includes(REAL_NAV)), 'the loads behind it go through');
  assert.deepEqual(
    fake.state.navigations.map((n) => n.url),
    [MATCHES, MATCHES, RESULTS, EVENTS],
    'the cleared page is not loaded a second time right after the pass'
  );
  const profile = path.join(dir, 'browser-profile', 'google-chrome');
  assert.deepEqual(
    fake.state.launches.map((l) => [l.dir, l.headless, l.options.userAgent !== undefined]),
    [
      [profile, true, false], // the UA probe
      [profile, true, true], // the headless session
      [profile, false, true], // the window: same profile, same UA — and it stays
    ],
  );
  assert.deepEqual(
    [...new Set(sessions().map((l) => l.options.userAgent))],
    [ua(153)],
    'one UA string for both modes, no HeadlessChrome (F2/F3)',
  );
  assert.equal(fake.state.contexts[2].closed, false, 'the verified window is the session now');
  assert.equal(liveContexts().length, 1);
  assert.ok(
    fake.state.navigations.filter((n) => n.url !== MATCHES).every((n) => !n.context.launch.headless),
    'and every later load is served by it',
  );
  assert.equal(warnings.length, 1, 'the clearance is announced by the status, not by another message');
  assert.deepEqual(statuses, [
    'launching',
    'ready',
    'navigating',
    'blocked',
    'verifying',
    'ready',
    'navigating',
    'navigating',
  ]);
  const settled = windowContext().bounds.at(-1)?.params as { bounds: Record<string, unknown> };
  assert.ok((settled.bounds.width as number) <= 600, 'out of the way again once nobody is needed');
});

test('a challenge on a verified session is answered in the same window (F11): no other window, and the load answers with the cleared page', async () => {
  const { engine, statuses } = sandbox();
  // SYNTHETIC (F11): the site challenges the profile again some time after it passed
  let acceptWindow = false;
  fake.state.site = (_url: string, page: FakePage) => (page.context().launch.headless ? false : acceptWindow);
  const human = humanClick();
  const first = engine.getHtml(MATCHES);
  await until(() => statuses.at(-1) === 'verifying');
  acceptWindow = true;
  human.click();
  assert.ok((await first).includes(REAL_NAV));
  assert.ok((await engine.getHtml(RESULTS)).includes(REAL_NAV));

  // challenged again: the wait goes on in the session window, on the page it already shows
  acceptWindow = false;
  const human2 = humanClick();
  const again = engine.getHtml(EVENTS);
  await until(() => statuses.at(-1) === 'verifying');
  assert.equal(windows().length, 1, 'no other window');
  assert.deepEqual(
    fake.state.navigations.filter((n) => !n.context.launch.headless).map((n) => n.url),
    [MATCHES, RESULTS, EVENTS],
    'nothing is loaded again for the wait'
  );
  assert.equal(warnings.length, 2, 'and the user is told once per wait');
  acceptWindow = true;
  human2.click();
  assert.ok((await again).includes(REAL_NAV));
  assert.equal(windows().length, 1);
  assert.deepEqual(fake.state.launches.length, 3, 'probe, headless session, the one window');
  assert.deepEqual(statuses, [
    'launching',
    'ready',
    'navigating',
    'blocked',
    'verifying',
    'ready',
    'navigating',
    'navigating',
    'blocked',
    'verifying',
    'ready',
  ]);
});

test('verifyInteractive() on a session that is not blocked opens the window by itself and leaves that window as the session', async () => {
  const { engine, statuses } = sandbox();
  const user = windowGate();
  const run = engine.verifyInteractive();
  await until(() => windows().length === 1);
  assert.deepEqual(statuses, ['verifying'], 'the window is brought up inside the wait’s preparation, without a launching/ready of its own');
  user.release();
  assert.equal(await run, true);
  assert.deepEqual(
    fake.state.navigations.map((n) => n.url),
    [MATCHES],
    'the window opens the matches page',
  );
  assert.deepEqual(statuses, ['verifying', 'ready']);
  assert.equal(liveContexts().length, 1);
  assert.ok(liveContexts().every((c) => !c.launch.headless), 'the window stays: it is the session');
  assert.equal(fake.state.launches.length, 2, 'UA probe and the window, nothing else');
  assert.ok((await engine.getHtml(RESULTS)).includes(REAL_NAV), 'the window it left behind serves loads');
  assert.equal(fake.state.navigations.at(-1)?.context.launch.headless, false);
  assert.deepEqual(statuses, ['verifying', 'ready', 'navigating']);
});

test('backoff: after a wait nobody answered no second window opens inside the backoff; the next block after it gets one', async () => {
  const { engine, statuses } = sandbox();
  // SYNTHETIC: nothing clears while the profile is challenged…
  fake.state.site = () => false;
  const user = windowHeldByUser();
  const first = outcome(engine.getHtml(MATCHES));
  await until(() => statuses.at(-1) === 'verifying');
  user.release();
  assert.equal(await first, CF_REQUIRED);
  await until(() => statuses.at(-1) === 'error');

  // …so a load right after the failure is refused, and opens nothing
  fake.clock.advance(10_000);
  const loadsBefore = fake.state.navigations.length;
  await assert.rejects(engine.getHtml(RESULTS), new RegExp(CF_REQUIRED));
  assert.equal(fake.state.navigations.length, loadsBefore, 'no challenge page is loaded for a known-blocked session');
  assert.equal(windows().length, 1, 'no second window inside the backoff');
  assert.equal(warnings.length, 1);

  // two minutes later the site lets windows through: the next load opens a
  // window again and needs nobody
  fake.clock.advance(COOLDOWN);
  fake.state.site = (_url: string, page: FakePage) => !page.context().launch.headless;
  assert.ok((await engine.getHtml(EVENTS)).includes(REAL_NAV));
  assert.equal(windows().length, 2);
  const openedAt = fake.state.navigations.filter((n) => !n.context.launch.headless).map((n) => n.at);
  assert.ok(openedAt[1] - openedAt[0] >= COOLDOWN, 'the second window came after the backoff');
  assert.equal(statuses.filter((s) => s === 'verifying').length, 1, 'no new wait: the window loaded directly');
});

test('backoff grows: a second unanswered wait pushes the next automatic one to five minutes', async () => {
  const { engine, statuses } = sandbox();
  fake.state.site = () => false;
  for (let round = 0; round < 2; round++) {
    // round 0: the headless session gives way to a window, whose navigation is held then closed by the user;
    // round 1: the relaunched window exists from the start and nobody answers it
    const user = round === 0 ? windowHeldByUser() : null;
    const closer = round === 1 ? unanswered() : null;
    const load = outcome(engine.getHtml(round === 0 ? MATCHES : RESULTS));
    await until(() => statuses.at(-1) === 'verifying');
    (user ?? closer)?.release();
    assert.equal(await load, CF_REQUIRED);
    await until(() => statuses.at(-1) === 'error');
    if (round === 0) {
      fake.clock.advance(COOLDOWN + 1);
    }
  }
  // the first backoff (2 min) is over, the second one (5 min) is not
  fake.clock.advance(COOLDOWN + 1);
  const loadsBefore = fake.state.navigations.length;
  await assert.rejects(engine.getHtml(EVENTS), new RegExp(CF_REQUIRED));
  assert.equal(windows().length, 2, 'still inside the second backoff');
  assert.equal(fake.state.navigations.length, loadsBefore);
  fake.state.site = () => true;
  fake.clock.advance(3 * 60_000);
  assert.ok((await engine.getHtml(EVENTS)).includes(REAL_NAV), 'after it the load goes through');
});

test('verifyInteractive() bypasses the backoff: right after an unanswered window the user can ask for another', async () => {
  const { engine, statuses } = sandbox();
  fake.state.site = () => false;
  const user = windowHeldByUser();
  const first = outcome(engine.getHtml(MATCHES));
  await until(() => statuses.at(-1) === 'verifying');
  user.release();
  assert.equal(await first, CF_REQUIRED);
  await until(() => statuses.at(-1) === 'error');

  // SYNTHETIC: the user asks for a window again, but nobody answers it
  const user2 = windowHeldByUser();
  const again = engine.verifyInteractive();
  await until(() => windows().length === 2);
  await until(() => statuses.at(-1) === 'verifying');
  user2.release();
  assert.equal(await again, false);
  assert.equal(await outcome(engine.getHtml(RESULTS)), CF_REQUIRED);
  assert.equal(windows().length, 2, 'the block that follows is inside the new backoff: no third window');
});

test('the warning carries a "Verify now" button, and clicking it asks for the verification', async () => {
  const { engine } = sandbox();
  fake.state.site = () => false;
  const user = windowHeldByUser();
  let asked = 0;
  (engine as unknown as { verifyInteractive: () => Promise<boolean> }).verifyInteractive = async () => {
    asked++;
    return true;
  };
  // SYNTHETIC: the user answers the warning with its button
  vscode.window.showWarningMessage = (async (...items: string[]) => {
    warnings.push(items);
    return items[1];
  }) as unknown as typeof vscode.window.showWarningMessage;
  const load = outcome(engine.getHtml(MATCHES));
  await until(() => asked === 1);
  assert.deepEqual(warnings, [[t('cf.verifyPrompt'), t('cf.verifyNow')]]);
  user.release();
  assert.equal(await load, CF_REQUIRED);
});

test('contextFetch and fetchImage share one page parked on /rss/news in the session context — no second launch', async () => {
  const { engine } = sandbox();
  await engine.getHtml(MATCHES);
  const navPage = fake.state.navigations[0].page;
  const launches = fake.state.launches.length;
  const { fake: fakeFetch, calls } = fetchRecorder(
    () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } }),
  );
  const out = await withFetch(fakeFetch, () =>
    Promise.all([
      engine.contextFetch(SCOREBOT, undefined, 5000),
      engine.fetchImage(IMAGE_URL, 5000),
      engine.fetchImage(IMAGE_URL, 5000),
    ]),
  );
  assert.deepEqual(out[0], { status: 200, body: '\x01\x02\x03' });
  assert.deepEqual(out[1], { base64: Buffer.from([1, 2, 3]).toString('base64'), contentType: 'image/png' });
  assert.deepEqual(out[2], out[1]);
  assert.deepEqual(calls, ['include', 'omit', 'omit']);
  assert.equal(fake.state.launches.length, launches, 'no second launch: the parked page lives in the session context');
  assert.equal(fake.state.newPages.length, 1, 'one parked page for three concurrent callers');
  const parked = fake.state.newPages[0];
  assert.equal(parked.url(), PARKED);
  assert.equal(parked.context(), navPage.context(), 'same context as the navigation page');
  assert.notEqual(parked, navPage);
  const navigations = fake.state.navigations.length;
  await withFetch(fakeFetch, () => engine.contextFetch(SCOREBOT));
  assert.equal(fake.state.navigations.length, navigations, 'handed out again without touching the browser');
  assert.equal(fake.state.newPages.length, 1);
});

test('getText uses a short-lived page of the session context and closes it', async () => {
  const { engine } = sandbox();
  await engine.getHtml(MATCHES);
  const navPage = fake.state.navigations[0].page;
  const launches = fake.state.launches.length;
  const css = await engine.getText(CSS);
  assert.ok(css.length > 0);
  assert.equal(fake.state.newPages.length, 1);
  const page = fake.state.newPages[0];
  assert.equal(page.url(), CSS);
  assert.ok(page.isClosed(), 'closed afterwards');
  assert.equal(page.context(), navPage.context(), 'same context, no relaunch');
  assert.equal(fake.state.launches.length, launches);
  // a challenged stylesheet is simply unavailable (empty); its page is closed too
  fake.state.site = () => false;
  assert.equal(await engine.getText(CSS), '');
  assert.ok(fake.state.newPages[1].isClosed());
});

test('dispose() closes the session; later calls reject without launching anything; disposing twice is fine', async () => {
  const { engine } = sandbox();
  await engine.getHtml(MATCHES);
  const session = liveContexts()[0];
  await engine.dispose();
  assert.equal(session.closed, true);
  const launches = fake.state.launches.length;
  await assert.rejects(engine.getHtml(MATCHES), /disposed/);
  await assert.rejects(engine.contextFetch(SCOREBOT), /disposed/);
  await assert.rejects(engine.getText(CSS), /disposed/);
  assert.deepEqual(await engine.fetchImage(IMAGE_URL), { failure: 'network' });
  assert.equal(await engine.fetchImageBase64(IMAGE_URL), null);
  assert.equal(await engine.verifyInteractive(), false);
  await engine.dispose();
  assert.equal(fake.state.launches.length, launches);
});

test('dispose() while the verification window is open closes it and nothing is relaunched', async () => {
  const { engine, statuses } = sandbox();
  fake.state.site = () => false;
  const user = windowGate();
  const load = outcome(engine.getHtml(MATCHES));
  await until(() => statuses.at(-1) === 'verifying');
  const launches = fake.state.launches.length;
  await engine.dispose();
  assert.equal(windowContext().closed, true, 'the window — the session — is closed');
  user.release();
  assert.equal(await load, CF_REQUIRED);
  assert.equal(fake.state.launches.length, launches, 'nothing is relaunched after dispose');
});

test('manual clearance: the hltv.cfClearance cookie is added once after each launch and hltv.userAgent replaces the probed UA', async () => {
  const { engine } = sandbox();
  const trustedUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';
  settings({ cfClearance: 'token-copied-from-a-trusted-browser', userAgent: trustedUa, proxyServer: 'http://127.0.0.1:7890' });
  await engine.getHtml(MATCHES);
  assert.equal(fake.state.launches.length, 1, 'a configured UA needs no probe');
  const [session] = fake.state.launches;
  assert.equal(session.options.userAgent, trustedUa);
  assert.deepEqual(session.options.proxy, { server: 'http://127.0.0.1:7890' });
  assert.deepEqual(Object.keys(session.options).sort(), ['channel', 'headless', 'ignoreDefaultArgs', 'proxy', 'userAgent']);
  const cookie = {
    name: 'cf_clearance',
    value: 'token-copied-from-a-trusted-browser',
    domain: '.hltv.org',
    path: '/',
    expires: -1,
    secure: true,
    httpOnly: true,
    sameSite: 'Lax',
  };
  const context = liveContexts()[0];
  assert.deepEqual(context.cookiesAdded, [cookie]);
  // the window that takes over from the headless session gets the same cookie, once
  fake.state.site = (_url: string, page: FakePage) => !page.context().launch.headless;
  assert.ok((await engine.getHtml(RESULTS)).includes(REAL_NAV), 'cleared in the window at once');
  assert.equal(context.cookiesAdded.length, 1, 'a living context is not touched again');
  assert.deepEqual(
    fake.state.contexts.map((c: FakeContext) => c.cookiesAdded),
    [[cookie], [cookie]],
  );
});

test('the escape hatch filled in while the session is blocked is applied by a relaunch — no wait for the human, no waiting for the backoff', async () => {
  const { engine, statuses } = sandbox();
  // SYNTHETIC: the site accepts the pasted clearance once the engine sends it
  let trusted = false;
  fake.state.site = () => trusted;
  const user = windowHeldByUser();
  const first = outcome(engine.getHtml(MATCHES));
  await until(() => windows().length === 1);
  user.release();
  assert.equal(await first, CF_REQUIRED);
  await until(() => statuses.at(-1) === 'error');

  // inside the cooldown the user pastes cf_clearance + UA from a trusted browser
  const pastedUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';
  settings({ cfClearance: 'fresh-token', userAgent: pastedUa });
  trusted = true;
  assert.ok((await engine.getHtml(MATCHES)).includes(REAL_NAV));
  assert.equal(statuses.filter((s) => s === 'verifying').length, 1, 'no new wait for the human');
  assert.ok(!liveContexts()[0].launch.headless, 'relaunched as a window: one was needed before');
  const relaunch = sessions().at(-1) as Launch;
  assert.equal(relaunch.options.userAgent, pastedUa);
  assert.equal(relaunch.dir, sessions()[0].dir, 'the same profile');
  assert.deepEqual(
    liveContexts()[0].cookiesAdded.map((c) => (c as { value: string }).value),
    ['fresh-token'],
  );
});

test('a session that dies on its own is relaunched on the same profile', async () => {
  const { engine, statuses } = sandbox();
  await engine.getHtml(MATCHES);
  // SYNTHETIC: the browser crashes (or its last window is closed) — Playwright reports the context as closed
  await liveContexts()[0].close();
  assert.ok((await engine.getHtml(RESULTS)).includes(REAL_NAV));
  assert.equal(sessions().length, 2);
  assert.equal(sessions()[1].dir, sessions()[0].dir);
  assert.equal(fake.state.launches.length, 3, 'no new UA probe: the binary is known');
  assert.deepEqual(statuses, ['launching', 'ready', 'navigating', 'launching', 'ready', 'navigating']);
});

test('onStatus: a throwing listener does not disturb the engine, a disposed one hears nothing more', async () => {
  const { engine } = sandbox();
  const seen: EngineStatus[] = [];
  const subscription = engine.onStatus((status) => {
    seen.push(status);
    throw new Error('listener bug');
  });
  assert.ok((await engine.getHtml(MATCHES)).includes(REAL_NAV));
  assert.deepEqual(seen, ['launching', 'ready', 'navigating']);
  subscription.dispose();
  assert.ok((await engine.getHtml(RESULTS)).includes(REAL_NAV));
  assert.deepEqual(seen, ['launching', 'ready', 'navigating']);
});
