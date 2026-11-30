import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import * as cheerio from 'cheerio';
import { engine } from './engine';
import { TtlCache } from './cache';
import { parseMatchesPage } from './parse/matches';
import { parseResultsPage } from './parse/results';
import { parseEventsPage } from './parse/events';
import { parseMatchPage } from './parse/matchPage';
import { parseEventPage } from './parse/eventPage';
import { parseNewsList, parseNewsArticle } from './parse/news';

import { Match, ResultMatch, EventSummary, EventDetail, MatchDetail, NewsItem, NewsDetail, StatRow, StatsTable } from './types';

const BASE = 'https://www.hltv.org';

/** Rows on one results page: a page this full may be followed by another one. */
export const RESULTS_PAGE_SIZE = 100;

/**
 * Session snapshot cache: a page is fetched at most once per VSCode session
 * and reused forever — exactly the request pattern of the original extension
 * that never tripped Cloudflare. Manual refresh (refresh commands) is the
 * only path that clears these.
 */
function snapshotCache<T>(): TtlCache<T> {
  return new TtlCache<T>(Number.POSITIVE_INFINITY);
}

const caches = {
  matches: snapshotCache<Match[]>(),
  results: snapshotCache<ResultMatch[]>(),
  events: snapshotCache<EventSummary[]>(),
  eventMatches: new Map<number, TtlCache<Match[]>>(),
  eventResults: new Map<number, TtlCache<ResultMatch[]>>(),
  matchDetail: snapshotCache<MatchDetail>(),
  eventDetail: snapshotCache<EventDetail>(),
  news: snapshotCache<NewsItem[]>(),
  newsDetail: snapshotCache<NewsDetail>(),
};

/** Forget one detail page so the next load refetches it. */
export function clearDetailCache(path: string): void {
  caches.matchDetail.delete(path);
  caches.eventDetail.delete(path);
  caches.newsDetail.delete(path);
}

/** Manual refresh: forget every fetched page so the next load refetches. */
export function clearAllCaches(): void {
  caches.matches.clear();
  caches.results.clear();
  caches.events.clear();
  caches.eventMatches.clear();
  caches.eventResults.clear();
  caches.matchDetail.clear();
  caches.eventDetail.clear();
  caches.news.clear();
  caches.newsDetail.clear();
  // the stylesheets are fetched pages like the others: after a refresh they
  // are read again, whatever the session had cached
  cssCache.clear();
  sheetCache.clear();
}

async function html(path: string, expandBrackets = false): Promise<string> {
  const url = path.startsWith('http') ? path : BASE + path;
  return engine.getHtml(url, expandBrackets);
}

export function getMatches(): Promise<Match[]> {
  return caches.matches.wrap('matches', async () =>
    parseMatchesPage(await html('/matches')));
}

/** Results page by offset (100 per page) — powers "load more" history. */
export function getResults(offset = 0): Promise<ResultMatch[]> {
  return caches.results.wrap(`results:${offset}`, async () =>
    parseResultsPage(await html(offset ? `/results?offset=${offset}` : '/results')));
}

export function getEvents(): Promise<EventSummary[]> {
  return caches.events.wrap('events', async () => {
    const events = parseEventsPage(await html('/events'));
    // Big-block (featured) tournaments first — ongoing featured (like a
    // running StarLadder) above upcoming featured — then small ongoing
    // events, then everything else by date.
    const rank = (e: EventSummary): number => (e.big ? 2 : 0) + (e.ongoing ? 1 : 0);
    return events.sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) {
        return rb - ra;
      }
      return (a.dateStart ?? 0) - (b.dateStart ?? 0);
    });
  });
}

export function getEventMatches(eventId: number): Promise<Match[]> {
  let cache = caches.eventMatches.get(eventId);
  if (!cache) {
    cache = snapshotCache<Match[]>();
    caches.eventMatches.set(eventId, cache);
  }
  return cache.wrap(String(eventId), async () =>
    parseMatchesPage(await html(`/events/${eventId}/matches`)));
}

/**
 * Past results of one event (/results?event=<id> filters correctly), 100 by
 * offset like the global list; every (event, offset) page is cached on its own.
 */
export function getEventResults(eventId: number, offset = 0): Promise<ResultMatch[]> {
  let cache = caches.eventResults.get(eventId);
  if (!cache) {
    cache = snapshotCache<ResultMatch[]>();
    caches.eventResults.set(eventId, cache);
  }
  return cache.wrap(String(offset), async () =>
    parseResultsPage(await html(offset ? `/results?event=${eventId}&offset=${offset}` : `/results?event=${eventId}`)));
}

export function getMatchDetail(path: string): Promise<MatchDetail> {
  return caches.matchDetail.wrap(path, async () =>
    parseMatchPage(await html(path), path));
}

