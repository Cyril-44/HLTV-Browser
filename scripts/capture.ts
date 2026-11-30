/**
 * Dev-only: capture REAL HLTV pages as regression fixtures — the HTML, a
 * full-page screenshot, DOM stats and the page's own network traffic — with
 * the browser setup that passes Cloudflare on this machine: the Chrome for
 * Testing binary under ~/chrome run like a person runs it (a real profile, a
 * visible window, no automation infobar). The profile must be a COPY of the
 * default one (the original is locked while the user's browser is open):
 *
 *   tar -C ~/.config/google-chrome-for-testing -cf - --exclude='Singleton*' . | tar -C /tmp/hltv-audit/cft-profile -xf -
 *   node scripts/capture.cjs --profile=/tmp/hltv-audit/cft-profile --headful
 *
 * One long-lived browser serves the whole run; pages load strictly one at a
 * time with a politeness gap after each (default 7 s). Work arrives through a
 * queue file (/tmp/hltv-audit/capture-queue.jsonl), one JSON object per line:
 *
 *   {"name":"matches","url":"https://www.hltv.org/matches"}            page → html + screenshot + net
 *   {"name":"event-1","url":"…/events/1/x","expand":true}              click open collapsed brackets first
 *   {"name":"match-live-1","url":"…","settleMs":45000}                 stay N ms before the snapshot (live traffic)
 *   {"op":"scorebot","name":"scorebot-1","matchId":1,"seconds":120}    record the extension's own scorebot session
  …+"token":"facts.…" (the page's data-scorebot-token) also records an
  official-protocol session (readyForDemo + readyForMatch with that token)
 *   {"op":"sample","name":"matches-timeline","url":"…"}                DOM counts over time + while scrolling
  {"op":"text","name":"hltv-everything.css","url":"https://resources.hltv.org/…"}   a stylesheet / script as served → text/
 *   {"op":"stop"}                                                       finish and exit
 *
 * Output under tests/fixtures/: html/<name>.html + index.json, shots/<name>.jpg,
 * net/<name>.jsonl (XHR/fetch/websocket traffic), scorebot/<name>.jsonl (active
 * session) and scorebot/<name>.passive.jsonl (the official page's own
 * scorebot traffic). Existing captures are kept unless "force": true. Three
 * consecutive challenge failures stop the worker instead of hammering the site.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserContext, CDPSession, Page, Request, Response } from 'playwright-core';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const FIXTURES = path.join(ROOT, 'tests', 'fixtures');
const HTML_DIR = path.join(FIXTURES, 'html');
const SHOT_DIR = path.join(FIXTURES, 'shots');
const NET_DIR = path.join(FIXTURES, 'net');
const SCOREBOT_DIR = path.join(FIXTURES, 'scorebot');
const INDEX = path.join(HTML_DIR, 'index.json');
const SCOREBOT = 'https://scorebot-lb.hltv.org';

const arg = (name: string, fallback: string): string => {
  const hit = process.argv.find((a) => a.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : fallback;
};
const QUEUE = arg('--queue', '/tmp/hltv-audit/capture-queue.jsonl');
const GAP_MS = Number(arg('--gap', '7000'));
/** How long a page may sit on the challenge before it counts as blocked: polls of 1.5 s. The checkbox of an interactive challenge shows up only after ~80 s, so a run with a human at the desk passes --polls=120. */
const REAL_SITE_POLLS = Number(arg('--polls', '40'));
const BROWSER = arg('--browser', path.join(os.homedir(), 'chrome', 'linux-153.0.8010.47', 'chrome-linux64', 'chrome'));
/** Persistent profile dir (a copy of ~/.config/google-chrome-for-testing). */
const PROFILE = arg('--profile', '');
const HEADFUL = process.argv.includes('--headful');

interface Entry {
  name: string;
  url: string;
  expand?: boolean;
  force?: boolean;
  settleMs?: number;
  op?: string;
  matchId?: number;
  seconds?: number;
  token?: string;
  /** op "media": how many real images to time */
  count?: number;
}

