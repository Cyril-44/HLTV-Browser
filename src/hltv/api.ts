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
  // the stylesheet is a fetched page like the others: after a refresh it is
  // read again, whatever the session had cached
  cssCache.clear();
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

const cssCache = new TtlCache<string>(Number.POSITIVE_INFINITY);

/**
 * Fetch HLTV's stylesheet bundle — serially, one navigation at a time, in
 * cascade order — and cache it for the session. Rejects when not a single
 * sheet could be read: an outage must not be what the cache remembers for the
 * rest of the session, so nothing is stored and the next call tries again.
 */
export function getSiteCss(urls: string[]): Promise<string> {
  return cssCache.wrap(urls.join('|'), async () => {
    const sheets: string[] = [];
    for (const u of urls.slice(0, 3)) {
      const css = await engine.getText(u).catch(() => '');
      if (css) {
        sheets.push(css);
      }
    }
    if (!sheets.length) {
      throw new Error('no stylesheet could be loaded');
    }
    return sheets.join('\n');
  });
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
