import * as cheerio from 'cheerio';
import { CheerioAPI } from 'cheerio';
import {
  MatchDetail,
  MapBlock,
  StatsTable,
  StatRow,
  LineupPlayer,
  TeamPastMatches,
  VetoSimulation,
  PickAWinner,
  MapStatsTab,
  MapStatsCell,
  HeadToHeadMap,
  HeadToHeadSummary,
} from '../types';

/** A cheerio selection of elements — cheerio exports no element type of its own. */
type Selection = ReturnType<CheerioAPI>;

export function parseMatchPage(html: string, url: string): MatchDetail {
  const $ = cheerio.load(html);

  const sb = $('#scoreboardElement');
  const idFromUrl = /\/matches\/(\d+)\//.exec(url);
  const id = sb.attr('data-scorebot-id') ? Number(sb.attr('data-scorebot-id')) : idFromUrl ? Number(idFromUrl[1]) : 0;

  // Header (sticky dropdown has teams + time regardless of live state)
  const team1Name = $('.dropdownTeam.team1 .teamName').first().text().trim() || $('.team1 .teamName').first().text().trim();
  const team2Name = $('.dropdownTeam.team2 .teamName').first().text().trim() || $('.team2 .teamName').first().text().trim();
  const team1Href = $('.dropdownTeam.team1').attr('href') ?? '';
  const team2Href = $('.dropdownTeam.team2').attr('href') ?? '';

  const timeEl = $('.dropdownTimeAndEvent .time[data-unix], .timeAndEvent .time[data-unix]').first();
  const startTime = timeEl.attr('data-unix') ? Number(timeEl.attr('data-unix')) : null;

  const eventLink = $('.timeAndEvent a[href*="/events/"]').first();
  const eventName = eventLink.find('.event-name').text().trim() || $('.timeAndEvent .event').first().text().trim();
  const eventHref = eventLink.attr('href') ?? '';
  const eventIdMatch = /\/events\/(\d+)/.exec(eventHref);

  // ".veto-box .padding.preformatted-text" holds "Best of 3 (LAN)  * Stage name"
  const preformatted = $('.veto-box .padding.preformatted-text').first().text().replace(/\s+/g, ' ').trim();
  const [formatPart, stagePart] = preformatted.split('*');
  const stage = (stagePart ?? '').trim();
  const format = (formatPart ?? '').trim();

  const live = sb.length > 0;

  const vetoes = parseVetoes($);
  const maps = parseMaps($);
  const { statMaps, stats } = parseStats($);
  const lineups = parseLineups($);
  const pastMatches = parsePastMatches($);
  const headToHead = parseHeadToHead($);

  return {
    id,
    url,
    team1: { id: teamId(team1Href), name: team1Name },
    team2: { id: teamId(team2Href), name: team2Name },
    startTime,
    event: { id: eventIdMatch ? Number(eventIdMatch[1]) : null, name: eventName },
    stage,
    format,
    live,
    seriesScore: parseSeriesScore($),
    vetoes,
    maps,
    statMaps,
    stats,
    lineups,
    pastMatches,
    scorebot: sb.attr('data-scorebot-id')
      ? {
          url: sb.attr('data-scorebot-url') ?? 'https://scorebot-lb.hltv.org',
          id: Number(sb.attr('data-scorebot-id')),
          team1Id: numOrNull(sb.attr('data-team1-id')),
          team2Id: numOrNull(sb.attr('data-team2-id')),
          liveMap: parseLiveMap(sb.attr('class') ?? ''),
          playerPictures: parsePlayerPictures(sb.attr('data-player-pictures')),
        }
      : null,
    scorebotToken: sb.attr('data-scorebot-token') ?? null,
    vetoSimulation: parseVetoSimulation($, team1Name, team2Name),
    pickAWinner: parsePickAWinner($),
    mapStats: parseMapStats($),
    headToHead: headToHead?.maps,
    headToHeadSummary: headToHead?.summary,
  };
}

