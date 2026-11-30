import * as vscode from 'vscode';
import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs';
import { chromium, BrowserContext, Cookie, Page } from 'playwright-core';
import { t } from '../i18n';
import { SingleFlight } from '../util/singleFlight';

// UA confirmed working against HLTV from this environment (Chrome for
// Testing 153 on WSL, provided by the user); only used if probing fails.
const UA_FALLBACK =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36';

/** Where the fetch page parks (F10). */
const PARK_URL = 'https://www.hltv.org/rss/news';
/** The page a verification window opens (the one F1 was measured on). */
const VERIFY_URL = 'https://www.hltv.org/matches';
const CF_REQUIRED = 'Cloudflare verification required';
/**
 * A challenge that has not cleared by then blocks the session (F4: an empty
 * profile stays challenged well past 25 s; F3: a cleared one loads in ~2 s).
 */
const BLOCKED_WAIT_MS = 20_000;
/** How long a verification window waits for the user; closing it ends the episode sooner. */
const VERIFY_WAIT_MS = 300_000;
/**
 * At most one verification episode per this much time (F11: episodes recur,
 * a failing one must not reopen on every refresh).
 */
const EPISODE_COOLDOWN_MS = 120_000;
/** Every load refused by a blocked session reports it; this keeps a burst of them to one notification. */
const PROMPT_DEDUPE_MS = 30_000;

type LaunchOptions = NonNullable<Parameters<typeof chromium.launchPersistentContext>[1]>;

/**
 * The engine's clock and pause. Every wait and every deadline goes through
 * here, so the offline tests can run the throttle gap, the challenge wait
 * and the cooldown instantly.
 */
export const engineTiming = {
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
  now: (): number => Date.now(),
};

/** Session state, fired by onStatus() together with a short reason. */
export type EngineStatus = 'launching' | 'ready' | 'navigating' | 'blocked' | 'verifying' | 'error';

export type EngineStatusListener = (status: EngineStatus, reason: string) => void;

/** A browser the engine can launch, and the profile directory that browser owns. */
interface LaunchChoice {
  /** Stable across calls: the remembered attempt is found again by it. */
  key: string;
  label: string;
  profile: string;
  executablePath?: string;
  channel?: string;
}

/** The escape-hatch settings (hltv.cfClearance / hltv.userAgent) as read at one point in time. */
interface ManualClearance {
  userAgent: string;
  token: string;
  cookies: Cookie[];
}

/**
 * Internal signal: a page load was blocked. `verification` is what clears it
 * — the episode every blocked load waits for, none when the cooldown forbids
 * one — or null when the escape hatch was applied and a relaunch suffices.
 */
class BlockedError extends Error {
  readonly verification: Promise<boolean> | null;

  constructor(url: string, verification: Promise<boolean> | null) {
    super(url);
    this.verification = verification;
  }
}

/**
 * Profile directory per executable: the flavour plus the version when the
 * path carries one (Chrome for Testing's layout does), so two browser
 * versions never share a profile.
 */
function profileLabel(flavor: string, executablePath: string): string {
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(executablePath) ?? /chromium-(\d+)/.exec(executablePath);
  return version ? `${flavor}-${version[1]}` : flavor;
}

/**
 * Browser-backed fetch engine. The browser setup is exactly the one that was
 * measured against HLTV on 2026-11-30 (the "F" facts cited throughout):
 *
 *   F1  launchPersistentContext(ownProfile, { headless: false, executablePath:
 *       Chrome for Testing, ignoreDefaultArgs: ['--enable-automation'] }) on
 *       a profile that passed once → real page, no challenge, 45 pages in a row
 *   F2  the same profile headless with the default "HeadlessChrome" UA →
 *       challenge that never clears
 *   F3  the same profile headless with the non-headless UA string → real page
 *   F4  the same on an EMPTY profile → challenged
 *   F5  the old model (fresh context per navigation, automation args,
 *       viewport/locale/timezone/header overrides, webdriver init script) →
 *       challenge loop
 *   F6  the passing runs used Playwright's default context options otherwise
 *   F7  a profile directory accepts one browser at a time
 *   F8  headful on an empty profile was only passed with a human click
 *   F9  a real page carries href="/matches"; the interstitial does not
 *   F10 /rss/news is a valid, tiny parking page for in-page fetches
 *   F11 a profile's passing state is NOT permanent: it gets challenged again
 *
 * Hence one persistent profile owned by the extension, launched with
 * Playwright's defaults plus ignoreDefaultArgs and the sanitized UA, and one
 * headless session context shared by every page:
 *
 *  - page loads stay strictly serial with a politeness gap; pages are cached
 *    by the api layer, so this engine is only hit on first load or refresh
 *  - a load still challenged after a bounded wait BLOCKS the session: no
 *    further page is loaded, the same profile is reopened in a visible window
 *    for the user (one verification episode at a time, at most one per
 *    cooldown), then the headless session resumes on the same profile
 *  - NO request interception of any kind — blocking subresources breaks the
 *    Cloudflare challenge's own probes
 */
