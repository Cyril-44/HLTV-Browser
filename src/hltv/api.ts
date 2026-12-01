import { TtlCache } from './cache';
import { engine } from './engine';
import { parseEventPage } from './parse/eventPage';
import { parseEventsPage } from './parse/events';
import { parseMatchPage } from './parse/matchPage';
import { parseMatchesPage } from './parse/matches';
import { parseNewsArticle, parseNewsList } from './parse/news';
import { parseResultsPage } from './parse/results';
import { clearStylesheetCache } from './stylesheets';
import type { EventDetail, EventSummary, Match, MatchDetail, NewsDetail, NewsItem, ResultMatch } from './types';

export { getSiteCss, getSiteStylesheets, setCacheDir } from './stylesheets';
export type { SiteStylesheets } from './stylesheets';
export type { EventDetail, EventSummary, Match, MatchDetail, NewsDetail, NewsItem, ResultMatch, StatsTable } from './types';

const BASE = 'https://www.hltv.org';

/** Rows on one results page: a page this full may be followed by another one. */
export const RESULTS_PAGE_SIZE = 100;

// Keep parsed pages for the session. Manual refresh invalidates the snapshots.
const caches = {
  matches: new TtlCache<Match[]>(),
  results: new TtlCache<ResultMatch[]>(),
  events: new TtlCache<EventSummary[]>(),
  matchDetail: new TtlCache<MatchDetail>(),
  eventDetail: new TtlCache<EventDetail>(),
  news: new TtlCache<NewsItem[]>(),
  newsDetail: new TtlCache<NewsDetail>(),
};

function loadPage<T>(
  cache: TtlCache<T>,
  pagePath: string,
  parse: (html: string, pagePath: string) => T,
  expandBrackets = false,
): Promise<T> {
  const url = pagePath.startsWith('http') ? pagePath : BASE + pagePath;
  return cache.wrap(pagePath, async () => parse(await engine.getHtml(url, expandBrackets), pagePath));
}

export function clearDetailCache(path: string): void {
  caches.matchDetail.delete(path);
  caches.eventDetail.delete(path);
  caches.newsDetail.delete(path);
}

export function clearAllCaches(): void {
  for (const cache of Object.values(caches)) {
    cache.clear();
  }
  clearStylesheetCache();
}

export function getMatches(): Promise<Match[]> {
  return loadPage(caches.matches, '/matches', parseMatchesPage);
}

export function getEventMatches(eventId: number): Promise<Match[]> {
  return loadPage(caches.matches, `/events/${eventId}/matches`, parseMatchesPage);
}

export function getResults(offset = 0): Promise<ResultMatch[]> {
  return loadPage(caches.results, offset ? `/results?offset=${offset}` : '/results', parseResultsPage);
}

export function getEventResults(eventId: number, offset = 0): Promise<ResultMatch[]> {
  const eventPath = `/results?event=${eventId}`;
  return loadPage(caches.results, offset ? `${eventPath}&offset=${offset}` : eventPath, parseResultsPage);
}

export function getEvents(): Promise<EventSummary[]> {
  return loadPage(caches.events, '/events', (html) => {
    const rank = (event: EventSummary): number => (event.big ? 2 : 0) + (event.ongoing ? 1 : 0);
    return parseEventsPage(html).sort((a, b) =>
      rank(b) - rank(a) || (a.dateStart ?? 0) - (b.dateStart ?? 0),
    );
  });
}

export function getMatchDetail(path: string): Promise<MatchDetail> {
  return loadPage(caches.matchDetail, path, parseMatchPage);
}

export function getEventDetail(path: string): Promise<EventDetail> {
  return loadPage(caches.eventDetail, path, parseEventPage, true);
}

export function getNews(): Promise<NewsItem[]> {
  return loadPage(caches.news, '/', parseNewsList);
}

export function getNewsDetail(path: string): Promise<NewsDetail> {
  return loadPage(caches.newsDetail, path, parseNewsArticle);
}