function teamId(href: string): number | null {
  const m = /\/team\/(\d+)\//.exec(href);
  return m ? Number(m[1]) : null;
}

function numOrNull(v: string | undefined): number | null {
  return v && /^\d+$/.test(v) ? Number(v) : null;
}

const clean = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** "74%" / "48%" → 74; the page prints "-" (or nothing) when there is no data. */
function percent(s: string): number | null {
  const m = /(\d+(?:\.\d+)?)\s*%/.exec(s);
  return m ? Number(m[1]) : null;
}

/** "31 maps" / "44 possibilities" → 31 / 44; null without a number. */
function leadingCount(s: string): number | null {
  const m = /^\s*(\d+)\b/.exec(s);
  return m ? Number(m[1]) : null;
}

/**
 * Maps won per team, "1 : 2". The header prints them beside the team names
 * once the match is over (a BO1 prints its map score there); the header of a
 * live match has no such element, hence ''.
 */
function parseSeriesScore($: CheerioAPI): string {
  const side = (n: 1 | 2): string => {
    const div = $(`.teamsBox .team${n}-gradient`).first().children('div').first();
    const value = div.text().trim();
    return /^\d+$/.test(value) ? value : '';
  };
  const [a, b] = [side(1), side(2)];
  return a && b ? `${a} : ${b}` : '';
}

/**
 * The map HLTV's own scoreboard was on when the page was fetched, wire form:
 * #scoreboardElement carries "live-map-de_cache" as a class.
 */
function parseLiveMap(cls: string): string | null {
  const m = /\blive-map-(de_[a-z0-9_]+)/i.exec(cls);
  return m ? m[1].toLowerCase() : null;
}

