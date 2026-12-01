/**
 * Offline stand-in for 'playwright-core' used by the engine session tests
 * (tests/engine). It hooks Module._load as soon as it is evaluated, so a test
 * must import it BEFORE the engine. It models exactly the surface the session
 * engine uses:
 *
 *  - chromium.launchPersistentContext(dir, options) → a context that opens
 *    with one blank page and has newPage()/pages()/addCookies()/cookies()/
 *    close() and the 'close' event
 *  - pages whose goto(url) lands on the real site or on the Cloudflare
 *    interstitial as the test's script decides, plus content()/evaluate()/
 *    waitForTimeout()/isClosed()/url()
 *  - waitForTimeout(ms) advances the fake clock; the engine reads that clock
 *    through its engineTiming seam, which the test wires to fake.clock
 *
 * Nothing here touches the network or a real browser: chromium.launch() (the
 * throwaway browsers of the old model) refuses, and so does every call the
 * launch recipe excludes (route / setExtraHTTPHeaders / addInitScript).
 */
const { EventEmitter } = require('node:events');
const Module = require('node:module');

/** SYNTHETIC: the real site carries the nav link isRealSite() looks for (F9). */
const REAL = '<html><head><title>Matches | HLTV.org</title></head><body><nav><a href="/matches">Matches</a></nav><main>real page</main></body></html>';
/** SYNTHETIC: the interstitial in both of its markers. */
const CHALLENGE = '<html><head><title>Just a moment...</title></head><body>security verification</body></html>';

const clock = {
  now: 0,
  advance(ms) {
    this.now += ms;
  },
};

const state = {
  /** every launchPersistentContext() call, in order: { dir, options, headless, index } */
  launches: [],
  /** every context handed out, in order */
  contexts: [],
  /** every page created through newPage() — the initial blank page is not counted */
  newPages: [],
  /** every goto()/reload(): { url, page, context, at } */
  navigations: [],
  /** every bringToFront(): { page } — a human is asked to look at the window */
  front: [],
  /** calls the session model must never make */
  forbidden: [],
  /** Returns custom HTML, or whether the page shows the standard site. */
  site: () => true,
  headers: () => ({}),
  /** optional hook per launch, may throw to make that browser unusable */
  onLaunch: null,
  /** optional hook at the start of every goto(), may return a promise to hold the navigation */
  onGoto: null,
  /** optional hook after every waitForTimeout(): (ms, page) */
  onWait: null,
};

function forbidden(what) {
  state.forbidden.push(what);
  throw new Error(`${what} is not part of the session model`);
}

const CLOSED = 'Target page, context or browser has been closed';

class FakePage extends EventEmitter {
  constructor(context) {
    super();
    this._context = context;
    this.closed = false;
    this._url = 'about:blank';
  }

  context() {
    return this._context;
  }

  url() {
    return this._url;
  }

  isClosed() {
    return this.closed;
  }

  async goto(url) {
    if (this.closed) {
      throw new Error(CLOSED);
    }
    state.navigations.push({ url, page: this, context: this._context, at: clock.now });
    if (state.onGoto) {
      await state.onGoto(url, this);
    }
    if (this.closed) {
      throw new Error(CLOSED);
    }
    this._url = url;
    const headers = state.headers(url, this);
    return { headers: () => headers };
  }

  async reload() {
    if (this._url !== 'about:blank') {
      return this.goto(this._url);
    }
  }

  /** The page as it stands now: the script is asked again on every read, so a challenge can clear over time. */
  _html() {
    if (this._url === 'about:blank') {
      return '<html><head></head><body></body></html>';
    }
    const site = state.site(this._url, this);
    return typeof site === 'string' ? site : site ? REAL : CHALLENGE;
  }

  async content() {
    if (this.closed) {
      throw new Error(CLOSED);
    }
    return this._html();
  }

  async evaluate(fn, arg) {
    if (this.closed) {
      throw new Error(CLOSED);
    }
    if (typeof fn === 'string') {
      const body = this._html().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      return fn.includes('document.body.innerText') ? body : undefined;
    }
    // the only thing the engine evaluates outside its in-page fetch helpers
    // is the UA probe
    return String(fn).includes('navigator.userAgent') ? this._context.userAgent() : fn(arg);
  }