export class HltvEngine {
  /** Verbose diagnostics to the extension host console (dev aid). */
  public static debug = false;
  private chain: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private storagePath: string | null = null;
  private launchErrorShown = false;
  private detectedChromeForTesting: string | null | undefined = undefined;
  private lastNavigation = 0;

  /** The one headless session: null while nothing is launched, during a verification episode and after dispose(). */
  private context: BrowserContext | null = null;
  private launching: Promise<BrowserContext> | null = null;
  private closing: Promise<void> | null = null;
  private navPage: Page | null = null;
  private fetchPage: Page | null = null;
  /** Gates the park loop: concurrent image/scorebot fetches must not each open their own page. */
  private fetchPageFlight = new SingleFlight<Page>();
  /** The attempt that worked last time; later launches go straight to it. */
  private launchChoice: LaunchChoice | null = null;
  /** The genuine UA of that binary, headless token sanitized; null until probed or overridden. */
  private probedUserAgent: string | null = null;
  /** Escape-hatch settings the session context was launched with. */
  private appliedManual: ManualClearance = { userAgent: '', token: '', cookies: [] };

  /** The verification episode in flight (single-flight); null when none is pending or running. */
  private episode: Promise<boolean> | null = null;
  private lastEpisodeEnd = Number.NEGATIVE_INFINITY;
  /** A page load was blocked and nothing since proved the session cleared again. */
  private unresolvedBlock = false;
  private promptedAt = Number.NEGATIVE_INFINITY;
  /** The visible window of a running episode, so dispose() can close it. */
  private verifyContext: BrowserContext | null = null;

  private statusListeners = new Set<EngineStatusListener>();

  /** Extension global storage — keeps the engine's own browser profile. */
  public setStoragePath(p: string): void {
    this.storagePath = p;
  }

  /**
   * Session state for whoever wants to show it, with a short reason (the
   * url, the browser label, the error). Order: 'launching' → 'ready' when a
   * headless session comes up; 'navigating' per page load; 'blocked' when a
   * load is still challenged after its wait, and for every load refused
   * while the session stays blocked; 'verifying' → 'ready' | 'error' around
   * a verification episode; 'error' when no browser can be launched.
   */
  public onStatus(listener: EngineStatusListener): vscode.Disposable {
    this.statusListeners.add(listener);
    return {
      dispose: () => {
        this.statusListeners.delete(listener);
      },
    };
  }

  public async getHtml(url: string, expandBrackets = false): Promise<string> {
    try {
      return await this.serialize(() => this.navigate(url, expandBrackets));
    } catch (e) {
      if (!(e instanceof BlockedError) || this.disposed) {
        throw e;
      }
      // Blocked. The load itself already queued what can clear it: a
      // verification episode, which every blocked load then waits for
      // instead of starting its own.
      const verified = e.verification === null ? true : await e.verification;
      if (!verified) {
        this.promptVerification();
        throw new Error(CF_REQUIRED);
      }
    }
    try {
      return await this.serialize(() => this.navigate(url, expandBrackets));
    } catch (e) {
      // A second block after a verified session is not retried (F11): the
      // site wants something this engine cannot give on its own.
      throw e instanceof BlockedError ? new Error(CF_REQUIRED) : e;
    }
  }