/** data-player-pictures: JSON (&quot;-encoded on the wire), lower-case nick → photo URL. */
function parsePlayerPictures(raw: string | undefined): { [nick: string]: string } {
  if (!raw) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return {};
    }
    const out: { [nick: string]: string } = {};
    for (const [nick, photo] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof photo === 'string') {
        out[nick.toLowerCase()] = photo;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Only the real veto: the sponsored "Veto simulation" box repeats the steps with percentages. */
function parseVetoes($: CheerioAPI): string[] {
  const vetoes: string[] = [];
  $('.veto-box:not(.simulated-veto)').each((_, box) => {
    const $box = $(box);
    if ($box.find('.preformatted-text').length) {
      return;
    }
    for (const div of $box.find('.padding > div')) {
      const text = clean($(div).text());
      if (/^\d+\./.test(text)) {
        vetoes.push(text);
      }
    }
  });
  return vetoes;
}

/** Real map cards only — `.mapholder.simulated-map` are the sponsored "Simulated" veto ("Cache - 85%"). */
function parseMaps($: CheerioAPI): MapBlock[] {
  const maps: MapBlock[] = [];
  for (const el of $('.mapholder:not(.simulated-map)')) {
    const $el = $(el);
    const name = $el.find('.mapname').first().text().trim() || $el.find('[class*="map-name"]').first().text().trim();
    if (!name) {
      continue;
    }
    const score1 = $el.find('.results-left .results-team-score').first().text().trim();
    const score2 = $el.find('.results-right .results-team-score').first().text().trim();
    const halves = $el.find('.results-center-half-score').first().text().replace(/\s+/g, '').trim();
    const statsUrl = $el.find('a.results-stats').attr('href') ?? '';
    maps.push({
      name,
      score1: score1 || '-',
      score2: score2 || '-',
      halves,
      statsUrl,
    });
  }
  return maps;
}

/**
 * "Veto simulation" (sponsored brainchat block, present in the DOM only when the
 * page renders it). Per starting team one alternative veto of `.simulated-veto-step`
 * items — "1. <logo> <team> removes Inferno" + a `.simulated-veto-step-chance` —
 * then the "Map chances" list, which reuses the step class for map + chance pairs.
 */
function parseVetoSimulation($: CheerioAPI, team1: string, team2: string): VetoSimulation | undefined {
  const box = $('.veto-box.simulated-veto').first();
  if (!box.length) {
    return undefined;
  }
  // a step without its chance span: the sentence alone
  const stepText = ($step: Selection): string => clean($step.clone().find('.simulated-veto-step-chance').remove().end().text());
  const stepChance = ($step: Selection): number | null => percent($step.find('.simulated-veto-step-chance').first().text());
  const teamOf = (tab: Selection): 1 | 2 => {
    const logo = tab.find('img').first();
    const name = logo.attr('title') || logo.attr('alt') || '';
    return name && name === team2 && name !== team1 ? 2 : 1;
  };
  const startChance: [number | null, number | null] = [null, null];
  const alternatives: VetoSimulation['alternatives'] = [];
  for (const alt of box.find('.simulated-veto-alt')) {
    const $alt = $(alt);
    const index = /simulated-veto-alt--(\d)/.exec($alt.attr('class') ?? '')?.[1] ?? '0';
    const tab = box.find(`.simulated-veto-tab--${index}`).first();
    const team = teamOf(tab);
    startChance[team - 1] = percent(tab.text());
    const steps = $alt
      .find('.simulated-veto-step')
      .map((_, step) => ({ text: stepText($(step)), chance: stepChance($(step)) }))
      .get();
    alternatives.push({ team, steps, mapsLine: clean($alt.find('.simulated-veto-maps-line').first().text()) });
  }
  const mapChances = box
    .find('.simulated-veto-chances-list .simulated-veto-step')
    .map((_, step) => ({ map: stepText($(step)), chance: stepChance($(step)) }))
    .get();
  return { startChance, alternatives, mapChances };
}

/** Community poll: two team names and the share of votes each got. */
function parsePickAWinner($: CheerioAPI): PickAWinner | undefined {
  const box = $('.pick-a-winner-wrapper').first();
  const names = box.find('.pick-a-winner-team-name').map((_, el) => clean($(el).text())).get();
  if (names.length < 2) {
    return undefined;
  }
  const share = (side: string): number | null => percent(box.find(`.pick-a-winner-team-percentage.${side}`).first().text());
  return { team1: names[0], team2: names[1], pct1: share('team-1'), pct2: share('team-2') };
}

/**
 * "Map stats": three panels `[map-stats-infobox="wins"|"picks"|"bans"]` — Win %
 * visible, the other two as hidden nodes switched client-side. The second figure
 * of a cell is "N maps" on wins but "N possibilities" on picks/bans.
 */
function parseMapStats($: CheerioAPI): MapStatsTab[] | undefined {
  const box = $('.map-stats-infobox').first();
  if (!box.length) {
    return undefined;
  }
  const team1 = clean(box.find('.map-stats-infobox-legend.legend-1').first().text());
  const team2 = clean(box.find('.map-stats-infobox-legend.legend-2').first().text());
  const tabs: MapStatsTab[] = [];
  for (const [wire, metric] of [['wins', 'win'], ['picks', 'pick'], ['bans', 'ban']] as const) {
    const panel = box.find(`[map-stats-infobox="${wire}"]`).first();
    if (!panel.length) {
      continue;
    }
    const rows = panel
      .find('.map-stats-infobox-maps')
      .map((_, el) => {
        const $row = $(el);
        const cells = $row.find('.map-stats-infobox-stats');
        const cell = (i: number): MapStatsCell => ({
          pct: percent(cells.eq(i).find('.map-stats-infobox-winpercentage').first().text()),
          sample: leadingCount(cells.eq(i).find('.map-stats-infobox-maps-played').first().text()),
        });
        return { map: clean($row.find('.mapname').first().text()), team1: cell(0), team2: cell(1) };
      })
      .get();
    tabs.push({ team1, team2, metric, rows });
  }
  return tabs.length ? tabs : undefined;
}

/**
 * "Head to head": a wins / overtimes / wins banner and, per map the two teams
 * played against each other before, one row (the `winner` class marks the side
 * that took it). Not the same as pastMatches, which lists each side's recent
 * series against anyone.
 */
function parseHeadToHead($: CheerioAPI): { summary: HeadToHeadSummary; maps: HeadToHeadMap[] } | undefined {
  const section = $('.head-to-head').first();
  if (!section.length) {
    return undefined;
  }
  const banner = section
    .find('.bold')
    .map((_, el) => Number($(el).text()))
    .get();
  const summary: HeadToHeadSummary = {
    wins1: banner[0] ?? 0,
    overtimes: banner[1] ?? 0,
    wins2: banner[2] ?? 0,
  };
  const maps: HeadToHeadMap[] = [];
  for (const tr of $('.head-to-head-listing table tr')) {
    const $tr = $(tr);
    const team1 = $tr.find('td.team1');
    const team2 = $tr.find('td.team2');
    const map = clean($tr.find('td.map .dynamic-map-name-full').first().text());
    const score = clean($tr.find('td.result').text());
    if (!map || !score) {
      continue;
    }
    maps.push({
      date: clean($tr.find('td.date').first().text()),
      event: clean($tr.find('td.event').first().text()),
      mapOrFormat: map,
      score,
      winner: team1.hasClass('winner') ? 1 : team2.hasClass('winner') ? 2 : null,
      url: $tr.find('td.date a').first().attr('href') ?? '',
    });
  }
  return { summary, maps };
}

function parseStats($: CheerioAPI): { statMaps: { id: string; name: string }[]; stats: { [mapId: string]: StatsTable[] } } {
  const statMaps: { id: string; name: string }[] = [];
  for (const el of $('.stats-menu-link')) {
    const $el = $(el);
    const name = $el.find('.dynamic-map-name-full').first().text().trim();
    const id = $el.find('.dynamic-map-name-full').attr('id') ?? $el.find('[id]').first().attr('id');
    if (name && id) {
      statMaps.push({ id: String(id), name });
    }
  }

  const stats: { [mapId: string]: StatsTable[] } = {};
  // The page embeds three table variants per team — totalstats (Both),
  // tstats (T), ctstats (CT) — and toggles them client-side.
  const SIDE_TABLES: [string, 'both' | 't' | 'ct'][] = [
    ['totalstats', 'both'],
    ['tstats', 't'],
    ['ctstats', 'ct'],
  ];
  for (const content of $('.stats-content')) {
    const $content = $(content);
    const contentId = $content.attr('id') ?? 'all';
    const mapId = contentId.replace(/-content$/, '');
    const tables: StatsTable[] = [];
    for (const [tableClass, side] of SIDE_TABLES) {
      for (const table of $content.find(`table.${tableClass}`)) {
        const $table = $(table);
        const team = $table.find('.teamName').first().text().trim();
        const rows: StatRow[] = [];
        for (const tr of $table.find('tr')) {
          const $tr = $(tr);
          const nameCell = $tr.find('.players .statsPlayerName').first();
          if (!nameCell.length) {
            continue;
          }
          const nick = $tr.find('.player-nick').first().text().trim() || nameCell.text().trim();
          const player = nameCell.text().replace(/\s+/g, ' ').trim();
          rows.push({
            player,
            nick,
            kd: cell($tr, 'kd', 'traditional-data'),
            ekd: cell($tr, 'kd', 'eco-adjusted-data'),
            swing: cell($tr, 'roundSwing', ''),
            adr: cell($tr, 'adr', 'traditional-data'),
            eadr: cell($tr, 'adr', 'eco-adjusted-data'),
            kast: cell($tr, 'kast', 'traditional-data'),
            ekast: cell($tr, 'kast', 'eco-adjusted-data'),
            rating: $tr.find('td.rating').first().text().trim(),
            ratingClass: $tr.find('td.rating').first().attr('class') ?? '',
          });
        }
        if (team && rows.length) {
          tables.push({ team, side, rows });
        }
      }
    }
    if (tables.length) {
      stats[mapId] = tables;
    }
  }
  return { statMaps, stats };
}

function cell($tr: Selection, base: string, variant: string): string {
  const sel = variant ? `td.${base}.${variant}` : `td.${base}`;
  return $tr.find(sel).first().text().trim();
}

function parsePastMatches($: CheerioAPI): TeamPastMatches[] {
  const out: TeamPastMatches[] = [];
  // The "Team" view grid holds each side's recent results (won/lost relative
  // to that side); the "Core" grid is a combined variant we skip.
  for (const box of $('.past-matches-grid[data-past-matches-team] .past-matches-box')) {
    const $box = $(box);
    const team = $box.find('.past-matches-headline .past-matches-teamname a').first().text().trim();
    if (!team) {
      continue;
    }
    const matches: TeamPastMatches['matches'] = [];
    for (const tr of $box.find('.past-matches-table tr')) {
      const $tr = $(tr);
      const scoreCell = $tr.find('.past-matches-score a').first();
      const score = scoreCell.text().replace(/\s+/g, ' ').trim();
      if (!score) {
        continue;
      }
      matches.push({
        opponent: $tr.find('.past-matches-teamname a').first().text().trim(),
        // empty on the page itself for matches of the current week (tr.no-week)
        timeAgo: $tr.find('.past-matches-time-ago').first().text().trim(),
        format: $tr.find('.past-matches-map a').first().text().trim(),
        score,
        won: scoreCell.hasClass('won') ? true : scoreCell.hasClass('lost') ? false : null,
        url: scoreCell.attr('href') ?? '',
      });
    }
    if (matches.length) {
      out.push({ team, matches });
    }
  }
  return out;
}

/**
 * Lineups come as two aligned table rows per team: the photo row (td.player-image
 * with img.player-photo titled "First 'nick' Last") and the name row (td.player
 * with div[data-player-id], a country flag and the nick). Both layouts seen on
 * real pages — live/upcoming (.player-compare) and finished (a /player/ link) —
 * share that shape; the rows are joined by player id, else by column.
 */
function parseLineups($: CheerioAPI): { team: string; players: LineupPlayer[] }[] {
  const lineups: { team: string; players: LineupPlayer[] }[] = [];
  for (const box of $('.lineups .lineup')) {
    const $box = $(box);
    const team = $box.find('.box-headline a.text-ellipsis').first().text().trim();
    if (!team) {
      continue;
    }
    const photoCells = $box.find('td.player-image').toArray();
    const photos = new Map<string, string>();
    photoCells.forEach((td, column) => {
      const $td = $(td);
      const photo = $td.find('img.player-photo').first();
      const fullName = clean(photo.attr('title') || photo.attr('alt') || '');
      if (fullName) {
        photos.set(playerKey($td, column), fullName);
      }
    });
    const players: LineupPlayer[] = [];
    $box
      .find('td.player')
      .not('.player-image')
      .each((column, td) => {
        const $td = $(td);
        const holder = $td.find('[data-player-id]').first();
        const nick = clean(holder.find('.text-ellipsis').first().text()) || clean(holder.clone().children('img').remove().end().text());
        if (!nick) {
          return;
        }
        const id = numOrNull(holder.attr('data-player-id'));
        const key = id !== null ? `id:${id}` : `col:${column}`;
        players.push({ nick, fullName: photos.get(key) ?? photos.get(`col:${column}`) ?? nick, id });
      });
    if (players.length) {
      lineups.push({ team, players });
    }
  }
  return lineups;
}

/** Photo cells carry data-player-id only on live pages; finished ones link /player/<id>/. */
function playerKey($td: Selection, column: number): string {
  const id = numOrNull($td.find('[data-player-id]').first().attr('data-player-id')) ?? playerId($td.find('a[href^="/player/"]').first().attr('href') ?? '');
  return id !== null ? `id:${id}` : `col:${column}`;
}

function playerId(href: string): number | null {
  const m = /\/player\/(\d+)\//.exec(href);
  return m ? Number(m[1]) : null;
}
