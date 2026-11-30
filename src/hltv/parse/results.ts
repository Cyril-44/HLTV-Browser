import * as cheerio from 'cheerio';
import { ResultMatch } from '../types';

/**
 * Map abbreviations a BO1 row of the results list carries where a BO3/BO5 row
 * carries "bo3"/"bo5" (".map-text"), by lowercase abbreviation. Only
 * abbreviations seen on the real page are listed: anything else is kept
 * verbatim ("bo3", "bo5", "def" for a win by default).
 */
const BO1_MAPS = new Map<string, string>([
  ['inf', 'Inferno'],
  ['mrg', 'Mirage'],
  ['nuke', 'Nuke'],
  ['anc', 'Ancient'],
  ['cch', 'Cache'],
  ['anb', 'Anubis'],
  ['d2', 'Dust2'],
]);

export function parseResultsPage(html: string): ResultMatch[] {
  const $ = cheerio.load(html);
  // The same match can appear twice (event tab + "all results" list); the
  // all-results copy carries data-zonedgrouping-entry-unix, so prefer it.
  const byId = new Map<number, ResultMatch>();
  // A page filtered to one event (/results?event=<id>) leaves the event column
  // out of its rows; the filter header above them names that event.
  const filterEvent = $('.filter-event-name a[href*="/events/"]').first();
  const filterEventName = filterEvent.text().trim();
  const filterEventHref = filterEvent.attr('href') ?? '';

  for (const con of $('.result-con')) {
    const $con = $(con);
    const a = $con.find('a.a-reset').first();
    const href = a.attr('href') ?? '';
    const idMatch = /\/matches\/(\d+)\//.exec(href);
    if (!idMatch) {
      continue;
    }
    const id = Number(idMatch[1]);

    const scoreText = $con.find('.result-score').first().text().trim(); // "2 - 0"
    const [score1 = '', score2 = ''] = scoreText.split('-').map((s) => s.trim());

    const teamCells = $con.find('.team-cell');
    const team1 = teamCells.eq(0).find('.team').first().text().trim();
    const team2 = teamCells.eq(1).find('.team').first().text().trim();

    const eventName = $con.find('.event-name').first().text().trim() || filterEventName;
    const eventHref = $con.find('.event a[href*="/events/"], td.event a[href*="/events/"]').attr('href') ?? filterEventHref;
    const eventIdMatch = /\/events\/(\d+)/.exec(eventHref);

    // a BO1 row carries the map where a BO3/BO5 row carries its format
    const mapText = $con.find('.map-text').first().text().trim();
    const map = BO1_MAPS.get(mapText.toLowerCase());

    // Per-row epoch (ms). Day-group headers only exist as a JS-rendered
    // fallback when the row attribute is missing.
    const entryUnix = $con.attr('data-zonedgrouping-entry-unix');
    const dayHeader = $con.closest('.results-sublist').find('[data-unix]').first();
    const startTime = entryUnix
      ? Number(entryUnix)
      : dayHeader.attr('data-unix')
        ? Number(dayHeader.attr('data-unix'))
        : null;

    const parsed: ResultMatch = {
      id,
      url: href,
      team1: { id: null, name: team1 },
      team2: { id: null, name: team2 },
      score1,
      score2,
      event: { id: eventIdMatch ? Number(eventIdMatch[1]) : null, name: eventName },
      startTime,
      format: map ? 'bo1' : mapText,
      ...(map ? { map } : {}),
      stars: $con.find('.stars .fa-star:not(.faded), .stars i[class*=star]').length,
    };
    const existing = byId.get(id);
    if (!existing || (existing.startTime === null && parsed.startTime !== null)) {
      byId.set(id, parsed);
    }
  }
  return [...byId.values()];
}