interface IndexEntry {
  name: string;
  url: string;
  capturedAt: string;
  bytes: number;
  title: string;
  finalUrl: string;
  userAgent: string;
  loadMs: number;
  settleMs: number;
  challenged: boolean;
  stats: Record<string, number>;
  cssUrls: string[];
}

const STAT_SELECTORS: Record<string, string> = {
  matchWrapper: '.match-wrapper',
  matchIdAttrs: '[data-match-id]',
  liveMatchWrapper: '.liveMatches .match-wrapper',
  eventHeadline: '.event-headline-text',
  resultCon: '.result-con',
  swissContainer: '.swiss-visual-container',
  swissColumn: '.swiss-visual-column',
  swissMatchup: '.swiss-visual-matchup',
  bracketPlaceholder: '[data-slotted-bracket-json]',
  bracketCollapsed: '.slotted-bracket-header.collapsed',
  mapholder: '.mapholder',
  scoreboardElement: '#scoreboardElement',
  canvas: 'canvas',
  newsArticle: 'article.newsitem',
  forumPost: '.post',
  teamBox: '.team-box',
  stylesheet: 'link[rel="stylesheet"]',
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const log = (m: string): void => console.log(`[capture ${new Date().toISOString().slice(11, 19)}] ${m}`);
const append = (file: string, rec: unknown): void => {
  appendFileSync(file, JSON.stringify(rec) + '\n');
};

function readIndex(): Map<string, IndexEntry> {
  if (!existsSync(INDEX)) {
    return new Map();
  }
  return new Map((JSON.parse(readFileSync(INDEX, 'utf8')) as IndexEntry[]).map((e) => [e.name, e]));
}

function writeIndex(index: Map<string, IndexEntry>): void {
  writeFileSync(INDEX, JSON.stringify([...index.values()], null, 1) + '\n');
}

const isRealSite = (html: string): boolean =>
  Boolean(html) && !html.includes('Just a moment') && !html.includes('security verification') && html.includes('href="/matches"');

const isScorebotUrl = (u: string): boolean => /scorebot-lb\.hltv\.org/i.test(u);

// ---------------------------------------------------------------------------
// network recorder: everything data-like the page does while it is open
// ---------------------------------------------------------------------------
interface Recorder {
  stop(): Promise<void>;
}

const DATA_TYPES = new Set(['xhr', 'fetch', 'websocket', 'eventsource']);

function attachRecorder(page: Page, cdp: CDPSession, name: string): Recorder {
  mkdirSync(NET_DIR, { recursive: true });
  mkdirSync(SCOREBOT_DIR, { recursive: true });
  const netFile = path.join(NET_DIR, `${name}.jsonl`);
  const sbFile = path.join(SCOREBOT_DIR, `${name}.passive.jsonl`);
  const t0 = Date.now();
  const pending = new Set<Promise<void>>();
  let wsBytes = 0;

  const onRequest = (req: Request): void => {
    const url = req.url();
    const t = Date.now() - t0;
    if (isScorebotUrl(url)) {
      append(sbFile, { t, dir: 'out', method: req.method(), type: req.resourceType(), url, body: req.postData() });
      return;
    }
    if (DATA_TYPES.has(req.resourceType())) {
      append(netFile, { t, dir: 'req', method: req.method(), type: req.resourceType(), url, body: req.postData()?.slice(0, 4000) ?? null });
    }
  };

  const onResponse = (res: Response): void => {
    const url = res.url();
    const t = Date.now() - t0;
    const type = res.request().resourceType();
    if (!isScorebotUrl(url) && !DATA_TYPES.has(type)) {
      return;
    }
    const head = { t, dir: 'in', status: res.status(), type, url };
    const isSocketIo = url.includes('socket.io');
    // keep bodies for scorebot packets and same-origin data calls; scripts only as metadata
    const keepBody = isSocketIo || (!isScorebotUrl(url) && DATA_TYPES.has(type) && /^https:\/\/www\.hltv\.org\//.test(url));
    if (!keepBody) {
      append(isScorebotUrl(url) ? sbFile : netFile, { ...head, mime: res.headers()['content-type'] ?? '' });
      return;
    }
    const p = Promise.race([res.text(), sleep(5000).then(() => '')]) // a streaming response never "finishes"
      .then((body) => {
        append(isScorebotUrl(url) ? sbFile : netFile, { ...head, mime: res.headers()['content-type'] ?? '', bytes: body.length, body: body.slice(0, 2_000_000) });
      })
      .catch((e: unknown) => append(isScorebotUrl(url) ? sbFile : netFile, { ...head, error: String(e).slice(0, 120) }))
      .finally(() => pending.delete(p));
    pending.add(p);
  };

  // WebSocket frames via CDP: the official client upgrades its socket right
  // after the handshake and the per-match stream (log, player state, radar
  // positions) only ever flows over the WebSocket.
  const wsUrls = new Map<string, string>();
  const fileFor = (url: string): string => (isScorebotUrl(url) ? sbFile : netFile);
  const onWsCreated = (e: { requestId: string; url: string }): void => {
    wsUrls.set(e.requestId, e.url);
    append(fileFor(e.url), { t: Date.now() - t0, dir: 'ws-open', url: e.url });
  };
  const onWsFrame = (dir: 'ws-in' | 'ws-out') => (e: { requestId: string; response: { payloadData: string } }): void => {
    const url = wsUrls.get(e.requestId) ?? '';
    const data = e.response.payloadData;
    if (wsBytes > 8_000_000) {
      return; // a high-frequency stream must not fill the disk
    }
    wsBytes += data.length;
    append(fileFor(url), { t: Date.now() - t0, dir, url, data: data.slice(0, 2_000_000) });
  };
  const onWsClosed = (e: { requestId: string }): void => {
    const url = wsUrls.get(e.requestId) ?? '';
    append(fileFor(url), { t: Date.now() - t0, dir: 'ws-close', url });
  };

  const onWsIn = onWsFrame('ws-in');
  const onWsOut = onWsFrame('ws-out');
  cdp.on('Network.webSocketCreated', onWsCreated);
  cdp.on('Network.webSocketFrameReceived', onWsIn);
  cdp.on('Network.webSocketFrameSent', onWsOut);
  cdp.on('Network.webSocketClosed', onWsClosed);
  page.on('request', onRequest);
  page.on('response', onResponse);
  return {
    async stop(): Promise<void> {
      page.off('request', onRequest);
      page.off('response', onResponse);
      cdp.off('Network.webSocketCreated', onWsCreated);
      cdp.off('Network.webSocketFrameReceived', onWsIn);
      cdp.off('Network.webSocketFrameSent', onWsOut);
      cdp.off('Network.webSocketClosed', onWsClosed);
      // never hang on a response body that never completes
      await Promise.race([Promise.all([...pending]), sleep(6000)]);
    },
  };
}

// ---------------------------------------------------------------------------
// page capture
// ---------------------------------------------------------------------------
/** Click open every collapsed bracket (playoffs ship collapsed and lazy). */
async function expandBrackets(page: Page): Promise<void> {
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

async function gotoRealSite(page: Page, url: string): Promise<{ ok: boolean; challenged: boolean; loadMs: number }> {
  const started = Date.now();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  let challenged = false;
  for (let i = 0; i < REAL_SITE_POLLS; i++) {
    const html = await page.content().catch(() => '');
    if (isRealSite(html)) {
      return { ok: true, challenged, loadMs: Date.now() - started };
    }
    challenged = true;
    if (i % 20 === 4) {
      // what the window shows, for whoever may be clicking a checkbox in it
      const shown = await page.evaluate(() => (document.body?.innerText ?? '').replace(/\s+/g, ' ').slice(0, 70)).catch(() => '?');
      log(`  …still on the challenge after ${Math.round((Date.now() - started) / 1000)}s: "${shown}"`);
    }
    await page.waitForTimeout(1500).catch(() => undefined);
  }
  return { ok: false, challenged, loadMs: Date.now() - started };
}

async function capture(page: Page, cdp: CDPSession, e: Entry, index: Map<string, IndexEntry>): Promise<boolean> {
  const started = Date.now();
  let lastError = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const recorder = attachRecorder(page, cdp, e.name);
    try {
      const loaded = await gotoRealSite(page, e.url);
      if (!loaded.ok) {
        lastError = 'challenge did not clear';
        log(`${e.name}: attempt ${attempt} — ${lastError}; backing off 30s`);
        await recorder.stop();
        await sleep(30000);
        continue;
      }
      await page.waitForTimeout(1500).catch(() => undefined); // let lazy/live JS settle
      if (e.settleMs) {
        await page.waitForTimeout(e.settleMs).catch(() => undefined);
      }
      if (e.expand) {
        await expandBrackets(page);
      }
      const finalHtml = await page.content();
      const facts = await page.evaluate((sels: Record<string, string>) => {
        const stats: Record<string, number> = {};
        for (const [key, sel] of Object.entries(sels)) {
          stats[key] = document.querySelectorAll(sel).length;
        }
        // wrappers inside collapsed/hidden sections (in the DOM, invisible)
        stats.hiddenMatchWrapper = [...document.querySelectorAll('.match-wrapper')].filter((el) => !(el as HTMLElement).offsetParent).length;
        return {
          title: document.title,
          finalUrl: location.href,
          userAgent: navigator.userAgent,
          scrollHeight: document.documentElement.scrollHeight,
          stats,
          cssUrls: [...document.querySelectorAll('link[rel="stylesheet"]')].map((l) => (l as HTMLLinkElement).href),
        };
      }, STAT_SELECTORS);
      mkdirSync(SHOT_DIR, { recursive: true });
      await page.screenshot({ path: path.join(SHOT_DIR, `${e.name}.jpg`), type: 'jpeg', quality: 90, fullPage: true });
      writeFileSync(path.join(HTML_DIR, `${e.name}.html`), finalHtml);
      index.set(e.name, {
        name: e.name,
        url: e.url,
        capturedAt: new Date().toISOString(),
        bytes: finalHtml.length,
        title: facts.title,
        finalUrl: facts.finalUrl,
        userAgent: facts.userAgent,
        loadMs: Date.now() - started,
        settleMs: e.settleMs ?? 0,
        challenged: loaded.challenged,
        stats: { ...facts.stats, scrollHeight: facts.scrollHeight },
        cssUrls: facts.cssUrls,
      });
      writeIndex(index);
      await recorder.stop();
      log(
        `${e.name}: ${finalHtml.length} B, shot saved, ${Date.now() - started}ms${loaded.challenged ? ' (challenge cleared)' : ''}` +
          ` — ${Object.entries(facts.stats).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(' ')}`,
      );
      return true;
    } catch (err) {
      lastError = String(err).split('\n')[0];
      log(`${e.name}: attempt ${attempt} threw ${lastError}`);
      await recorder.stop();
      await sleep(5000);
    }
  }
  log(`${e.name}: FAILED (${lastError})`);
  return false;
}

// ---------------------------------------------------------------------------
// op "sample": is the list rendered progressively? counts over time + scrolling
// ---------------------------------------------------------------------------
async function sampleTimeline(page: Page, e: Entry): Promise<void> {
  const samples: { at: number; note: string; wrappers: number; sections: number; scrollHeight: number }[] = [];
  const started = Date.now();
  const take = async (note: string): Promise<void> => {
    const s = await page.evaluate(() => ({
      wrappers: document.querySelectorAll('.match-wrapper').length,
      sections: document.querySelectorAll('.matches-list-section').length,
      scrollHeight: document.documentElement.scrollHeight,
    }));
    samples.push({ at: Date.now() - started, note, ...s });
  };
  const loaded = await gotoRealSite(page, e.url);
  if (!loaded.ok) {
    log(`${e.name}: sample FAILED (challenge)`);
    return;
  }
  await take('real-site-detected');
  for (const wait of [500, 1000, 2000, 3000]) {
    await page.waitForTimeout(wait);
    await take(`+${wait}ms`);
  }
  for (let i = 1; i <= 8; i++) {
    await page.evaluate(() => window.scrollBy(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(700);
    await take(`scroll-to-bottom #${i}`);
  }
  mkdirSync(NET_DIR, { recursive: true });
  writeFileSync(path.join(NET_DIR, `${e.name}.timeline.json`), JSON.stringify(samples, null, 1) + '\n');
  log(`${e.name}: timeline ${samples.map((s) => `${s.at}ms:${s.wrappers}/${s.sections}`).join('  ')}`);
}

// ---------------------------------------------------------------------------
// op "scorebot": record a session speaking the extension's own protocol
// ---------------------------------------------------------------------------
function escapeJson(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function recordScorebot(context: BrowserContext, e: Entry): Promise<void> {
  mkdirSync(SCOREBOT_DIR, { recursive: true });
  const file = path.join(SCOREBOT_DIR, `${e.name}.jsonl`);
  const id = e.matchId;
  if (!id) {
    log(`${e.name}: scorebot op needs matchId`);
    return;
  }
  // a page parked on the www.hltv.org origin: same cookies, same CORS view as the site's own polling
  const parked = await context.newPage();
  try {
    await parked.goto(`${'https://www.hltv.org'}/rss/news`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    for (let i = 0; i < 10 && !(await parked.content().catch(() => '')).includes('hltv'); i++) {
      await parked.waitForTimeout(1500);
    }
    const call = (url: string, init?: { method?: string; body?: string }, timeoutMs = 30000): Promise<{ status: number; body: string; error?: string }> =>
      parked.evaluate(
        async ({ url, init, timeoutMs }) => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const r = await fetch(url, {
              method: init?.method ?? 'GET',
              body: init?.body,
              headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
              credentials: 'include',
              signal: controller.signal,
            });
            return { status: r.status, body: await r.text() };
          } catch (err) {
            return { status: 0, body: '', error: String(err).split('\n')[0].slice(0, 200) };
          } finally {
            clearTimeout(timer);
          }
        },
        { url, init, timeoutMs },
      );
    const t0 = Date.now();
    // `wall` is the absolute time of the record: another measurement can align its own phases to this file
    const rec = (o: Record<string, unknown>): void => append(file, { t: Date.now() - t0, wall: Date.now(), ...o });
    const base = `${SCOREBOT}/socket.io/?EIO=4&transport=polling`;

    /** One polling-only socket session; `subscribe` sends the readyFor* posts. */
    const runSession = async (
      session: 'extension' | 'official',
      subscribe: (post: (body: string) => Promise<boolean>) => Promise<void>,
    ): Promise<void> => {
      const hs = await call(`${base}&t=${Date.now()}`, undefined, 15000);
      rec({ session, kind: 'handshake', ...hs });
      if (hs.status !== 200 || !hs.body.startsWith('0')) {
        log(`${e.name}: ${session} handshake failed (${hs.status} ${hs.error ?? ''})`);
        return;
      }
      const sid = (JSON.parse(hs.body.slice(1)) as { sid: string }).sid;
      const post = async (body: string): Promise<boolean> => {
        const r = await call(`${base}&t=${Date.now()}&sid=${sid}`, { method: 'POST', body }, 15000);
        rec({ session, kind: 'post', body, status: r.status, error: r.error });
        return r.status === 200;
      };
      await post('40');
      await subscribe(post);
      log(`${e.name}: ${session} session open (sid ${sid.slice(0, 8)})`);
      let polls = 0;
      let packets = 0;
      const names: Record<string, number> = {};
      while (Date.now() - t0 < (e.seconds ?? 90) * 1000) {
        const r = await call(`${base}&t=${Date.now()}&sid=${sid}`, undefined, 40000);
        rec({ session, kind: 'poll', status: r.status, bytes: r.body.length, error: r.error, body: r.body });
        if (r.status !== 200) {
          log(`${e.name}: ${session} poll failed (${r.status} ${r.error ?? ''}), stopping`);
          break;
        }
        polls++;
        for (const packet of r.body.split('\x1e').filter(Boolean)) {
          packets++;
          if (packet.startsWith('42')) {
            const name = /^"([A-Za-z]+)"/.exec(packet.slice(2, 60))?.[1] ?? '?';
            names[name] = (names[name] ?? 0) + 1;
          }
          if (packet === '2') {
            await post('3'); // engine.io ping → pong
          }
        }
      }
      log(`${e.name}: ${session} recorded ${packets} packets in ${polls} polls → ${JSON.stringify(names)}`);
    };

    const idList = escapeJson(JSON.stringify({ token: '', listIds: [id] }));
    const idOne = escapeJson(JSON.stringify({ token: '', listId: String(id) }));
    await Promise.all([
      // exactly what src/hltv/scorebot.ts sends today
      runSession('extension', async (post) => {
        await post(`42["readyForScores","${idList}"]`);
        await post(`42["readyForMatch","${idOne}"]`);
      }),
      e.token
        ? // what the official match page sends: both with the page's data-scorebot-token
          runSession('official', async (post) => {
            const auth = escapeJson(JSON.stringify({ token: e.token, listId: String(id) }));
            await post(`42["readyForDemo","${auth}"]`);
            await post(`42["readyForMatch","${auth}"]`);
          })
        : Promise.resolve(),
    ]);
    log(`${e.name}: done → ${path.relative(ROOT, file)}`);
  } finally {
    await parked.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// op "media": real-network image timings on the passed session. The same
// real images are fetched twice from a page on the site's origin with the
// engine's in-page fetch: the old way (one at a time, 150 ms apart) and the
// bounded queue (4 at a time). cache: 'reload' keeps the browser cache out
// of the comparison; the overlap is counted on the Node side, where the
// engine's queue lives too.
// ---------------------------------------------------------------------------
interface ImageTiming {
  ok: boolean;
  ms: number;
  ct: string;
  bytes?: number;
  status?: number;
  error?: string;
}

async function measureMedia(context: BrowserContext, e: Entry): Promise<void> {
  const count = e.count ?? 20;
  const page = await context.newPage();
  try {
    if (!(await gotoRealSite(page, e.url)).ok) {
      log(`${e.name}: page blocked — no media measured`);
      return;
    }
    const urls = await page.evaluate((n: number) => {
      const out: string[] = [];
      for (const img of document.querySelectorAll('img[src]')) {
        const src = (img as HTMLImageElement).src;
        if (/^https:\/\/img-cdn\.hltv\.org\//.test(src) && !out.includes(src)) {
          out.push(src);
        }
        if (out.length >= n) {
          break;
        }
      }
      return out;
    }, count);
    if (!urls.length) {
      log(`${e.name}: no img-cdn images on ${e.url}`);
      return;
    }
    const fetchOne = (url: string): Promise<ImageTiming> =>
      page.evaluate(async (u: string) => {
        const t0 = performance.now();
        try {
          const r = await fetch(u, { credentials: 'omit', cache: 'reload' });
          const ct = r.headers.get('content-type') ?? '';
          if (!r.ok) {
            return { ok: false, ms: performance.now() - t0, ct, status: r.status };
          }
          const bytes = (await r.arrayBuffer()).byteLength;
          return { ok: /^image\//.test(ct), ms: performance.now() - t0, ct, bytes };
        } catch (err) {
          return { ok: false, ms: performance.now() - t0, ct: '', status: 0, error: String(err).slice(0, 60) };
        }
      }, url);

    // the old loop: each image waited for the previous one, plus 150 ms
    const serialStart = Date.now();
    const serial: ImageTiming[] = [];
    for (const u of urls) {
      serial.push(await fetchOne(u));
      await sleep(150);
    }
    const serialMs = Date.now() - serialStart;

    // the bounded queue: 4 at a time
    const concurrentStart = Date.now();
    const queue = urls.map((url, index) => ({ url, index }));
    const concurrent: ImageTiming[] = new Array(urls.length);
    let inFlight = 0;
    let busiest = 0;
    const worker = async (): Promise<void> => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        inFlight++;
        busiest = Math.max(busiest, inFlight);
        concurrent[item.index] = await fetchOne(item.url);
        inFlight--;
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, urls.length) }, () => worker()));
    const concurrentMs = Date.now() - concurrentStart;

    const types = [...new Set([...serial, ...concurrent].filter((t) => t.ok).map((t) => t.ct))];
    const bytes = serial.reduce((n, t) => n + (t.bytes ?? 0), 0);
    mkdirSync(path.join(FIXTURES, 'media'), { recursive: true });
    const result = { page: e.url, capturedAt: new Date().toISOString(), count: urls.length, bytes, serialMs, concurrentMs, busiest, types, serial, concurrent, urls };
    writeFileSync(path.join(FIXTURES, 'media', `${e.name}.json`), JSON.stringify(result, null, 1) + '\n');
    log(
      `${e.name}: ${urls.length} images (${(bytes / 1024).toFixed(0)} KB, ${types.join(', ')}) — serial+150ms ${serialMs} ms · 4 at a time ${concurrentMs} ms (max overlap ${busiest}) · ` +
        `ok ${serial.filter((t) => t.ok).length}/${concurrent.filter((t) => t.ok).length}`,
    );
  } finally {
    await page.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// op "text": a stylesheet or script exactly as served (the browser renders it as text)
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// op "starve": does an image batch delay the live scorebot polling? A scorebot
// session of `matchId` polls for `seconds`; after 15 undisturbed seconds the
// media measurement (two full image batches) runs on another page of the
// same browser while the polling goes on. The poll gaps of the two phases
// are compared.
// ---------------------------------------------------------------------------
async function measureStarvation(context: BrowserContext, e: Entry): Promise<void> {
  if (!e.matchId || !e.seconds) {
    log(`${e.name}: starve op needs matchId + seconds`);
    return;
  }
  const recording = path.join(SCOREBOT_DIR, `${e.name}-scorebot.jsonl`);
  const scorebotRun = recordScorebot(context, { ...e, name: `${e.name}-scorebot`, op: 'scorebot' });
  await sleep(15_000);
  const mediaStart = Date.now();
  await measureMedia(context, e);
  const mediaEnd = Date.now();
  await scorebotRun;
  // absolute arrival times (ms since the epoch) of every poll reply
  const arrivals: number[] = [];
  for (const line of readFileSync(recording, 'utf8').split('\n')) {
    if (!line) {
      continue;
    }
    try {
      const rec = JSON.parse(line) as { wall?: number; kind?: string };
      if (rec.kind === 'poll' && rec.wall) {
        arrivals.push(rec.wall);
      }
    } catch {
      // a torn last line
    }
  }
  const gaps = (from: number, to: number): number[] => {
    const inside = arrivals.filter((t) => t >= from && t <= to);
    return inside.slice(1).map((t, i) => t - inside[i]);
  };
  const stats = (g: number[]): string => {
    if (!g.length) {
      return 'no polls';
    }
    const sorted = [...g].sort((a, b) => a - b);
    return `n=${g.length} median ${sorted[Math.floor(sorted.length / 2)]} ms max ${sorted[sorted.length - 1]} ms`;
  };
  const before = gaps(mediaStart - 15_000, mediaStart);
  const during = gaps(mediaStart, mediaEnd);
  mkdirSync(path.join(FIXTURES, 'media'), { recursive: true });
  const out = { matchId: e.matchId, polls: arrivals.length, mediaMs: mediaEnd - mediaStart, before, during };
  writeFileSync(path.join(FIXTURES, 'media', `${e.name}-gaps.json`), JSON.stringify(out, null, 1) + '\n');
  log(`${e.name}: ${arrivals.length} polls · image batches took ${mediaEnd - mediaStart} ms · poll gap in the 15 s before them: ${stats(before)} · while they ran: ${stats(during)}`);
}

async function saveText(context: BrowserContext, e: Entry): Promise<void> {
  const dir = path.join(FIXTURES, 'text');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, e.name);
  if (!e.force && existsSync(file) && statSync(file).size > 1000) {
    log(`${e.name}: already saved, skipped`);
    return;
  }
  const tab = await context.newPage();
  try {
    const res = await tab.goto(e.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const text = await tab.evaluate(() => document.body?.innerText ?? '');
    writeFileSync(file, text);
    log(`${e.name}: ${text.length} chars saved (HTTP ${res?.status() ?? '?'})`);
  } finally {
    await tab.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// worker
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  mkdirSync(HTML_DIR, { recursive: true });
  mkdirSync(path.dirname(QUEUE), { recursive: true });
  if (!existsSync(QUEUE)) {
    writeFileSync(QUEUE, '');
  }
  log(`browser: ${BROWSER}`);
  log(PROFILE ? `profile: ${PROFILE} (${HEADFUL ? 'headful' : 'headless'})` : 'default launch (headless, no profile)');
  let context: BrowserContext;
  if (PROFILE) {
    // The setup that passes Cloudflare on this machine: the Chrome for Testing
    // binary run like a person runs it — a real (persistent) profile, a visible
    // window, no automation infobar. The profile must be a COPY of the user's
    // default one: the original is locked while their browser is open.
    context = await chromium.launchPersistentContext(PROFILE, {
      headless: !HEADFUL,
      executablePath: BROWSER,
      ignoreDefaultArgs: ['--enable-automation'],
    });
  } else {
    context = await (await chromium.launch({ executablePath: BROWSER })).newContext();
  }
  const page = context.pages()[0] ?? (await context.newPage());
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  const index = readIndex();
  let offset = 0; // from the top: entries queued before start count too (done names are skipped below)
  let consecutiveFailures = 0;
  let stop = false;

  const alreadyCaptured = (e: Entry): boolean => {
    const file = path.join(HTML_DIR, `${e.name}.html`);
    return !e.force && existsSync(file) && statSync(file).size > 1000;
  };

  const processLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let e: Entry;
    try {
      e = JSON.parse(trimmed) as Entry;
    } catch {
      log(`bad queue line: ${trimmed.slice(0, 80)}`);
      return;
    }
    if (e.op === 'stop') {
      stop = true;
      return;
    }
    let ok = true;
    try {
      if (e.op === 'scorebot') {
        await recordScorebot(context, e);
      } else if (e.op === 'media') {
        await measureMedia(context, e);
      } else if (e.op === 'starve') {
        await measureStarvation(context, e);
      } else if (e.op === 'text') {
        if (!e.name || !/^https:\/\/(www|resources)\.hltv\.org\//.test(e.url ?? '')) {
          log(`text op needs name + an www/resources.hltv.org url: ${e.name}`);
          return;
        }
        await saveText(context, e);
      } else if (e.op === 'sample') {
        if (!e.url || !/^https:\/\/www\.hltv\.org\//.test(e.url)) {
          log(`refusing non-HLTV url: ${e.url}`);
          return;
        }
        await sampleTimeline(page, e);
      } else {
        if (!e.name || !e.url) {
          log(`queue entry needs name + url: ${trimmed.slice(0, 80)}`);
          return;
        }
        if (!/^https:\/\/www\.hltv\.org\//.test(e.url)) {
          log(`refusing non-HLTV url: ${e.url}`);
          return;
        }
        if (alreadyCaptured(e)) {
          log(`${e.name}: already captured, skipped`);
          return;
        }
        ok = await capture(page, cdp, e, index);
      }
    } catch (err) {
      log(`${e.name}: op threw ${String(err).split('\n')[0]}`);
      ok = false;
    }
    consecutiveFailures = ok ? 0 : consecutiveFailures + 1;
    if (consecutiveFailures >= 3) {
      log('three consecutive failures — stopping to avoid hammering the site');
      stop = true;
      return;
    }
    await sleep(GAP_MS); // politeness gap between page loads
  };

  log(`watching ${QUEUE} (gap ${GAP_MS} ms)`);
  while (!stop) {
    const size = existsSync(QUEUE) ? statSync(QUEUE).size : 0;
    if (size > offset) {
      const chunk = readFileSync(QUEUE).subarray(offset).toString('utf8');
      const lines = chunk.split('\n');
      // a trailing partial line (no newline yet) is left for the next poll
      const complete = chunk.endsWith('\n') ? lines.slice(0, -1) : lines.slice(0, -1);
      const consumed = complete.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0);
      offset += consumed;
      for (const line of complete) {
        await processLine(line);
        if (stop) {
          break;
        }
      }
    }
    if (!stop) {
      await sleep(500);
    }
  }
  await context.browser()?.close().catch(() => undefined);
  log('worker stopped');
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error('CAPTURE FAIL:', String(e).split('\n')[0]);
    process.exit(1);
  });