  /**
   * Fetch a plain-text resource (e.g. a stylesheet) through a short-lived
   * page of the session context, serially with the page loads.
   */
  public async getText(url: string): Promise<string> {
    return this.serialize(async () => {
      // A known-blocked session must not load another challenge page (F11);
      // the stylesheet is simply unavailable.
      if (this.episode || (this.unresolvedBlock && this.inCooldown())) {
        return '';
      }
      const context = await this.ensureContext(false);
      const page = await context.newPage();
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => undefined);
        let text = '';
        for (let i = 0; i < 8; i++) {
          const body = (await page.evaluate('document.body.innerText').catch(() => '')) as string;
          if (body && !body.includes('Just a moment') && !body.includes('security verification')) {
            text = String(body);
            break;
          }
          await page.waitForTimeout(2000).catch(() => undefined);
        }
        return text;
      } finally {
        await page.close().catch(() => undefined);
      }
    });
  }

  /**
   * Fetch a URL from a page parked on the www.hltv.org origin. Scorebot
   * (scorebot-lb.hltv.org) shares the .hltv.org cf_clearance cookie, so
   * requests from this origin look exactly like the real site's own polling.
   * An about:blank origin gets challenged by Cloudflare.
   */
  public async contextFetch(
    url: string,
    init?: { method?: string; body?: string },
    timeoutMs = 20000,
  ): Promise<{ status: number; body: string }> {
    const page = await this.ensureFetchPage();
    // A fetch that never responds would hang the caller forever (observed
    // against scorebot); abort and surface it as an error instead.
    return page.evaluate(
      async ({ url, init, timeoutMs }) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const r = await fetch(url, {
            method: init?.method ?? 'GET',
            body: init?.body,
            headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
            // The site's own socket.io polling sends credentials (cf_clearance
            // for .hltv.org); a credential-less cross-origin fetch is what
            // scorebot rejects/hangs.
            credentials: 'include',
            signal: controller.signal,
          });
          return { status: r.status, body: await r.text() };
        } finally {
          clearTimeout(timer);
        }
      },
      { url, init, timeoutMs },
    );
  }

  /**
   * Fetch image bytes through the parked fetch page (carries the CF cookies
   * and the real browser network stack — webviews/curl get challenged).
   * Resolves to the base64 body + Content-Type, or to the failure class so the
   * media cache can tell a transient error (timeout, network, 5xx) from a dead
   * URL. Never rejects.
   */
  public async fetchImage(url: string, timeoutMs = 15000): Promise<ImageFetchResult> {
    let page: Page;
    try {
      page = await this.ensureFetchPage();
    } catch (e) {
      if (HltvEngine.debug) {
        console.log(`[engine] fetchImage has no parked page for ${url.slice(0, 70)}: ${String(e).split('\n')[0]}`);
      }
      return { failure: 'network' };
    }
    return page
      .evaluate(
        async ({ url, timeoutMs, debug }) => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          const why: string[] = [];
          type Got = { base64: string; contentType: string };
          type Miss = { failure: 'timeout' | 'network' | 'http' | 'invalid'; status?: number };
          // An HTTP status or a non-image body says more about the URL than
          // the CORS-style network error the credentialed retry tends to end
          // with: remember the first of those and report it over a later miss.
          let verdict: Miss | null = null;
          const miss = (failure: Miss['failure'], status?: number): Miss => {
            const m: Miss = status === undefined ? { failure } : { failure, status };
            if (!verdict && (failure === 'http' || failure === 'invalid')) {
              verdict = m;
            }
            return m;
          };
          const go = async (credentials: 'omit' | 'include'): Promise<Got | Miss> => {
            try {
              const r = await fetch(url, { credentials, signal: controller.signal });
              if (!r.ok) {
                why.push(`${credentials}:HTTP${r.status}`);
                return miss('http', r.status);
              }
              const ct = r.headers.get('content-type') ?? '';
              if (!/^(image\/|application\/octet-stream)/.test(ct)) {
                why.push(`${credentials}:ct=${ct.slice(0, 40)}`);
                return miss('invalid'); // CF challenge html etc.
              }
              const bytes = new Uint8Array(await r.arrayBuffer());
              let binary = '';
              for (let i = 0; i < bytes.length; i += 0x8000) {
                binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
              }
              return { base64: btoa(binary), contentType: ct };
            } catch (e) {
              why.push(`${credentials}:${String(e).split('\n')[0].slice(0, 60)}`);
              return miss(controller.signal.aborted ? 'timeout' : 'network');
            }
          };
          try {
            // img-cdn.hltv.org is a separate origin: credentialed CORS needs an
            // explicit ACAO-credentials header, so try omit first; same-origin
            // www.hltv.org assets need the cf_clearance cookie (include).
            const first = await go('omit');
            const out = 'base64' in first ? first : await go('include');
            if ('base64' in out) {
              return out;
            }
            if (debug) {
              (globalThis as unknown as { __hltvImgErr?: string[] }).__hltvImgErr = why;
            }
            return verdict ?? out;
          } finally {
            clearTimeout(timer);
          }
        },
        { url, timeoutMs, debug: HltvEngine.debug },
      )
      .catch((e: unknown): { failure: 'network' } => {
        if (HltvEngine.debug) {
          console.log(`[engine] fetchImage evaluate failed for ${url.slice(0, 70)}: ${String(e).split('\n')[0]}`);
        }
        return { failure: 'network' };
      });
  }

  /** Legacy base64-only view of fetchImage(), kept for the dev probe scripts. */
  public async fetchImageBase64(url: string, timeoutMs = 15000): Promise<string | null> {
    const r = await this.fetchImage(url, timeoutMs);
    return 'base64' in r ? r.base64 : null;
  }

  /**
   * On demand (the warning's button, the command palette): opens the
   * verification window now — cooldown notwithstanding — or, when an episode
   * is already running, waits for its outcome. Resolves to whether the site
   * was reached in the window.
   */
  public async verifyInteractive(): Promise<boolean> {
    if (this.disposed) {
      return false;
    }
    return this.episode ?? this.startEpisode(VERIFY_URL);
  }

  /**
   * Extension deactivation: closes the session and a verification window
   * that is still open, and marks the engine disposed — a late ensure…()
   * rejects instead of relaunching. Never throws.
   */
  public async dispose(): Promise<void> {
    this.disposed = true;
    const verification = this.verifyContext;
    if (verification) {
      await verification.close().catch(() => undefined);
    }
    await this.closeContext();
  }

  /**
   * The headless session context, launched on demand. Outside the serial
   * chain (scorebot/image fetches) it waits for a verification episode first:
   * the episode owns the profile and ends with the headless session back. A
   * chain task is already ordered against episodes by its place in the chain
   * and must not wait for one here (the episode would be queued behind it).
   */
  private async ensureContext(waitForEpisode = true): Promise<BrowserContext> {
    this.assertNotDisposed();
    while (waitForEpisode && this.episode) {
      await this.episode;
    }
    while (this.closing) {
      await this.closing;
    }
    if (this.context) {
      return this.context;
    }
    if (!this.launching) {
      this.launching = this.launchSession(true).finally(() => {
        this.launching = null;
      });
    }
    return this.launching;
  }

  /** Brings up the headless session on the engine's profile and makes it the current context. */
  private async launchSession(announce: boolean): Promise<BrowserContext> {
    if (announce) {
      this.status('launching', `headless session on ${this.profileRoot()}`);
    }
    try {
      const context = await this.launchContext(true);
      this.adopt(context);
      this.status('ready', this.launchChoice?.label ?? '');
      return context;
    } catch (e) {
      this.status('error', String(e).split('\n')[0]);
      throw e;
    }
  }

  /**
   * Launch recipe (F1/F3/F6): Playwright's defaults plus ignoreDefaultArgs
   * (no automation flag), the sanitized UA, the binary, and a proxy when one
   * is configured. Deliberately NOT the old launch args, the viewport/
   * locale/timezone overrides, extra HTTP headers or the navigator.webdriver
   * init script — that set is the challenge loop of F5.
   */
  private launchOptions(choice: LaunchChoice, headless: boolean, userAgent?: string): LaunchOptions {
    const options: LaunchOptions = { headless, ignoreDefaultArgs: ['--enable-automation'] };
    if (choice.channel) {
      options.channel = choice.channel;
    }
    if (choice.executablePath) {
      options.executablePath = choice.executablePath;
    }
    if (userAgent) {
      options.userAgent = userAgent;
    }
    const proxy = this.proxyOption();
    if (proxy) {
      options.proxy = proxy;
    }
    return options;
  }

  /** One profile directory per browser (F7): <storagePath>/browser-profile/<label>. */
  private profileRoot(): string {
    return path.join(this.storagePath ?? path.join(os.tmpdir(), 'hltv-vscode'), 'browser-profile');
  }

  /**
   * Launches the recipe on the profile of the first browser that works.
   * The attempt that worked last time goes first, so relaunches go straight
   * to it; every failure of the ladder is reported when none is left.
   */
  private async launchContext(headless: boolean): Promise<BrowserContext> {
    this.assertNotDisposed();
    const manual = this.readManualClearance();
    const known = this.launchChoice;
    const attempts = this.launchAttempts();
    const ordered = known ? [known, ...attempts.filter((a) => a.key !== known.key)] : attempts;
    const errors: string[] = [];
    for (const choice of ordered) {
      const profileDir = path.join(this.profileRoot(), choice.profile);
      try {
        fs.mkdirSync(profileDir, { recursive: true });
        // The UA is a launch option (F2/F3): read the binary's genuine one
        // before the real launch unless this very binary was probed before.
        const userAgent =
          manual.userAgent ||
          (choice.key === known?.key ? this.probedUserAgent : null) ||
          (await this.probeUserAgent(choice, profileDir));
        const context = await chromium.launchPersistentContext(profileDir, this.launchOptions(choice, headless, userAgent));
        if (HltvEngine.debug) {
          console.log(`[engine] launched ${choice.label} ${headless ? 'headless' : 'headful'} on ${profileDir}`);
        }
        this.launchChoice = choice;
        this.appliedManual = manual;
        // The escape-hatch cookie is a setting, not something the profile
        // earned: hand it to every context once, right after the launch.
        if (manual.cookies.length) {
          await context.addCookies(manual.cookies).catch(() => undefined);
        }
        return context;
      } catch (e) {
        const reason = `${choice.label}: ${String(e).split('\n')[0]}`;
        if (HltvEngine.debug) {
          console.log(`[engine] launch failed, ${reason}`);
        }
        errors.push(reason);
      }
    }
    const message = t('engine.noBrowser');
    this.showLaunchError(message);
    throw new Error(`${message}\n${errors.join('\n')}`);
  }

  /**
   * Read the binary's genuine UA once; sanitize the headless token. F2/F3:
   * headless is only accepted with the non-headless string, and the same
   * string is then used headful, so a clearance earned in either mode stays
   * valid. The UA is a launch option, hence a short-lived launch of the same
   * recipe on the same profile first — about:blank only, nothing is requested.
   */
  private async probeUserAgent(choice: LaunchChoice, profileDir: string): Promise<string> {
    if (HltvEngine.debug) {
      console.log(`[engine] probing the UA of ${choice.label} on ${profileDir}`);
    }
    const context = await chromium.launchPersistentContext(profileDir, this.launchOptions(choice, true));
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      const ua = await page.evaluate(() => navigator.userAgent).catch(() => UA_FALLBACK);
      this.probedUserAgent = ua.replace(/HeadlessChrome/i, 'Chrome');
      if (HltvEngine.debug) {
        console.log(`[engine] UA: ${this.probedUserAgent}`);
      }
      return this.probedUserAgent;
    } finally {
      await context.close().catch(() => undefined);
    }
  }

  /**
   * Makes a freshly launched context the session. A browser that goes away
   * on its own (crash, closed window) is forgotten, so the next request
   * relaunches it.
   */
  private adopt(context: BrowserContext): void {
    this.context = context;
    this.navPage = null;
    this.fetchPage = null;
    context.on('close', () => {
      if (this.context === context) {
        this.context = null;
        this.navPage = null;
        this.fetchPage = null;
      }
    });
  }

  /** Closes the session context; a launch still in flight is let finish first (both would race for the profile, F7). */
  private async closeContext(): Promise<void> {
    while (this.launching) {
      await this.launching.catch(() => undefined);
    }
    const context = this.context;
    this.context = null;
    this.navPage = null;
    this.fetchPage = null;
    if (context) {
      this.closing = context.close().catch(() => undefined);
    }
    // The close started here — or by an earlier, still running call — must be
    // over before the profile may be opened again (F7).
    while (this.closing) {
      await this.closing;
      this.closing = null;
    }
  }

  /** The page every getHtml reuses. A persistent context opens with one blank page: that is it. */
  private async ensureNavPage(): Promise<Page> {
    const context = await this.ensureContext(false);
    if (this.navPage && !this.navPage.isClosed()) {
      return this.navPage;
    }
    const blank = context.pages().find((p) => p !== this.fetchPage && !p.isClosed() && p.url() === 'about:blank');
    this.navPage = blank ?? (await context.newPage());
    return this.navPage;
  }

  /**
   * One page load on the navigation page. A challenge that is still there
   * after the bounded wait is a block (F4/F11): what clears it — a
   * verification episode, or nothing when the cooldown forbids one — is
   * decided here, inside the chain, and handed to the caller.
   */
  private async navigate(url: string, expandBrackets: boolean): Promise<string> {
    if (this.episode) {
      // A verification episode is pending or running: wait for its outcome
      // instead of loading another challenge page.
      this.status('blocked', url);
      this.promptVerification();
      throw new BlockedError(url, this.episode);
    }
    if (this.unresolvedBlock && this.inCooldown()) {
      // Known-blocked session (F11): the last episode did not clear it, and
      // another challenge page would help nobody. The escape hatch is the
      // exception: settings changed since the launch are applied by a
      // relaunch.
      if (!(await this.applyManualClearance())) {
        this.status('blocked', url);
        this.promptVerification();
        throw new BlockedError(url, Promise.resolve(false));
      }
    }
    await this.throttle();
    const page = await this.ensureNavPage();
    this.status('navigating', url);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    if ((await this.waitForRealSite(page, BLOCKED_WAIT_MS)) === null) {
      this.unresolvedBlock = true;
      this.status('blocked', url);
      // The escape hatch may have been filled in while the page sat on the
      // challenge: a relaunch applies it, no window needed.
      if (await this.applyManualClearance()) {
        throw new BlockedError(url, null);
      }
      // Queued right here, synchronously: the loads already waiting behind
      // this one must see the episode and wait for its outcome.
      throw new BlockedError(url, this.openVerification(url));
    }
    this.unresolvedBlock = false;
    if (expandBrackets) {
      await this.expandBrackets(page);
    }
    await page.waitForTimeout(500).catch(() => undefined);
    return await page.content();
  }

  /**
   * Polls until the page is unmistakably the site; null when waitMs runs
   * out. Same 2 s polling as before, but bounded by time.
   */
  private async waitForRealSite(page: Page, waitMs: number): Promise<string | null> {
    const deadline = engineTiming.now() + waitMs;
    while (true) {
      const html = await page.content().catch(() => '');
      if (this.isRealSite(html)) {
        return html;
      }
      if (page.isClosed()) {
        throw new Error(`navigation page closed while waiting for ${page.url()}`);
      }
      if (engineTiming.now() >= deadline) {
        return null;
      }
      await page.waitForTimeout(2000).catch(() => engineTiming.sleep(2000));
    }
  }

  /** Politeness gap with jitter — never let requests look bursty. */
  private async throttle(): Promise<void> {
    const gap = 1500 + Math.floor(Math.random() * 1500);
    const wait = this.lastNavigation + gap - engineTiming.now();
    if (wait > 0) {
      await engineTiming.sleep(wait);
    }
    this.lastNavigation = engineTiming.now();
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * Event pages lazy-render collapsed brackets (playoffs often ships as a
   * collapsed placeholder until clicked); expand every collapsed bracket so
   * the captured DOM carries the rendered matchups.
   */
  private async expandBrackets(page: Page): Promise<void> {
    for (let round = 0; round < 4; round++) {
      const collapsed = await page.$$('.slotted-bracket-header.collapsed').catch(() => []);
      if (!collapsed.length) {
        return;
      }
      for (const header of collapsed) {
        await header.click({ timeout: 3000 }).catch(() => undefined);
      }
      await page.waitForTimeout(1500).catch(() => undefined);
    }
  }

  /** CF ships several interstitial variants; all of them block page fetches
   *  via CSP, so only accept a page that unmistakably IS the site: real pages
   *  carry the site nav (challenge pages never do). Note genuine pages also
   *  contain CF beacon scripts (challenge-platform), so that string must NOT
   *  be treated as an interstitial marker. */
  private isRealSite(html: string): boolean {
    if (!html || html.includes('Just a moment') || html.includes('security verification')) {
      return false;
    }
    return html.includes('href="/matches"');
  }

  /**
   * Single-flight: image downloads and scorebot polling all arrive here, and
   * without the gate each concurrent caller would open its own page. A
   * failed park is not remembered — the next call retries.
   */
  private async ensureFetchPage(): Promise<Page> {
    if (this.fetchPage && !this.fetchPage.isClosed()) {
      return this.fetchPage;
    }
    return this.fetchPageFlight.run(() => this.parkFetchPage());
  }

  /** Parks a page of the session context on the HLTV origin for in-page fetches (F10). */
  private async parkFetchPage(): Promise<Page> {
    const context = await this.ensureContext();
    if (this.unresolvedBlock && this.inCooldown()) {
      // Known-blocked session: parking would only load another challenge
      // page (F11); the scorebot treats this like any other failed poll.
      throw new Error(CF_REQUIRED);
    }
    // The context may already hold a parked page the engine lost track of:
    // reuse it before opening another.
    const parked = context.pages().find((p) => p !== this.navPage && !p.isClosed() && p.url().includes(PARK_URL));
    if (parked) {
      this.fetchPage = parked;
      return parked;
    }
    const page = await context.newPage();
    // Park on the RSS feed: it shares the www.hltv.org origin (proper Origin
    // header + shared .hltv.org cookies for scorebot), is a tiny XML document
    // with zero page JS (a heavy homepage can starve the main thread and stall
    // evaluates), and is never Cloudflare-challenged.
    await page.goto(PARK_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => undefined);
    for (let round = 0; round < 3; round++) {
      if (round > 0) {
        await page.waitForTimeout(2000 * round).catch(() => undefined);
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => undefined);
      }
      for (let i = 0; i < 8; i++) {
        let html = '';
        try {
          html = await page.content();
        } catch {
          // still navigating
        }
        // Chrome renders RSS feeds as a built-in preview page, so the literal
        // '<rss' marker never appears in the serialized DOM. Any challenge-free
        // hltv.org document is a valid parking spot.
        const notChallenged = html && !html.includes('Just a moment') && !html.includes('security verification');
        if (notChallenged && page.url().includes('hltv.org')) {
          if (HltvEngine.debug) {
            console.log(`[engine] parked fetch page ok (round ${round}, manual-cookies=${this.appliedManual.cookies.length}, url=${page.url().slice(0, 50)})`);
          }
          this.fetchPage = page;
          return page;
        }
        if (HltvEngine.debug) {
          console.log(`[engine] park round ${round}/${i} not ready: url=${page.url().slice(0, 50)} head=${html.slice(0, 60).replace(/\s+/g, ' ')}`);
        }
        await page.waitForTimeout(2000).catch(() => undefined);
      }
    }
    await page.close().catch(() => undefined);
    if (HltvEngine.debug) {
      console.log('[engine] park FAILED after 3 rounds');
    }
    throw new Error('scorebot origin page stuck on Cloudflare challenge');
  }

  /** The episode a block waits for: the one already pending, a new one — unless the cooldown forbids it (F11) — or none. */
  private openVerification(url: string): Promise<boolean> {
    return this.episode ?? (this.inCooldown() ? Promise.resolve(false) : this.startEpisode(url));
  }

  /**
   * Single-flight verification episode. It is a task of the serial chain, so
   * loads queued after it wait for its outcome by construction, and a block
   * that finds one pending joins it instead of starting its own.
   */
  private startEpisode(url: string): Promise<boolean> {
    const run = this.serialize(() =>
      this.runEpisode(url).finally(() => {
        // Inside the task, before the chain moves on: the loads queued
        // behind the episode must find the gate open again.
        this.lastEpisodeEnd = engineTiming.now();
        this.episode = null;
      }),
    );
    this.episode = run.catch((e: unknown): boolean => {
      this.status('error', String(e).split('\n')[0]);
      return false;
    });
    return this.episode;
  }

  /**
   * Closes the headless session, opens the SAME profile in a visible window
   * (F7: one browser per profile; F8: the human click happens here), waits
   * for the real site, then resumes headless on the same profile (F3: the
   * clearance the window earned is valid headless). A window that is closed
   * or times out leaves the session down and blocked; the next request
   * relaunches it once the cooldown is over.
   */
  private async runEpisode(url: string): Promise<boolean> {
    this.status('verifying', url);
    if (HltvEngine.debug) {
      console.log(`[engine] verification episode: ${url}`);
    }
    this.promptVerification();
    await this.closeContext();
    let headful: BrowserContext;
    try {
      headful = await this.launchContext(false);
    } catch (e) {
      const reason = String(e).split('\n')[0];
      void vscode.window.showErrorMessage(t('cf.verifyWindowFail', { msg: reason }));
      this.status('error', reason);
      return false;
    }
    this.verifyContext = headful;
    const started = engineTiming.now();
    let cleared = false;
    try {
      const page = headful.pages()[0] ?? (await headful.newPage());
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => undefined);
      cleared = await this.waitForClearance(page, VERIFY_WAIT_MS);
    } finally {
      this.verifyContext = null;
      await headful.close().catch(() => undefined);
    }
    if (!cleared) {
      if (HltvEngine.debug) {
        console.log(`[engine] verification episode: not cleared after ${engineTiming.now() - started} ms`);
      }
      if (!this.disposed) {
        // dispose() closes the window too; that is no failed verification
        void vscode.window.showWarningMessage(t('cf.verifyIncomplete'));
      }
      this.status('error', CF_REQUIRED);
      return false;
    }
    if (HltvEngine.debug) {
      console.log(`[engine] verification episode: cleared in ${engineTiming.now() - started} ms`);
    }
    this.unresolvedBlock = false;
    try {
      // Still in 'verifying' as far as listeners are concerned: 'ready' follows.
      await this.launchSession(false);
      return true;
    } catch {
      return false; // status('error') already fired
    }
  }

  /**
   * Polls the verification page until it is the real site. Bounded, and it
   * ends as soon as the user closes the window.
   */
  private async waitForClearance(page: Page, timeoutMs: number): Promise<boolean> {
    const deadline = engineTiming.now() + timeoutMs;
    let closed = false;
    page.context().once('close', () => {
      closed = true;
    });
    while (engineTiming.now() < deadline && !closed) {
      try {
        const html = await page.content();
        if (this.isRealSite(html)) {
          // Give the clearance a moment to settle before the window closes.
          await page.waitForTimeout(800).catch(() => undefined);
          return true;
        }
      } catch {
        // page navigating between challenge and target — keep waiting
      }
      if (!closed) {
        await page.waitForTimeout(1000).catch(() => engineTiming.sleep(1000));
      }
    }
    return false;
  }

  /**
   * The warning with the "Verify now" button: the button opens a verification
   * at once when none is running. At most one per burst, since every load
   * refused by a blocked session would otherwise raise its own.
   */
  private promptVerification(): void {
    const now = engineTiming.now();
    if (now - this.promptedAt < PROMPT_DEDUPE_MS) {
      return;
    }
    this.promptedAt = now;
    void vscode.window.showWarningMessage(t('cf.verifyPrompt'), t('cf.verifyNow')).then((choice) => {
      if (choice === t('cf.verifyNow')) {
        void this.verifyInteractive();
      }
    });
  }

  private inCooldown(): boolean {
    return engineTiming.now() - this.lastEpisodeEnd < EPISODE_COOLDOWN_MS;
  }

  /**
   * Re-reads the escape hatch. Settings changed since the session context
   * was launched are applied by dropping that context — the UA is a launch
   * option — so the next request relaunches with them; no window is needed.
   * Resolves to whether that happened.
   */
  private async applyManualClearance(): Promise<boolean> {
    const manual = this.readManualClearance();
    if (manual.userAgent === this.appliedManual.userAgent && manual.token === this.appliedManual.token) {
      return false;
    }
    await this.closeContext();
    this.unresolvedBlock = false;
    return true;
  }

  /**
   * Escape hatch: a cf_clearance token + matching UA pasted by the user from a
   * trusted browser on the same public IP (settings hltv.cfClearance/hltv.userAgent).
   */
  private readManualClearance(): ManualClearance {
    const cfg = vscode.workspace.getConfiguration('hltv');
    const token = cfg.get<string>('cfClearance', '').trim();
    const ua = cfg.get<string>('userAgent', '').trim();
    return {
      userAgent: ua,
      token,
      cookies: token
        ? [
            {
              name: 'cf_clearance',
              value: token,
              domain: '.hltv.org',
              path: '/',
              expires: -1,
              secure: true,
              httpOnly: true,
              sameSite: 'Lax',
            },
          ]
        : [],
    };
  }

  /** Preference order (F1): the configured binary, Chrome for Testing, Google Chrome, Edge, bundled Chromium. */
  private launchAttempts(): LaunchChoice[] {
    const custom = vscode.workspace.getConfiguration('hltv').get<string>('browserPath', '');
    const attempts: LaunchChoice[] = [];
    if (custom) {
      attempts.push({
        key: `path:${custom}`,
        label: `configured browser (${custom})`,
        profile: profileLabel('configured', custom),
        executablePath: custom,
      });
    }
    const testing = this.detectChromeForTesting();
    if (testing) {
      attempts.push({
        key: `path:${testing}`,
        label: `Chrome for Testing (${testing})`,
        profile: profileLabel('chrome-for-testing', testing),
        executablePath: testing,
      });
    }
    const bundled = chromium.executablePath();
    attempts.push(
      { key: 'channel:chrome', label: 'Google Chrome', profile: 'google-chrome', channel: 'chrome' },
      { key: 'channel:msedge', label: 'Microsoft Edge', profile: 'microsoft-edge', channel: 'msedge' },
      { key: `bundled:${bundled}`, label: 'Chromium (Playwright-managed)', profile: profileLabel('chromium', bundled) },
    );
    return attempts;
  }

  /**
   * Find a Chrome for Testing binary installed via `npx @puppeteer/browsers
   * install chrome@…` — standard cache (~/.cache/puppeteer) or the npx default
   * cwd layout (~/chrome/linux-<ver>/chrome-linux64/chrome). ~/chrome wins
   * over the cache (the verified binary lives there, F1), newest within it.
   */
  private detectChromeForTesting(): string | null {
    if (this.detectedChromeForTesting !== undefined) {
      return this.detectedChromeForTesting;
    }
    const home = os.homedir();
    const roots = [path.join(home, '.cache', 'puppeteer'), path.join(home, 'chrome')];
    const found: { version: number[]; file: string; root: number }[] = [];
    roots.forEach((root, rank) => {
      const level1 = this.safeReaddir(root).map((e) => path.join(root, e));
      for (const dir of [root, ...level1]) {
        for (const sub of this.safeReaddir(dir)) {
          if (!/^chrome-linux/.test(sub)) {
            continue;
          }
          const file = path.join(dir, sub, 'chrome');
          if (fs.existsSync(file)) {
            const m = /(\d+)\.(\d+)\.(\d+)\.(\d+)/.exec(file);
            found.push({
              version: m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] : [0, 0, 0, 0],
              file,
              root: rank,
            });
          }
        }
      }
    });
    found.sort((a, b) => {
      if (a.root !== b.root) {
        return b.root - a.root;
      }
      for (let i = 0; i < 4; i++) {
        if (a.version[i] !== b.version[i]) {
          return b.version[i] - a.version[i];
        }
      }
      return 0;
    });
    this.detectedChromeForTesting = found[0]?.file ?? null;
    return this.detectedChromeForTesting;
  }

  private safeReaddir(dir: string): string[] {
    try {
      return fs.readdirSync(dir);
    } catch {
      return [];
    }
  }

  /**
   * Optional proxy (e.g. "http://127.0.0.1:7890"). Cloudflare's challenge
   * backend must be reachable through the same network path the user's normal
   * browser uses, or verification loops forever. Precedence: setting > env.
   */
  private proxyOption(): { server: string } | undefined {
    const configured = vscode.workspace.getConfiguration('hltv').get<string>('proxyServer', '').trim();
    if (configured) {
      return { server: configured };
    }
    const env = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy;
    return env ? { server: env } : undefined;
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('HLTV engine is disposed');
    }
  }

  /** The "no browser" message box opens the browserPath setting; shown once per session. */
  private showLaunchError(message: string): void {
    if (this.launchErrorShown) {
      return;
    }
    this.launchErrorShown = true;
    void vscode.window.showErrorMessage(message, t('engine.settings')).then((choice) => {
      if (choice === t('engine.settings')) {
        void vscode.commands.executeCommand('workbench.action.openSettings', 'hltv.browserPath');
      }
    });
  }

  private status(kind: EngineStatus, reason: string): void {
    if (HltvEngine.debug) {
      console.log(`[engine] ${kind}: ${reason}`);
    }
    for (const listener of [...this.statusListeners]) {
      try {
        listener(kind, reason);
      } catch (e) {
        if (HltvEngine.debug) {
          console.log(`[engine] status listener failed: ${String(e).split('\n')[0]}`);
        }
      }
    }
  }
}

/** What fetchImage() resolves to: the body, or why there is none. */
export type ImageFetchResult =
  | { base64: string; contentType: string }
  | { failure: 'timeout' | 'network' | 'http' | 'invalid'; status?: number };

export const engine = new HltvEngine();