  async waitForTimeout(ms) {
    if (this.closed) {
      throw new Error(CLOSED);
    }
    clock.advance(ms);
    // lets a test act "while the page waits" (e.g. close a verification window)
    if (state.onWait) {
      await state.onWait(ms, this);
    }
  }

  async $$() {
    return [];
  }

  async close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.emit('close');
  }

  async bringToFront() {
    if (this.closed) {
      throw new Error(CLOSED);
    }
    state.front.push(this);
  }

  async setExtraHTTPHeaders() {
    return forbidden('page.setExtraHTTPHeaders');
  }

  async route() {
    return forbidden('page.route');
  }
}

class FakeContext extends EventEmitter {
  constructor(launch) {
    super();
    this.launch = launch;
    this.opened = [new FakePage(this)];
    this.cookiesAdded = [];
    /** every CDP Browser.* call of this context: { method, params, page } */
    this.bounds = [];
    this.closed = false;
  }

  pages() {
    return this.opened.filter((p) => !p.closed);
  }

  async newPage() {
    this.assertOpen();
    const page = new FakePage(this);
    this.opened.push(page);
    state.newPages.push(page);
    return page;
  }

  async addCookies(cookies) {
    this.assertOpen();
    this.cookiesAdded.push(...cookies);
  }

  async cookies() {
    return this.cookiesAdded.slice();
  }

  async addInitScript() {
    return forbidden('context.addInitScript');
  }

  async route() {
    return forbidden('context.route');
  }

  browser() {
    return null;
  }

  /** Window sizing over CDP: accepted and recorded, no real window. */
  async newCDPSession(page) {
    this.assertOpen();
    const context = this;
    return {
      send(method, params) {
        context.bounds.push({ method, params, page });
        return method === 'Browser.getWindowForTarget' ? { windowId: 1 } : {};
      },
      async detach() {},
    };
  }

  async close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const page of this.opened) {
      await page.close();
    }
    this.emit('close');
  }

  assertOpen() {
    if (this.closed) {
      throw new Error(CLOSED);
    }
  }

  /**
   * The binary's genuine UA (F2): headless carries the HeadlessChrome token,
   * the major version follows the executable's path when it has one.
   */
  userAgent() {
    const m = /(\d+)\.\d+\.\d+\.\d+/.exec(String(this.launch.options.executablePath ?? ''));
    const token = `${this.launch.headless ? 'HeadlessChrome' : 'Chrome'}/${m ? m[1] : '153'}.0.0.0`;
    return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ${token} Safari/537.36`;
  }
}

const chromium = {
  async launchPersistentContext(dir, options = {}) {
    const launch = { dir, options, headless: options.headless !== false, index: state.launches.length };
    state.launches.push(launch);
    if (state.onLaunch) {
      const custom = await state.onLaunch(launch);
      if (custom) {
        return custom;
      }
    }
    const context = new FakeContext(launch);
    state.contexts.push(context);
    return context;
  },

  launch() {
    return forbidden('chromium.launch');
  },

  executablePath() {
    return '/fake/ms-playwright/chromium-1200/chrome-linux64/chrome';
  },
};

const api = { chromium };

function reset() {
  for (const key of ['launches', 'contexts', 'newPages', 'navigations', 'front', 'forbidden']) {
    state[key] = [];
  }
  state.site = () => true;
  state.headers = () => ({});
  state.onLaunch = null;
  state.onGoto = null;
  state.onWait = null;
  // far from the epoch: like a real clock, it is nowhere near lastNavigation = 0
  clock.now = 1_000_000_000;
}

let installed = false;
function install() {
  if (installed) {
    return;
  }
  installed = true;
  const origLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'playwright-core') {
      return api;
    }
    return origLoad.call(this, request, ...rest);
  };
}

reset();
install();

module.exports = { install, reset, state, clock, REAL, CHALLENGE };