export function getEventDetail(path: string): Promise<EventDetail> {
  return caches.eventDetail.wrap(path, async () =>
    parseEventPage(await html(path, true), path));
}

export function getNews(): Promise<NewsItem[]> {
  return caches.news.wrap('news', async () =>
    parseNewsList(await html('/')));
}

/** Extract the page's stylesheet URLs for native news rendering. */
export function extractCssUrls(pageHtml: string): string[] {
  const urls: string[] = [];
  const re = /<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(pageHtml))) {
    const href = m[1];
    urls.push(href.startsWith('http') ? href : BASE + href);
  }
  return urls;
}

export interface SiteStylesheets {
  /** every sheet that could be read, in cascade order */
  css: string;
  /** true only when the page's whole stylesheet set was read */
  complete: boolean;
  /** the URLs that could not be read */
  missing: string[];
}

/** complete stylesheet sets, one per URL list, for the session */
const cssCache = new TtlCache<SiteStylesheets>(Number.POSITIVE_INFINITY);
/**
 * One successfully read sheet per URL. A sheet that loaded stays here even
 * when its sibling failed, so a retry refetches only what is missing.
 */
const sheetCache = new TtlCache<string>(Number.POSITIVE_INFINITY);
const cssFlights = new Map<string, Promise<SiteStylesheets>>();

/**
 * Where read stylesheets are kept across sessions (the extension's global
 * storage), or null for memory only. Their URLs carry a version or a content
 * hash, so a sheet read once is the sheet the page will keep linking to; a
 * changed sheet comes under a new URL. Two fewer requests per session.
 */
let sheetDiskDir: string | null = null;

export function setCacheDir(dir: string): void {
  sheetDiskDir = dir;
}

function sheetFile(url: string): string | null {
  return sheetDiskDir ? path.join(sheetDiskDir, `${createHash('sha1').update(url).digest('hex')}.css`) : null;
}

/**
 * Read the page's stylesheets — serially, one navigation at a time, in
 * cascade order. Native rendering (brackets, Swiss rounds, the article) needs
 * the WHOLE set: with the main layout sheet missing and only the icon sheet
 * present, the page still "has CSS", so a partial result used to be cached
 * for the rest of the session and the brackets rendered broken, with no way
 * back to the text view. An incomplete set is therefore reported, never
 * cached, and the callers fall back to text until a retry completes it.
 */
export function getSiteStylesheets(urls: string[]): Promise<SiteStylesheets> {
  const key = urls.join('|');
  const cached = cssCache.get(key);
  if (cached) {
    return Promise.resolve(cached);
  }
  const pending = cssFlights.get(key);
  if (pending) {
    return pending;
  }
  const flight = (async (): Promise<SiteStylesheets> => {
    const sheets: string[] = [];
    const missing: string[] = [];
    for (const url of urls) {
      // an empty answer is a sheet that did not load: it must reject here, or
      // the per-sheet cache would remember '' as a success and never retry it
      const css = await sheetCache
        .wrap(url, async () => {
          const file = sheetFile(url);
          const stored = file ? await fsp.readFile(file, 'utf8').catch(() => '') : '';
          if (stored) {
            return stored;
          }
          const text = await engine.getText(url);
          if (!text) {
            throw new Error(`stylesheet not loaded: ${url}`);
          }
          if (file) {
            // a failed write only costs the next session one request
            await fsp.mkdir(sheetDiskDir as string, { recursive: true }).catch(() => undefined);
            await fsp.writeFile(file, text).catch(() => undefined);
          }
          return text;
        })
        .catch(() => '');
      if (css) {
        sheets.push(css);
      } else {
        missing.push(url);
      }
    }
    const result: SiteStylesheets = { css: sheets.join('\n'), complete: urls.length > 0 && missing.length === 0, missing };
    if (result.complete) {
      cssCache.set(key, result);
    }
    return result;
  })().finally(() => cssFlights.delete(key));
  cssFlights.set(key, flight);
  return flight;
}

/** The complete cascade, or an error — for callers that cannot render without it. */
export async function getSiteCss(urls: string[]): Promise<string> {
  const sheets = await getSiteStylesheets(urls);
  if (!sheets.complete) {
    throw new Error(
      sheets.css
        ? `stylesheet not loaded: ${sheets.missing.join(', ')}`
        : 'no stylesheet could be loaded',
    );
  }
  return sheets.css;
}

export function getNewsDetail(path: string): Promise<NewsDetail> {
  return caches.newsDetail.wrap(path, async () => {
    const raw = await html(path);
    const detail = parseNewsArticle(raw, path);
    detail.cssUrls = extractCssUrls(raw);
    return detail;
  });
}


export type { Match, ResultMatch, EventSummary, EventDetail, MatchDetail, NewsItem, NewsDetail, StatsTable };
