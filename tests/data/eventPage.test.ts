/**
 * Event overview pages: the stage parser against the REAL captures in
 * tests/fixtures/html — 17 pages covering every format family HLTV renders
 * today: Swiss stages (Majors, ESL Pro League, CCT), single-elimination
 * playoffs, double-elimination groups (BLAST, IEM), the 16-team double
 * elimination of IEM Kraków's Stage 1 and BLAST Bounty's two single
 * elimination stages. The captures are gitignored: every test that reads one
 * SKIPs with a message when the file is absent.
 *
 * The parser never builds its own expectations. Each page is first scanned
 * with plain cheerio — popup attributes, bracket JSON, the rendered rounds,
 * the Detailed view tables, the "Grouped events" carousel — and the numbers
 * asserted per page were recounted from the files. The SYNTHETIC pages at the
 * end cover the paths no capture shows (unparsable JSON, a DOM that
 * contradicts its JSON, the "active" stage event, two Swiss groups under one
 * header…).
 *
 * cheerio's own .map() drops null return values and flattens arrays: every
 * scan that has to keep a "none" reads .toArray().map(…) instead.
 */
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import * as cheerio from 'cheerio';
import { eventCoverage, parseEventPage } from '../../src/hltv/parse/eventPage';
import type { BracketRound, EventDetail, EventStage, StageMatch, SwissColumn, SwissTeamRow } from '../../src/hltv/types';

type Json = Record<string, unknown>;
type DomNode = ReturnType<cheerio.CheerioAPI> extends cheerio.Cheerio<infer T> ? T : never;
type Tier = 'upper' | 'lower' | '';

const HTML_DIR = path.resolve(process.cwd(), 'tests', 'fixtures', 'html');
const capture = (name: string): string => path.join(HTML_DIR, `${name}.html`);
/** node:test skip option: false when the capture is there, the reason when not. */
const skipIfMissing = (name: string): string | false => (existsSync(capture(name)) ? false : `capture absent: ${capture(name)}`);

const TBD = 'TBD';
const clean = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const matchIdIn = (href: string | undefined): number | null => {
  const m = /\/matches\/(\d+)\//.exec(href ?? '');
  return m ? Number(m[1]) : null;
};
/** A team the page does not name: its "?" placeholder, its "TBD", an empty title. */
const shownName = (raw: string | null | undefined): string => {
  const t = clean(raw);
  return !t || t === '?' || t.toLowerCase() === 'tbd' ? TBD : t;
};
const COLUMN_STATES = ['finished', 'active', 'upcoming'] as const;

// ---- independent scan of a page --------------------------------------------

interface ScanLink {
  id: number | null;
  href: string;
  hasScore: boolean;
  live: boolean;
}

interface ScanRow {
  team: string;
  teamId: number | null;
  vrs: string;
  matches: string;
  record: string;
  marker: 'up' | 'below' | '';
  links: ScanLink[];
}

interface ScanStanding {
  kind: 'advanced' | 'eliminated';
  records: { record: string; teams: string[] }[];
}

interface ScanSwiss {
  /** popup match id per visual matchup, document order (null = the page has none) */
  ids: (number | null)[];
  /** team names per visual matchup, one per team container */
  names: string[][];
  /** record box title per visual matchup */
  boxes: string[];
  columnTitles: string[];
  columnStates: (typeof COLUMN_STATES[number] | null)[];
  columnSizes: number[];
  /** advanced / eliminated boxes per column, null where the column has none */
  columnStandings: (ScanStanding[] | null)[];
  /** Detailed view rows of the group, table order */
  rows: ScanRow[];
  /** every id the page hands to THIS Swiss: its visual popups ∪ its Detailed view links */
  ownIds: Set<number>;
}

interface ScanSlot {
  /** matchPageURL of the slot's match, null without a match page */
  url: string | null;
  /** its two teams in JSON order; 'TBD' where the JSON names none ("text" / "oneOf" are the page's own TBDs) */
  teams: string[];
}

interface ScanRound {
  tier: Tier;
  name: string;
  slots: ScanSlot[];
}

interface ScanDomRound {
  header: string;
  tier: Tier;
  /** team names per rendered .match of the round */
  teams: string[][];
}

interface ScanBracket {
  name: string | null;
  /** the visible slots of every JSON round that has any, in JSON order */
  rounds: ScanRound[];
  hidden: number;
  /** hidden slots that still carry a match page — none on any capture */
  hiddenWithPage: number;
  rendered: number;
  /** the rendered rounds in document order (rounds without matches left out) */
  domRounds: ScanDomRound[];
}

interface Scan {
  /** Swiss containers + bracket placeholders outside the page's aside */
  stageRoots: number;
  /** every id a stage source lists: visual popups, bracket JSON, Detailed view links */
  sourceIds: Set<number>;
  /** ids of the right-hand activity list: the day's matches, no source of the event's stages */
  activityIds: Set<number>;
  /** /matches/ links that are neither a stage source nor in the aside — none on any capture */
  strayIds: Set<number>;
  swiss: ScanSwiss[];
  brackets: ScanBracket[];
  title: string;
  stylesheets: string[];
  teamBoxes: number;
  related: string[];
  /** [event id, caption] of the "Grouped events" carousel, page order, an event once */
  stageEvents: [number, string][];
}

const BRACKET_META = ['type', 'bracketId', 'name', 'display', 'tierName', 'upperTierName', 'lowerTierName', 'rounds'];
const tierOfKey = (key: string): Tier => (/^upper/.test(key) ? 'upper' : /^lower/.test(key) ? 'lower' : '');
const tierOfHeader = (text: string): Tier => (/upper/i.test(text) ? 'upper' : /lower/i.test(text) ? 'lower' : '');

function popupId(raw: string | undefined): number | null {
  if (!raw) {
    return null;
  }
  try {
    const id = (JSON.parse(raw) as { ref?: { matchId?: { matchId?: unknown } } }).ref?.matchId?.matchId;
    return typeof id === 'number' ? id : null;
  } catch {
    return null;
  }
}

/** Every JSON round with its key: single elimination ships them as an array; double elimination keys them upperRound1… / lowerRound1… and ends with consolidationFinal / grandFinal. */
function jsonRounds(json: Json): [key: string, round: Json][] {
  if (Array.isArray(json.rounds)) {
    return json.rounds.map((r) => ['', r as Json]);
  }
  return Object.entries(json)
    .filter(([k, v]) => !BRACKET_META.includes(k) && v && typeof v === 'object')
    .map(([k, v]) => [k, (Array.isArray(v) ? v[0] : v) as Json]);
}

/** Every slot of a JSON round in JSON order, hidden ones included. */
const jsonSlots = (round: Json): Json[] =>
  Object.keys(round)
    .filter((k) => /^slot\d+$/.test(k))
    .sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)))
    .map((k) => round[k] as Json)
    .filter((s) => s && typeof s === 'object');
const slotMatchup = (slot: Json): Json | null => (slot.matchup as Json | null | undefined) ?? null;
const slotMatch = (slot: Json): Json | null => (slotMatchup(slot)?.match as Json | null | undefined) ?? null;
const slotId = (slot: Json): number | null => {
  const match = slotMatch(slot);
  return typeof match?.matchId === 'number' ? match.matchId : matchIdIn(str(match?.matchPageURL));
};
const slotUrl = (slot: Json): string | null => str(slotMatch(slot)?.matchPageURL) || null;
const slotTeams = (slot: Json): string[] =>
  [slotMatchup(slot)?.team1, slotMatchup(slot)?.team2].map((t) => {
    const team = t as Json | null | undefined;
    return team?.type === 'known' || (!team?.type && team?.name) ? shownName(str(team?.name)) : TBD;
  });

function scanSwiss($: cheerio.CheerioAPI, c: DomNode): ScanSwiss {
  const $c = $(c);
  const ownIds = new Set<number>();
  const matchups = $c.find('.swiss-visual-matchup').toArray();
  const ids = matchups.map((mu) => popupId($(mu).attr('data-match-details-popup-json')));
  for (const id of ids) {
    if (id !== null) {
      ownIds.add(id);
    }
  }
  // team names live on the logo img's title, and the logos come in day/night
  // PAIRS sharing one title: one name per .swiss-visual-team container
  const names = matchups.map((mu) =>
    $(mu)
      .children('.swiss-visual-team')
      .toArray()
      .map((team) => shownName($(team).find('img[title]').first().attr('title'))),
  );
  const boxes = matchups.map((mu) => clean($(mu).closest('.swiss-visual-matchups-wrapper').find('.swiss-visual-matchups-title').first().text()));
  const columns = $c.find('.swiss-visual-column').toArray();
  // the Detailed view table of the same group; a lone table next to a lone container otherwise
  const group = $c.closest('.group');
  const rows = (group.length ? group.find('.group-details-class-id') : $('.group-details-class-id'))
    .find('tbody > tr')
    .toArray()
    .map((tr) => {
      const $tr = $(tr);
      const $top = $tr.find('.top-row').first();
      if (!$top.length) {
        return null;
      }
      const link = $top.find('.team a[href^="/team/"]').first();
      const teamId = /\/team\/(\d+)\//.exec(link.attr('href') ?? '');
      const links = $tr
        .find('.bottom-row-container')
        .first()
        .find('a.bottom-row[href*="/matches/"]')
        .toArray()
        .map((a) => {
          const id = matchIdIn($(a).attr('href'));
          if (id !== null) {
            ownIds.add(id);
          }
          return { id, href: $(a).attr('href') ?? '', hasScore: $(a).find('.score-left').length > 0, live: $(a).is('[data-livescore-match]') };
        });
      return {
        team: clean(link.text()),
        teamId: teamId ? Number(teamId[1]) : null,
        vrs: clean($top.find('.vrs-rank').first().text()),
        matches: clean($top.find('.cell-width-m').first().text()),
        record: clean($top.find('.cell-width-record').first().text()),
        marker: $tr.hasClass('up-marker') ? ('up' as const) : $tr.hasClass('below-marker') ? ('below' as const) : ('' as const),
        links,
      };
    })
    .filter((r): r is ScanRow => r !== null);
  return {
    ids,
    names,
    boxes,
    rows,
    ownIds,
    columnTitles: columns.map((col) => clean($(col).find('.swiss-visual-matchups-title').first().text())),
    columnStates: columns.map((col) => COLUMN_STATES.find((s) => $(col).hasClass(s)) ?? null),
    columnSizes: columns.map((col) => $(col).find('.swiss-visual-matchup').length),
    columnStandings: columns.map((col) => {
      const standing = $(col)
        .children('.swiss-visual-matchups-wrapper')
        .toArray()
        .filter((box) => $(box).hasClass('swiss-visual-matchups-advanced') || $(box).hasClass('swiss-visual-matchups-eliminated'))
        .map((box) => ({
          kind: $(box).hasClass('swiss-visual-matchups-advanced') ? ('advanced' as const) : ('eliminated' as const),
          // one team row per record title: the i-th title over the i-th row
          records: $(box)
            .children('.swiss-visual-matchups-title')
            .toArray()
            .map((t, i) => ({
              record: clean($(t).text()),
              teams: $(box)
                .children('.swiss-matchups-team-wrapper')
                .eq(i)
                .children('.swiss-visual-team')
                .toArray()
                .map((team) => shownName($(team).find('img[title]').first().attr('title'))),
            })),
        }));
      return standing.length ? standing : null;
    }),
  };
}

function scanPage(html: string): Scan {
  const $ = cheerio.load(html);
  const sourceIds = new Set<number>();
  // the event content only: the right-hand aside lists the day's matches
  const inContent = (_: number, el: DomNode): boolean => $(el).closest('aside').length === 0;

  const swiss = $('.swiss-visual-container')
    .filter(inContent)
    .toArray()
    .map((c) => scanSwiss($, c));
  for (const s of swiss) {
    for (const id of s.ownIds) {
      sourceIds.add(id);
    }
  }

  const brackets: ScanBracket[] = $('[data-slotted-bracket-json]')
    .filter(inContent)
    .toArray()
    .map((ph) => {
      const $ph = $(ph);
      const out: ScanBracket = { name: null, rounds: [], hidden: 0, hiddenWithPage: 0, rendered: $ph.find('.match').length, domRounds: [] };
      let json: Json | null = null;
      try {
        json = JSON.parse($ph.attr('data-slotted-bracket-json') ?? '') as Json;
      } catch {
        json = null;
      }
      if (json) {
        out.name = str(json.name) || null;
        for (const [key, round] of jsonRounds(json)) {
          const slots: ScanSlot[] = [];
          for (const slot of jsonSlots(round)) {
            const url = slotUrl(slot);
            if (slot.hidden === true) {
              out.hidden++;
              if (url) {
                out.hiddenWithPage++;
              }
              continue;
            }
            const id = slotId(slot);
            if (id !== null) {
              sourceIds.add(id);
            }
            slots.push({ url, teams: slotTeams(slot) });
          }
          if (slots.length) {
            out.rounds.push({ tier: tierOfKey(key), name: str((round.roundName as Json | undefined)?.name), slots });
          }
        }
      }
      out.domRounds = $ph
        .find('.round')
        .toArray()
        .map((r) => ({
          header: clean($(r).find('.round-header').first().text()),
          tier: tierOfHeader(clean($(r).closest('.slotted-bracket-tier').children('.bracket-tier-header').first().text())),
          teams: $(r)
            .find('.match')
            .toArray()
            .map((m) =>
              $(m)
                .children('.team')
                .toArray()
                .map((t) => shownName($(t).find('.team-name').first().text())),
            ),
        }))
        .filter((r) => r.teams.length > 0);
      return out;
    });

  // where every /matches/ link of the page lives
  const activityIds = new Set<number>();
  const strayIds = new Set<number>();
  const inStageSource = (_: number, a: DomNode): boolean => $(a).closest('.swiss-visual-container, [data-slotted-bracket-json], .group-details-class-id').length > 0;
  $('a[href*="/matches/"]')
    .filter((i, a) => !inStageSource(i, a))
    .each((_, a) => {
      const id = matchIdIn($(a).attr('href'));
      if (id === null) {
        return;
      }
      ($(a).closest('aside').length ? activityIds : strayIds).add(id);
    });

  const stageEvents: [number, string][] = [];
  const seenEvents = new Set<number>();
  $('.linked-events-container-slider a.linked-event[href*="/events/"]').each((_, a) => {
    const eventId = Number(/\/events\/(\d+)/.exec($(a).attr('href') ?? '')?.[1]);
    if (seenEvents.has(eventId)) {
      return;
    }
    seenEvents.add(eventId);
    stageEvents.push([eventId, clean($(a).find('.linked-event-title').first().text())]);
  });

  return {
    stageRoots: swiss.length + brackets.length,
    sourceIds,
    activityIds,
    strayIds,
    swiss,
    brackets,
    title: clean($('h1').first().text()),
    stylesheets: $('link[rel="stylesheet"]')
      .map((_, l) => clean($(l).attr('href')))
      .get(),
    teamBoxes: $('.teams-attending .team-box').length,
    related: $('.related-event a[href*="/events/"]')
      .map((_, a) => clean($(a).text()))
      .get(),
    stageEvents,
  };
}

/**
 * The site's rendering rule restated from the DOM and the JSON alone: a
 * rendered round is the JSON round of its header text and tier, and its n-th
 * match is that round's n-th visible slot. Returns, per rendered match in
 * document order, the match page its slot links to (null: none).
 */
function renderedSlotUrls(seen: ScanBracket): (string | null)[] {
  const taken = new Set<ScanRound>();
  const out: (string | null)[] = [];
  for (const dom of seen.domRounds) {
    const round = seen.rounds.find((r) => !taken.has(r) && r.name === dom.header && r.tier === dom.tier);
    assert.ok(round, `rendered round "${dom.header}" (${dom.tier || 'no tier'}) is a JSON round of the same name`);
    taken.add(round);
    assert.equal(round.slots.length, dom.teams.length, `rendered round "${dom.header}": every visible slot of its JSON round is rendered`);
    out.push(...round.slots.map((s) => s.url));
  }
  return out;
}

// ---- model accessors --------------------------------------------------------

const roundsOf = (s: EventStage): BracketRound[] => {
  assert.equal(s.kind, 'bracket', `"${s.title}" is a bracket stage`);
  assert.ok(s.rounds, `"${s.title}" carries rounds`);
  assert.equal(s.columns, undefined, 'a bracket stage carries no columns');
  assert.equal(s.teams, undefined, 'a bracket stage carries no team rows');
  return s.rounds as BracketRound[];
};
const columnsOf = (s: EventStage): SwissColumn[] => {
  assert.equal(s.kind, 'swiss', `"${s.title}" is a swiss stage`);
  assert.ok(s.columns, `"${s.title}" carries columns`);
  assert.equal(s.rounds, undefined, 'a Swiss stage carries no rounds');
  return s.columns as SwissColumn[];
};
const teamsOf = (s: EventStage): SwissTeamRow[] => s.teams ?? [];
const byId = (s: EventStage, id: number): StageMatch => {
  const m = s.matches.find((x) => x.id === id);
  assert.ok(m, `match ${id} is part of "${s.title}"`);
  return m;
};
const stageIds = (s: EventStage): number[] => s.matches.filter((m) => m.id !== null).map((m) => m.id as number);
/** attribute per element of a selector, in document order, null where an element has none */
const attrs = (html: string, sel: string, attr: string): (string | null)[] => {
  const $n = cheerio.load(html);
  return $n(sel)
    .toArray()
    .map((el) => $n(el).attr(attr) ?? null);
};
/** Legacy text lines of a list of stage matches: the decided pairings, with their series score. */
const decidedLines = (list: StageMatch[]): string[] =>
  list
    .filter((m) => m.status === 'decided')
    .map((m) => `${m.team1} vs ${m.team2}${m.score1 !== null && m.score2 !== null ? ` ${m.score1} - ${m.score2}` : ''}`);

function load(name: string): { d: EventDetail; scan: Scan } {
  const html = readFileSync(capture(name), 'utf8');
  // the url the extension hands over in production: /events/<id>/<slug>
  const eventId = Number(/event-(\d+)/.exec(name)?.[1]);
  return { d: parseEventPage(html, `/events/${eventId}/event`), scan: scanPage(html) };
}

// ---- what the captures hold (recounted from the files) ----------------------

type RoundSpec = [tier: string, name: string, slots: number];
const SE_FULL: RoundSpec[] = [
  ['', 'Quarter-finals', 4],
  ['', 'Semi-finals', 2],
  ['', 'Grand final', 1],
];
/** BLAST / IEM playoffs: the two quarter-finals the group winners skip are hidden */
const SE_WITH_BYES: RoundSpec[] = [
  ['', 'Quarter-finals', 2],
  ['', 'Semi-finals', 2],
  ['', 'Grand final', 1],
];
/** CCT: a playoff whose round of 16 is drawn only once the Swiss is over */
const SE_FROM_16: RoundSpec[] = [
  ['', 'Round of 16', 8],
  ['', 'Quarter-finals', 4],
  ['', 'Semi-finals', 2],
  ['', 'Grand final', 1],
];
const TIEBREAKER: RoundSpec[] = [['', 'Tiebreaker', 1]];
const GSL8: RoundSpec[] = [
  ['upper', 'Opening round', 4],
  ['upper', 'Upper semi-finals', 2],
  ['upper', 'Upper final', 1],
  ['lower', 'Lower round 1', 2],
  ['lower', 'Lower semi-finals', 2],
  ['lower', 'Lower final', 1],
];
const GSL4: RoundSpec[] = [
  ['upper', 'Opening round', 2],
  ['upper', 'Upper final', 1],
  ['lower', 'Lower final', 1],
];

interface StageSpec {
  kind: 'swiss' | 'bracket';
  title: string;
  section: string;
  /** distinct match ids inside the stage */
  ids: number;
  bracketType?: string;
  rounds?: RoundSpec[];
  hidden?: number;
  simulated?: boolean;
}
interface PageSpec {
  file: string;
  title: string;
  /** distinct match ids on the whole page */
  withId: number;
  stages: StageSpec[];
  /** [eventId, carousel caption] of the "Grouped events" section, page order */
  stageEvents?: [number, string][];
}

const SWISS_GROUP_PLAY: StageSpec = { kind: 'swiss', title: 'Group play', section: 'Group play', ids: 33 };
/** A single-elimination bracket. Every visible slot carries its match page unless `ids` says otherwise. */
const SE = (title: string, section: string, rounds: RoundSpec[] = SE_FULL, hidden = 0, ids = rounds.reduce((n, r) => n + r[2], 0)): StageSpec => ({
  kind: 'bracket',
  title,
  section,
  ids,
  bracketType: 'singleElimination',
  rounds,
  hidden,
});
const gslGroups = (type: string, ids: number, rounds: RoundSpec[]): StageSpec[] =>
  ['Group A', 'Group B'].map((g) => ({ kind: 'bracket' as const, title: g, section: 'Group Stage', ids, bracketType: type, rounds, hidden: 2 }));
const PORTO_GROUPS = gslGroups('doubleElimination8', 12, GSL8);
const RIVALS_GROUPS = gslGroups('doubleElimination4', 4, GSL4);
const PORTO_PLAYOFFS = SE('Single Elimination Bracket', 'Playoffs', SE_WITH_BYES, 2);
const BOUNTY_MAIN: StageSpec[] = [
  SE('Stage 2', 'Brackets', [['', 'Round of 16', 8]], 7),
  SE('Stage 1', 'Brackets', [['', 'Round of 32', 16]], 15),
];

const PAGES: PageSpec[] = [
  { file: 'event-9303-stage1', title: 'PGL Major Singapore 2026 Stage 1', withId: 33, stages: [SWISS_GROUP_PLAY], stageEvents: [[9304, 'Stage 2'], [8302, 'Stage 3 & Playoffs']] },
  {
    file: 'event-9304-stage2',
    title: 'PGL Major Singapore 2026 Stage 2',
    withId: 30,
    // the stage is running: round 5 (three 2:2 pairings) is not drawn — no
    // match page in the visual, none in the Detailed view either
    stages: [{ ...SWISS_GROUP_PLAY, ids: 30 }],
    stageEvents: [[9303, 'Stage 1'], [8302, 'Stage 3 & Playoffs']],
  },
  { file: 'event-8504-budapest-stage1', title: 'StarLadder Budapest Major 2025 Stage 1', withId: 33, stages: [SWISS_GROUP_PLAY], stageEvents: [[8505, 'Stage 2'], [8042, 'Stage 3 & Playoffs']] },
  {
    file: 'event-8042-budapest-major',
    title: 'StarLadder Budapest Major 2025',
    withId: 40,
    stages: [SE('Playoffs', 'Brackets'), SWISS_GROUP_PLAY],
    stageEvents: [[8504, 'Stage 1'], [8505, 'Stage 2']],
  },
  {
    file: 'event-7902-austin-major',
    title: 'BLAST.tv Austin Major 2025',
    withId: 40,
    stages: [SE('Playoffs', 'Brackets'), SWISS_GROUP_PLAY],
    stageEvents: [[8436, 'Austin Major St. 1'], [8437, 'Austin Major St. 2']],
  },
  {
    file: 'event-8244-epl24',
    title: 'ESL Pro League Season 24',
    withId: 41,
    stages: [SE('Playoffs', 'Brackets'), SE('3rd Place Decider Match', 'Brackets', TIEBREAKER), SWISS_GROUP_PLAY],
  },
  {
    file: 'event-8302-major',
    title: 'PGL Major Singapore 2026',
    withId: 8,
    stages: [{ ...SWISS_GROUP_PLAY, ids: 0, simulated: true }, SE('Playoffs', 'Brackets'), SE('3rd Place Decider Match', 'Brackets', TIEBREAKER)],
    stageEvents: [[9303, 'Stage 1'], [9304, 'Stage 2']],
  },
  {
    file: 'event-9495-cct',
    title: 'CCT 2026 Europe Series 15',
    withId: 24,
    // the Brackets section precedes Group play on this page. The playoffs
    // are not drawn: 15 "TBD vs TBD" slots, one match page (the grand final's,
    // created ahead). 20 Swiss ids in the visual, 3 more only in the Detailed view
    stages: [SE('Playoffs', 'Brackets', SE_FROM_16, 0, 1), { ...SWISS_GROUP_PLAY, ids: 23 }],
  },
  { file: 'event-8249-blast-open-porto', title: 'BLAST Open Porto 2026', withId: 29, stages: [PORTO_PLAYOFFS, ...PORTO_GROUPS] },
  { file: 'event-8242-iem-rio', title: 'IEM Rio 2026', withId: 30, stages: [PORTO_PLAYOFFS, SE('3rd Place Decider Match', 'Playoffs', TIEBREAKER), ...PORTO_GROUPS] },
  { file: 'event-8240-iem-krakow', title: 'IEM Kraków 2026', withId: 30, stages: [PORTO_PLAYOFFS, SE('3rd Place Decider Match', 'Playoffs', TIEBREAKER), ...PORTO_GROUPS], stageEvents: [[8575, 'Stage 1']] },
  { file: 'event-8251-blast-rivals-s2', title: 'BLAST Rivals 2026 Season 2', withId: 13, stages: [PORTO_PLAYOFFS, ...RIVALS_GROUPS] },
  { file: 'event-7557-blast-world-final', title: 'BLAST Premier World Final 2024', withId: 13, stages: [PORTO_PLAYOFFS, ...RIVALS_GROUPS] },
  {
    file: 'event-8247-blast-bounty-s2',
    title: 'BLAST Bounty 2026 Season 2 Finals',
    withId: 7,
    stages: [SE('Stage 2', 'Brackets', [['', 'Semi-finals', 2], ['', 'Grand final', 1]]), SE('Stage 1', 'Brackets', [['', 'Quarter-finals', 4]], 3)],
    stageEvents: [[9154, 'Online Stage']],
  },
  {
    file: 'event-8575-krakow-stage1',
    title: 'IEM Kraków 2026 Stage 1',
    withId: 20,
    stages: [
      {
        kind: 'bracket',
        title: 'Double Elimination Bracket',
        section: 'Brackets',
        ids: 20,
        bracketType: 'doubleElimination16',
        rounds: [
          ['upper', 'Opening round', 8],
          ['upper', 'Upper quarter-finals', 4],
          ['lower', 'Lower round 1', 4],
          ['lower', 'Lower round 2', 4],
        ],
        hidden: 10,
      },
    ],
    stageEvents: [[8240, 'Stage 2 & Playoffs']],
  },
  { file: 'event-8876-blast-bounty-s1-main', title: 'BLAST Bounty 2026 Season 1', withId: 24, stages: BOUNTY_MAIN, stageEvents: [[8246, 'LAN Finals']] },
  { file: 'event-9154-blast-bounty-s2-main', title: 'BLAST Bounty 2026 Season 2', withId: 24, stages: BOUNTY_MAIN, stageEvents: [[8247, 'LAN Finals']] },
];

// ---- every capture, against the scan ---------------------------------------

for (const page of PAGES) {
  test(`capture ${page.file}: every stage modelled, checked against an independent scan`, { skip: skipIfMissing(page.file) }, () => {
    const { d, scan } = load(page.file);

    // (a) one stage per Swiss container and per bracket placeholder of the event content, in page order
    assert.equal(scan.stageRoots, page.stages.length, 'the page has as many stage roots as expected');
    assert.equal(d.stages.length, scan.stageRoots, 'one stage per Swiss container + bracket placeholder');
    assert.deepEqual(
      d.stages.map((s) => [s.kind, s.title, s.section]),
      page.stages.map((s) => [s.kind, s.title, s.section]),
      'kinds, titles and sections in page order',
    );
    assert.equal(d.name, page.title);
    // (c) stage titles are distinct
    assert.equal(new Set(d.stages.map((s) => s.title)).size, d.stages.length, 'stage titles are distinct');

    // (b) + (e): the ids modelled are exactly the ids the page hands to its stages
    const ids = new Set<number>();
    for (const s of d.stages) {
      for (const m of s.matches) {
        if (m.id !== null) {
          ids.add(m.id);
        }
      }
    }
    for (const id of scan.sourceIds) {
      assert.ok(ids.has(id), `match ${id} of the page is missing from the stages`);
    }
    for (const id of ids) {
      assert.ok(scan.sourceIds.has(id), `match ${id} is modelled although no stage source lists it`);
    }
    assert.equal(ids.size, page.withId, 'distinct match ids on the page');
    // the right-hand activity list shows the day's matches, among them — on a
    // running stage — this event's own (PGL Stage 2 lists six of its thirty,
    // CCT its live 2400670): so it is not disjoint from the stage ids, but it
    // is never a source of its own
    for (const id of scan.activityIds) {
      assert.ok(scan.sourceIds.has(id) || !ids.has(id), `match ${id} is modelled from the activity list alone`);
    }
    assert.equal(scan.strayIds.size, 0, 'every /matches/ link of the page is a stage source or sits in the aside');
    for (const b of scan.brackets) {
      assert.equal(b.hiddenWithPage, 0, `"${b.name}": a hidden slot carries no match page`);
    }
    // the coverage helper and the stored coverage agree with a recount
    const coverage = eventCoverage(d);
    assert.equal(coverage.withId, ids.size);
    const idless = d.stages.reduce((n, s) => n + s.matches.filter((m) => m.id === null).length, 0);
    assert.equal(coverage.distinctMatches, ids.size + idless, 'distinctMatches = ids + id-less pairings');
    assert.deepEqual(d.coverage, { distinctMatches: coverage.distinctMatches, withId: coverage.withId });
    assert.deepEqual(coverage.unlinkedStages, [], 'every rendered bracket match was claimed by its JSON slot');

    let swissIndex = 0;
    let bracketIndex = 0;
    for (const [i, s] of d.stages.entries()) {
      const spec = page.stages[i];
      // (e) per match: identity, url shape, status from the names
      for (const m of s.matches) {
        assert.ok(m.source.length > 0, 'a match records where it was seen');
        // (d) an id always comes with the page of that match
        if (m.id === null) {
          assert.equal(m.url, null, 'no id, no url');
        } else {
          assert.ok(m.url?.startsWith(`/matches/${m.id}/`), `url of match ${m.id} starts with /matches/${m.id}/`);
        }
        const known = [m.team1, m.team2].filter((t) => t !== TBD).length;
        assert.equal(m.status, known === 2 ? 'decided' : known === 1 ? 'partial' : 'tbd', 'status follows the team names');
        for (const t of [m.team1, m.team2]) {
          assert.ok(t === TBD || (t !== '' && t !== '?' && t.toLowerCase() !== 'tbd'), 'unknown teams read as TBD');
        }
        const allowed = s.kind === 'bracket' ? ['json', 'rendered'] : ['visual', 'detailed'];
        assert.ok(m.source.every((x) => allowed.includes(x)), 'sources match the stage kind');
      }
      assert.deepEqual([...new Set(stageIds(s))], stageIds(s), `${s.title}: each id once`);
      assert.equal(new Set(stageIds(s)).size, spec.ids, `${s.title}: distinct ids`);
      assert.deepEqual(
        s.totals,
        {
          matches: s.matches.length,
          withId: s.matches.filter((m) => m.id !== null).length,
          decided: s.matches.filter((m) => m.status === 'decided').length,
          partial: s.matches.filter((m) => m.status === 'partial').length,
          tbd: s.matches.filter((m) => m.status === 'tbd').length,
          unresolved: 0,
          hidden: spec.hidden ?? 0,
        },
        `${s.title}: totals are a count of the stage's matches`,
      );
      assert.equal(s.simulated === true, spec.simulated === true, `${s.title}: simulated flag`);
      assert.doesNotMatch(s.section, /Pick'Em|Detailed view|Simulator/, 'the section is the header label, not its toggles');

      // native DOM hygiene
      assert.doesNotMatch(s.html, /<(script|style|ins|iframe|img)\b/i, `${s.title}: no script/style/ins/iframe/img left`);
      assert.doesNotMatch(s.html, /tooltip-con|slotted-bracket-partner|data-slotted-bracket-json=/, `${s.title}: page machinery removed`);
      const $n = cheerio.load(s.html);
      $n('span.media-slot').each((_, slot) => {
        assert.equal(slot.attribs['data-kind'], 'image');
        assert.ok(/^https?:\/\/[^/]+\//.test(slot.attribs['data-src'] ?? ''), 'media slots point at absolute urls');
      });

      if (s.kind === 'bracket') {
        const seen = scan.brackets[bracketIndex++];
        const rounds = roundsOf(s);
        assert.equal(s.bracketType, spec.bracketType, `${s.title}: bracketType`);
        assert.deepEqual(rounds.map((r) => [r.tier, r.name, r.slots.length]), spec.rounds, `${s.title}: rounds, tiers and slot counts`);
        assert.deepEqual(rounds.map((r) => [r.tier, r.name, r.slots.length]), seen.rounds.map((r) => [r.tier, r.name, r.slots.length]), `${s.title}: rounds, tiers and slot counts as the JSON has them`);
        assert.deepEqual(s.matches, rounds.flatMap((r) => r.slots), `${s.title}: matches = the rounds' slots, in order`);
        // (e) every slot: the page's own link, teams, score and id, in JSON order
        const pageSlots = seen.rounds.flatMap((r) => r.slots);
        s.matches.forEach((m, j) => {
          const slot = pageSlots[j];
          assert.deepEqual([m.team1, m.team2], slot.teams, `${s.title}: slot ${j} shows the teams the JSON names, in its order`);
          if (slot.url !== null) {
            assert.equal(m.url, slot.url, `${s.title}: slot ${j} keeps the page's own link`);
            assert.notEqual(m.id, null, `${s.title}: slot ${j} with a match page has an id`);
          }
        });
        assert.equal(s.totals.hidden, seen.hidden, `${s.title}: hidden slots`);
        // the native DOM: every rendered match links exactly like the JSON slot it was drawn from
        assert.equal(seen.rendered, s.matches.filter((m) => m.source.includes('rendered')).length, `${s.title}: every rendered match is paired with a slot`);
        const urls = renderedSlotUrls(seen);
        assert.deepEqual(attrs(s.html, '.match', 'data-url'), urls, `${s.title}: rendered matches ↔ JSON slots (round header, tier, position)`);
        seen.domRounds.flatMap((r) => r.teams).forEach((names, j) => {
          if (urls[j] === null) {
            return;
          }
          const slot = pageSlots.filter((sl) => sl.url === urls[j]);
          assert.equal(slot.length, 1, `${s.title}: one JSON slot links to ${urls[j]}`);
          const known = (list: string[]): string[] => list.filter((n) => n !== TBD);
          assert.deepEqual(known(names), known(slot[0].teams), `${s.title}: rendered match ${j} shows the teams of the slot it links to`);
        });
        assert.equal(attrs(s.html, '.match[data-url]', 'data-url').length, s.matches.filter((m) => m.source.includes('rendered') && m.url !== null).length, `${s.title}: one link per paired slot with a match page`);
        continue;
      }

      const seen = scan.swiss[swissIndex++];
      const columns = columnsOf(s);
      assert.deepEqual(columns.map((c) => [c.title, c.state ?? null]), seen.columnTitles.map((t, j) => [t, seen.columnStates[j]]), `${s.title}: column titles and states`);
      assert.deepEqual(columns.map((c) => c.matches.length), seen.columnSizes, `${s.title}: one column per visual column`);
      assert.deepEqual(columns.flatMap((c) => c.matches.map((m) => m.id)), seen.ids, `${s.title}: the columns follow the visual, matchup for matchup`);
      assert.deepEqual(columns.flatMap((c) => c.matches.map((m) => [m.team1, m.team2])), seen.names, `${s.title}: one team name per team container, "?" included`);
      assert.deepEqual(columns.flatMap((c) => c.matches.map((m) => m.record ?? null)), seen.boxes, `${s.title}: each matchup knows its record box`);
      assert.deepEqual([...new Set(stageIds(s))].sort(), [...seen.ownIds].sort(), `${s.title}: every id the page gives this Swiss is in the stage, and no other`);
      // the native DOM: the n-th matchup links exactly when the scan found an id for it, to that match's url
      assert.deepEqual(attrs(s.html, '.swiss-visual-matchup', 'data-url'), seen.ids.map((id) => (id === null ? null : byId(s, id).url)), `${s.title}: native matchups link by id`);
      assertStandings(s, seen);
      assertDetailedView(s, seen);
    }

    // the legacy fields are views of the stages
    const bracketStages = d.stages.filter((s) => s.kind === 'bracket');
    const swissStages = d.stages.filter((s) => s.kind === 'swiss');
    assert.equal(d.bracketHtml, bracketStages.map((s) => s.html).join('\n'), "bracketHtml = the bracket stages' html");
    assert.equal(d.swissHtml, swissStages.map((s) => s.html).join('\n'), "swissHtml = every Swiss stage's html, the simulator view included");
    assert.deepEqual(
      d.brackets.map((b) => ({ title: b.title, rounds: b.rounds.map((r) => [r.name, r.matchups.length]) })),
      bracketStages.map((s) => ({ title: s.title, rounds: roundsOf(s).map((r) => [r.name, r.slots.length]) })),
      'legacy brackets = the bracket stages',
    );
    for (const [i, b] of d.brackets.entries()) {
      assert.deepEqual(
        b.rounds.flatMap((r) => r.matchups).map((m) => [m.matchUrl, m.team1, m.team2, m.score1, m.score2, m.startTime]),
        bracketStages[i].matches.map((m) => [m.url, m.team1, m.team2, m.score1, m.score2, m.startTime]),
        'legacy bracket matchups carry the stage matches',
      );
    }
    // a simulator draw is no match: its stage lists no text lines
    const listed = swissStages.filter((s) => !s.simulated);
    assert.deepEqual(
      d.swiss,
      listed.flatMap((s) => (s.columns ?? []).map((c) => ({ title: c.title, matchups: decidedLines(c.matches) }))),
      'legacy swiss = the decided pairings of the non-simulated Swiss stages',
    );

    // header data still read from the real DOM
    assert.equal(d.teams.length, scan.teamBoxes, 'one EventTeam per team box');
    assert.deepEqual(d.relatedEvents.map((r) => r.name), scan.related.filter((n) => n.length > 0), 'related events');
    assert.deepEqual(
      d.cssUrls,
      scan.stylesheets.filter((h) => /\.css(\?|$)/.test(h)).map((h) => (/^[a-z]+:\/\//i.test(h) ? h : `https://www.hltv.org${h.startsWith('/') ? '' : '/'}${h}`)),
      'stylesheets, absolute',
    );
    // "Grouped events": the carousel as the page has it, and as recounted
    assert.deepEqual(d.stageEvents.map((e) => [e.eventId, e.label]), scan.stageEvents, 'Grouped events = the carousel, an event once');
    if (page.stageEvents) {
      assert.deepEqual(
        d.stageEvents.map((e) => [e.eventId, e.label, e.active]),
        page.stageEvents.map(([id, label]) => [id, label, undefined]),
        'Grouped events in page order; the carousel never lists the event itself',
      );
      for (const e of d.stageEvents) {
        assert.ok(e.name.length > 0 && e.url.startsWith(`/events/${e.eventId}/`), 'a stage event has a name and an event url');
      }
    } else {
      assert.deepEqual(d.stageEvents, [], 'no "Grouped events" section on this page');
    }
  });
}

/** Detailed view rows against an independent read of the table. */
function assertDetailedView(s: EventStage, seen: ScanSwiss): void {
  const teams = teamsOf(s);
  assert.equal(teams.length, seen.rows.length, `${s.title}: one team row per table row`);
  const upAt = seen.rows.findIndex((r) => r.marker === 'up');
  seen.rows.forEach((row, i) => {
    const t = teams[i];
    assert.equal(t.team, row.team);
    assert.equal(t.teamId, row.teamId);
    assert.equal(t.vrsRank, row.vrs || null);
    assert.equal(t.record, row.record);
    assert.deepEqual(
      t.matchesList.map((m) => m.id),
      row.links.map((l) => l.id),
      `${row.team}: the match list follows the team's expandable rows`,
    );
    for (const [j, m] of t.matchesList.entries()) {
      assert.equal(m.url, row.links[j].href, `${row.team}: the table link is the match url`);
      assert.ok(m.source.includes('detailed'), `${row.team}: the match was seen in the table`);
    }
    // M counts the finished series (a live one is not part of the record yet);
    // the record is wins - losses read off the merged series scores, which
    // checks the orientation of every score and the Bo1 → 1 - 0 folding
    const finished = row.links.map((l, j) => (l.hasScore && !l.live ? j : -1)).filter((j) => j >= 0);
    assert.equal(t.matches, finished.length, `${row.team}: M = finished series`);
    let wins = 0;
    let losses = 0;
    for (const j of finished) {
      const m = t.matchesList[j];
      assert.ok(m.score1 !== null && m.score2 !== null, `${row.team}: a finished series has a score`);
      const mine = m.team1 === row.team ? m.score1 : m.score2;
      const theirs = m.team1 === row.team ? m.score2 : m.score1;
      if ((mine ?? 0) > (theirs ?? 0)) {
        wins++;
      } else {
        losses++;
      }
    }
    assert.deepEqual([wins, losses], row.record.split('-').map((x) => Number(x)), `${row.team}: record = wins - losses over the merged scores`);
    // qualification line: up to the "up-marker" row teams advance, from the first "below-marker" row they do not
    const expected = upAt >= 0 && i <= upAt ? true : row.marker === 'below' ? false : undefined;
    assert.equal(t.advances, expected, `${row.team}: qualification line`);
  });
}

/** The advanced / eliminated boxes of the columns against an independent read of the page — and, for every team the table knows, against the table. */
function assertStandings(s: EventStage, seen: ScanSwiss): void {
  const columns = columnsOf(s);
  assert.deepEqual(columns.map((c) => c.standings ?? null), seen.columnStandings, `${s.title}: standing boxes per column`);
  const table = new Map(teamsOf(s).map((t) => [t.team, t]));
  for (const c of columns) {
    for (const box of c.standings ?? []) {
      for (const { record, teams } of box.records) {
        for (const team of teams) {
          const row = team === TBD ? undefined : table.get(team);
          if (!row) {
            continue;
          }
          assert.equal(row.record.replace(/\s/g, ''), record.replace(':', '-'), `${s.title}: "${c.title}" lists ${team} with ${record} — so does its table row`);
          assert.equal(row.advances, box.kind === 'advanced', `${s.title}: "${c.title}" lists ${team} as ${box.kind}`);
        }
      }
    }
  }
}

// ---- what single captures show ---------------------------------------------

test('capture PGL Major Stage 1: one finished Swiss, Bo1 rows folded to series scores', { skip: skipIfMissing('event-9303-stage1') }, () => {
  const { d } = load('event-9303-stage1');
  const s = d.stages[0];
  assert.equal(s.simulated, undefined, 'real matches: no simulator view');
  assert.equal(s.groupName, 'Group Swiss');
  assert.deepEqual(
    columnsOf(s).map((c) => [c.title, c.matches.length, c.state]),
    [
      ['0:0', 8, 'finished'],
      ['1:0', 8, 'finished'],
      ['2:0', 8, 'finished'],
      ['3:0', 6, 'finished'],
      ['3:1', 3, 'finished'],
    ],
  );
  // round 2 is played as a 1:0 box (winners) and a 0:1 box (losers)
  assert.deepEqual(columnsOf(s)[1].matches.map((m) => m.record), ['1:0', '1:0', '1:0', '1:0', '0:1', '0:1', '0:1', '0:1']);
  assert.deepEqual(teamsOf(s).map((t) => t.advances), [...Array(8).fill(true), ...Array(8).fill(false)], 'eight teams advance');
  const nip = teamsOf(s).find((t) => t.team === 'Ninjas in Pyjamas') as SwissTeamRow;
  assert.equal(nip.record, '3 - 0');
  assert.deepEqual(
    nip.matchesList.map((m) => [m.id, m.format, m.score1, m.score2, m.startTime]),
    [
      [2400496, 'mrg', 1, 0, 1795496700000],
      [2400557, 'anc', 1, 0, 1795509900000],
      [2400571, 'bo3', 2, 0, 1795604400000],
    ],
  );
  for (const m of s.matches) {
    assert.equal(m.source.join('+'), 'visual+detailed', 'every pairing is also a table row');
    assert.ok(m.url && !m.url.endsWith('/matchup'), 'the table link replaced the placeholder url');
    assert.notEqual(m.startTime, null);
    assert.ok(m.format !== undefined && m.format !== 'def');
  }
});

test('capture PGL Major Stage 2: the running round is active, three pairings are still TBD', { skip: skipIfMissing('event-9304-stage2') }, () => {
  const { d } = load('event-9304-stage2');
  const s = d.stages[0];
  assert.deepEqual(columnsOf(s).map((c) => c.state), ['finished', 'finished', 'finished', 'active', 'upcoming']);
  // round 5 is not drawn: "?" against "?" and no match page anywhere on the page, the Detailed view included
  assert.deepEqual(
    columnsOf(s)[4].matches.map((m) => [m.status, m.id, m.team1, m.team2, m.url, m.source.join('+')]),
    [
      ['tbd', null, 'TBD', 'TBD', null, 'visual'],
      ['tbd', null, 'TBD', 'TBD', null, 'visual'],
      ['tbd', null, 'TBD', 'TBD', null, 'visual'],
    ],
  );
  assert.deepEqual([s.totals.tbd, s.totals.withId, d.coverage.withId, d.coverage.distinctMatches], [3, 30, 30, 33]);
  assert.equal(s.simulated, undefined, 'thirty real matches: no simulator view');
});

test('capture PGL Major Stage 1 / Stage 2: round 4 and 5 list the teams already through and already out', { skip: skipIfMissing('event-9303-stage1') || skipIfMissing('event-9304-stage2') }, () => {
  const finished = columnsOf(load('event-9303-stage1').d.stages[0]);
  assert.deepEqual(finished.slice(0, 3).map((c) => c.standings), [undefined, undefined, undefined], 'before round 4 every box is a matchup box');
  assert.deepEqual(finished[3].standings, [
    { kind: 'advanced', records: [{ record: '3:0', teams: ['FlyQuest', 'Ninjas in Pyjamas'] }] },
    { kind: 'eliminated', records: [{ record: '0:3', teams: ['DENDELE', 'BC.Game'] }] },
  ]);
  assert.deepEqual(finished[4].standings, [
    { kind: 'advanced', records: [{ record: '3:1', teams: ['Eternal Fire', 'PARIVISION', 'Liquid'] }, { record: '3:2', teams: ['Lynn Vision', 'Imperial', '100 Thieves'] }] },
    { kind: 'eliminated', records: [{ record: '1:3', teams: ['FaZe', '9z', 'Chinggis Warriors'] }, { record: '2:3', teams: ['HEROIC', 'Wildcard', 'M80'] }] },
  ]);
  // the same round going on: who is through and out after three matches is known, the rest is "?"
  const running = columnsOf(load('event-9304-stage2').d.stages[0]);
  assert.deepEqual(running[3].standings, [
    { kind: 'advanced', records: [{ record: '3:0', teams: ['G2', 'FUT'] }] },
    { kind: 'eliminated', records: [{ record: '0:3', teams: ['Lynn Vision', 'Imperial'] }] },
  ]);
  const unknown = (n: number): string[] => Array(n).fill('TBD');
  assert.deepEqual(running[4].standings, [
    { kind: 'advanced', records: [{ record: '3:1', teams: unknown(3) }, { record: '3:2', teams: unknown(3) }] },
    { kind: 'eliminated', records: [{ record: '1:3', teams: unknown(3) }, { record: '2:3', teams: unknown(3) }] },
  ]);
});

test('capture Budapest Major: finished playoffs next to the finished Swiss', { skip: skipIfMissing('event-8042-budapest-major') }, () => {
  const { d } = load('event-8042-budapest-major');
  const playoffs = d.stages[0];
  assert.ok(playoffs.matches.every((m) => m.status === 'decided' && m.score1 !== null && m.score2 !== null && m.source.join('+') === 'json+rendered'));
  const [quarters, semis, grand] = roundsOf(playoffs);
  assert.deepEqual([quarters.slots.length, semis.slots.length, grand.slots.length], [4, 2, 1]);
  const final = grand.slots[0];
  assert.deepEqual([final.team1, final.score1, final.score2, final.team2, final.format, final.id], ['Vitality', 3, 1, 'FaZe', 'bo5', 2388130]);
  assert.deepEqual([final.winnerGoesTo, final.loserGoesTo], ['Event winner', 'Eliminated']);
  assert.deepEqual([quarters.slots[0].winnerGoesTo, quarters.slots[0].loserGoesTo], ['Proceeds to next round', 'Eliminated']);
  assert.deepEqual(d.stageEvents.map((e) => [e.eventId, e.name]), [[8504, 'StarLadder Budapest Major 2025 Stage 1'], [8505, 'StarLadder Budapest Major 2025 Stage 2']]);
});

test('capture Austin Major: the parent page names its Swiss "Group Stage 3"', { skip: skipIfMissing('event-7902-austin-major') }, () => {
  const { d } = load('event-7902-austin-major');
  assert.equal(d.stages[1].groupName, 'Group Stage 3');
  // the header above it is still "Group play": that is the stage's title and section
  assert.deepEqual([d.stages[1].title, d.stages[1].section], ['Group play', 'Group play']);
});

test('capture PGL Major parent page: simulator view, undrawn playoffs that already have match pages', { skip: skipIfMissing('event-8302-major') }, () => {
  const { d } = load('event-8302-major');
  const [swiss, playoffs, third] = d.stages;
  assert.equal(swiss.simulated, true, 'not a single real match: the simulator view');
  assert.equal(swiss.totals.withId, 0);
  assert.equal(teamsOf(swiss).length, 10, 'ten teams are known for the stage');
  assert.ok(teamsOf(swiss).every((t) => t.record === '0 - 0' && t.matches === 0 && t.matchesList.length === 0), 'nothing played');
  assert.deepEqual(teamsOf(swiss).map((t) => t.advances), [...Array(8).fill(true), false, false]);
  // the simulator's first-round draw names five pairings: they are no matches, so the text fallback lists none
  assert.deepEqual([swiss.totals.decided, swiss.totals.tbd, d.swiss], [5, 28, []]);
  assert.ok(
    playoffs.matches.every((m) => m.status === 'tbd' && m.id !== null && m.startTime !== null && m.url?.startsWith(`/matches/${m.id}/`)),
    'every playoff slot has a match page although no team is known',
  );
  assert.equal(roundsOf(third)[0].name, 'Tiebreaker');
  assert.ok(d.swissHtml.length > 0 && d.bracketHtml.length > 0, 'both kinds rendered');
  // Group play comes before Brackets on this page
  assert.deepEqual(d.stages.map((s) => s.section), ['Group play', 'Brackets', 'Brackets']);
  assert.deepEqual(d.stageEvents.map((e) => [e.eventId, e.label]), [[9303, 'Stage 1'], [9304, 'Stage 2']]);
  assert.deepEqual(byId(playoffs, 2400789).url, '/matches/2400789/pgl-major-singapore-2026-quarter-final-1-pgl-major-singapore-2026');
});

test('capture EPL Season 24: playoffs, decider and a Bo3 Swiss under one page', { skip: skipIfMissing('event-8244-epl24') }, () => {
  const { d } = load('event-8244-epl24');
  assert.deepEqual(d.stages.map((s) => s.title), ['Playoffs', '3rd Place Decider Match', 'Group play']);
  assert.deepEqual(d.stages.map((s) => s.totals.withId), [7, 1, 33]);
  assert.ok(d.stages[2].matches.every((m) => m.format === 'bo3' && m.score1 !== null && m.score2 !== null), 'a finished Bo3 Swiss: every pairing has a series score');
});

test('capture CCT: three matches exist only in the Detailed view; the playoffs hold one match page', { skip: skipIfMissing('event-9495-cct') }, () => {
  const { d } = load('event-9495-cct');
  assert.deepEqual(d.stages.map((s) => s.section), ['Brackets', 'Group play'], 'the Brackets section precedes Group play');
  const [playoffs, swiss] = d.stages;
  assert.equal(swiss.matches.length, 36, '33 visual pairings + 3 table-only matches');
  // 15 slots, all "TBD vs TBD": only the grand final has a match page, created ahead of the draw
  assert.deepEqual([playoffs.matches.length, playoffs.totals.withId, playoffs.totals.tbd], [15, 1, 15]);
  assert.deepEqual([byId(playoffs, 2400700).team1, byId(playoffs, 2400700).startTime, byId(playoffs, 2400700).url], ['TBD', 1796662800000, '/matches/2400700/cct-2026-europe-series-15-grand-final-cct-2026-europe-series-15']);
  assert.equal(attrs(playoffs.html, '.match[data-url]', 'data-url').length, 1, 'of the fifteen rendered playoff matches only the final is linked');
  for (const id of [2400671, 2400672, 2400673]) {
    const m = byId(swiss, id);
    assert.deepEqual(m.source, ['detailed'], `match ${id} exists only in the Detailed view`);
    assert.equal(columnsOf(swiss).some((c) => c.matches.includes(m)), false, 'the visual has no slot for it');
    assert.equal(teamsOf(swiss).filter((t) => t.matchesList.includes(m)).length, 2, 'listed under both teams');
  }
  const baks = byId(swiss, 2400671);
  assert.deepEqual([baks.team1, baks.score1, baks.score2, baks.team2, baks.format], ['Butterfly', 2, 1, 'BAKS', 'bo3']);
  assert.deepEqual([byId(swiss, 2400672).team1, byId(swiss, 2400672).team2, byId(swiss, 2400672).score1, byId(swiss, 2400672).startTime], ['FORZE Reload', 'Lir', null, 1795975200000], 'an upcoming series: no score, a start time');
  const live = byId(swiss, 2400670);
  assert.deepEqual([live.team1, live.score1, live.score2, live.team2, live.startTime], ['Nordic Partners', 1, 0, 'Drama', null], 'a live series: maps won so far, no start time');
  const forfeit = byId(swiss, 2400653);
  assert.deepEqual([forfeit.team1, forfeit.score1, forfeit.score2, forfeit.team2, forfeit.format], ['ex-ENCE', 0, 1, 'Leo', 'def']);
  // the visual's undecided pairings: both teams known, one team known, neither
  assert.deepEqual([swiss.totals.decided, swiss.totals.partial, swiss.totals.tbd], [27, 1, 8]);
});

test('capture BLAST Open Porto: the same pair in two rounds gets two different links', { skip: skipIfMissing('event-8249-blast-open-porto') }, () => {
  const { d } = load('event-8249-blast-open-porto');
  const [playoffs, groupA] = d.stages;
  assert.equal(attrs(playoffs.html, '.match[data-url]', 'data-url').length, 5, 'two quarter-finals, two semi-finals and the final are linked; the two byes are hidden');
  assert.deepEqual(
    groupA.matches.filter((m) => [m.team1, m.team2].join('|') === 'Aurora|G2').map((m) => m.id),
    [2396923, 2396944],
    'opening round and lower final',
  );
  const $n = cheerio.load(groupA.html);
  assert.equal($n('.match[data-url]').length, 12, 'every rendered match of the group is linked');
  for (const id of [2396923, 2396944]) {
    assert.equal($n(`.match[data-url^="/matches/${id}/"]`).length, 1, `exactly one rendered match links to ${id}`);
  }
  // where the upper final sends its teams
  const upperFinal = roundsOf(groupA)[2].slots[0];
  assert.deepEqual([upperFinal.winnerGoesTo, upperFinal.loserGoesTo], ['Proceeds to semi-finals', 'Proceeds to quarter-finals']);
  assert.deepEqual([groupA.upperTierName, groupA.lowerTierName], ['Upper Bracket', 'Lower Bracket']);
  // the JSON's team order is the rendered one, the link's slug need not be: M80 0 - 2 Aurora links …/aurora-vs-m80-…
  const lowerSemi = roundsOf(groupA)[4].slots[0];
  assert.deepEqual([lowerSemi.team1, lowerSemi.score1, lowerSemi.score2, lowerSemi.team2, lowerSemi.url], ['M80', 0, 2, 'Aurora', '/matches/2396939/aurora-vs-m80-blast-open-porto-2026']);
});

test('capture BLAST Rivals / World Final: the groups sit under "Group Stage" without a header of their own', { skip: skipIfMissing('event-8251-blast-rivals-s2') || skipIfMissing('event-7557-blast-world-final') }, () => {
  for (const file of ['event-8251-blast-rivals-s2', 'event-7557-blast-world-final']) {
    const { d } = load(file);
    assert.deepEqual(d.stages.map((s) => s.section), ['Playoffs', 'Group Stage', 'Group Stage'], file);
    assert.deepEqual(d.stages.map((s) => [s.title, s.bracketType]), [['Single Elimination Bracket', 'singleElimination'], ['Group A', 'doubleElimination4'], ['Group B', 'doubleElimination4']], file);
    assert.deepEqual(roundsOf(d.stages[1]).map((r) => [r.tier, r.name]), [['upper', 'Opening round'], ['upper', 'Upper final'], ['lower', 'Lower final']], file);
  }
});

test('capture IEM Rio / Kraków: playoffs, decider and two double-elimination groups', { skip: skipIfMissing('event-8242-iem-rio') || skipIfMissing('event-8240-iem-krakow') }, () => {
  for (const file of ['event-8242-iem-rio', 'event-8240-iem-krakow']) {
    const { d } = load(file);
    assert.deepEqual(
      d.stages.map((s) => [s.title, s.section, s.totals.withId]),
      [
        ['Single Elimination Bracket', 'Playoffs', 5],
        ['3rd Place Decider Match', 'Playoffs', 1],
        ['Group A', 'Group Stage', 12],
        ['Group B', 'Group Stage', 12],
      ],
      file,
    );
    assert.equal(d.coverage.withId, 30, file);
    for (const g of d.stages.slice(2)) {
      assert.equal(g.bracketType, 'doubleElimination8', file);
      assert.deepEqual([g.upperTierName, g.lowerTierName], ['Upper Bracket', 'Lower Bracket'], file);
    }
  }
});

test('capture BLAST Bounty Finals: "Stage 2" and "Stage 1" in page order, later rounds hidden', { skip: skipIfMissing('event-8247-blast-bounty-s2') }, () => {
  const { d } = load('event-8247-blast-bounty-s2');
  assert.deepEqual(
    d.stages.map((s) => [s.title, s.section, s.totals.withId, roundsOf(s).map((r) => r.name), s.totals.hidden]),
    [
      ['Stage 2', 'Brackets', 3, ['Semi-finals', 'Grand final'], 0],
      ['Stage 1', 'Brackets', 4, ['Quarter-finals'], 3],
    ],
  );
  assert.ok(d.stages[1].matches.every((m) => m.winnerGoesTo === 'Proceeds to stage 2'), 'the quarter-final winners move on to Stage 2');
  assert.deepEqual(d.stageEvents.map((e) => [e.eventId, e.label, e.name]), [[9154, 'Online Stage', 'BLAST Bounty 2026 Season 2']]);
});

test('capture IEM Kraków Stage 1: a 16-team double elimination', { skip: skipIfMissing('event-8575-krakow-stage1') }, () => {
  const { d } = load('event-8575-krakow-stage1');
  const [stage] = d.stages;
  assert.deepEqual([stage.bracketType, stage.upperTierName, stage.lowerTierName], ['doubleElimination16', 'Upper Bracket', 'Lower Bracket']);
  assert.deepEqual(
    roundsOf(stage).map((r) => [r.tier, r.name, r.slots.length]),
    [
      ['upper', 'Opening round', 8],
      ['upper', 'Upper quarter-finals', 4],
      ['lower', 'Lower round 1', 4],
      ['lower', 'Lower round 2', 4],
    ],
  );
  assert.equal(stage.totals.hidden, 10, 'the rounds not drawn yet are hidden');
  assert.ok(roundsOf(stage)[1].slots.every((m) => m.winnerGoesTo === 'Qualified' && m.loserGoesTo === 'Moves to lower bracket'));
  assert.ok(roundsOf(stage)[3].slots.every((m) => m.winnerGoesTo === 'Qualified' && m.loserGoesTo === 'Eliminated'));
  assert.deepEqual(d.stageEvents.map((e) => [e.eventId, e.label, e.name]), [[8240, 'Stage 2 & Playoffs', 'IEM Kraków 2026']]);
});

test('capture BLAST Bounty main stages: 32- and 16-team single eliminations', { skip: skipIfMissing('event-8876-blast-bounty-s1-main') || skipIfMissing('event-9154-blast-bounty-s2-main') }, () => {
  for (const file of ['event-8876-blast-bounty-s1-main', 'event-9154-blast-bounty-s2-main']) {
    const { d } = load(file);
    assert.deepEqual(
      d.stages.map((s) => [s.title, s.totals.withId, roundsOf(s).map((r) => r.name), s.totals.hidden]),
      [
        ['Stage 2', 8, ['Round of 16'], 7],
        ['Stage 1', 16, ['Round of 32'], 15],
      ],
      file,
    );
    assert.ok(d.stages[1].matches.every((m) => m.winnerGoesTo === 'Proceeds to stage 2'), `${file}: Stage 1 winners move on`);
    assert.ok(d.stages[0].matches.every((m) => m.winnerGoesTo === 'Qualified'), `${file}: Stage 2 winners qualify`);
    assert.equal(d.stageEvents[0]?.label, 'LAN Finals', file);
  }
});

// ---- SYNTHETIC pages: paths no capture shows -------------------------------

const attr = (value: unknown): string => JSON.stringify(value).replace(/"/g, '&quot;');
const logo = (title: string, cls = 'swiss-visual-team-logo'): string => `<img src="/img/static/logo/${title}.png" class="${cls}" title="${title}">`;
const slug = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

const matchup = (a: string, b: string, id: number | null): string => {
  const popup =
    id === null ? '' : ` data-match-details-popup-json='${JSON.stringify({ ref: { matchId: { matchId: id }, resultId: { resultId: id + 1 }, bracketContext: null }, location: '/matchupDetails' })}'`;
  return `<div class="swiss-visual-matchup"${popup}><div class="swiss-visual-team swiss-visual-match-winner">${logo(a)}${logo(a)}</div><div class="swiss-visual-vs gtSmartphone-only">vs</div><div class="swiss-visual-team swiss-visual-match-loser">${logo(b)}</div></div>`;
};
const swissColumn = (title: string, inner: string, state = 'finished', lead = '', tail = ''): string =>
  `<div class="swiss-visual-column ${state}">${lead}<div class="swiss-visual-matchups-wrapper"><div class="swiss-visual-matchups-title">${title}</div><div class="swiss-visual-matchups-container">${inner}</div></div>${tail}</div>`;
/** A column's box of teams, not matchups: already through ("advanced") or already out ("eliminated") — a title per record, each with its own team row. */
const standingBox = (kind: 'advanced' | 'eliminated', ...records: [record: string, teams: string[]][]): string =>
  `<div class="swiss-visual-matchups-wrapper swiss-visual-matchups-${kind}">${records
    .map(
      ([record, teams]) =>
        `<div class="swiss-visual-matchups-title">${record}</div><div class="swiss-matchups-team-wrapper">${teams.map((t) => `<div class="swiss-visual-team">${logo(t)}</div>`).join('')}</div>`,
    )
    .join('')}</div>`;
const sectionHeader = (label: string, ...toggles: string[]): string =>
  `<div class="section-header"><span>${label}</span>${toggles.map((t) => `<div class="toggle-x">${t}</div>`).join('')}</div>`;

interface BottomRow {
  id: number;
  /** slug of the match page: both teams' rows link one and the same page (observed on every capture) */
  href: string;
  t1: string;
  t2: string;
  /** series / map score of a finished row */
  score?: [string, string];
  winner: 1 | 2;
  format: string;
  /** epoch ms of an upcoming row (printed in place of the score) */
  time?: number;
  /** epoch ms printed in the date cell of a finished row */
  date?: number;
  /** a live row: rounds(maps won) per side */
  live?: [number, number, number, number];
}
const bottomRow = (o: BottomRow): string => {
  const team = (n: 1 | 2, name: string): string => `<div class="group-team team-${n} text-ellipsis"><span class="text-ellipsis">${name}</span></div>`;
  const live = o.live
    ? `<div class="score-left"><span data-livescore-current-map-score="${o.live[2]}" data-livescore-team="1" class="leading"> ${o.live[2]}</span><span class="livescore-spacing">(<span data-livescore-maps-won-for="" data-livescore-team="1" class="leading">${o.live[0]}</span>)</span></div> - <div class="score-right"><span data-livescore-current-map-score="${o.live[3]}" data-livescore-team="2" class="trailing"> ${o.live[3]}</span><span class="livescore-spacing">(<span data-livescore-maps-won-for="" data-livescore-team="2" class="trailing">${o.live[1]}</span>)</span></div>`
    : undefined;
  const divider = live
    ? live
    : o.score
      ? `<div class="score-left score-${o.winner === 1 ? 'won' : 'lost'}">${o.score[0]}</div> - <div class="score-right score-${o.winner === 2 ? 'won' : 'lost'}">${o.score[1]}</div>`
      : `<div data-time-format="HH:mm" data-unix="${o.time}">02:00</div>`;
  // a finished row prints its date in the left cell; an upcoming row prints
  // the start time there AND in place of the score (PGL Stage 2, NaVi's 4th row)
  const left = o.live ? '<div class="match-live">LIVE</div>' : `<div data-time-format="dd/MM/yy" data-unix="${o.date ?? o.time}">26/11/26</div>`;
  return `<a href="/matches/${o.id}/${o.href}" class="bottom-row"${o.live ? ` data-livescore-match="${o.id}"` : ''}><div class="group-left">${left}</div><div class="group-teams text-ellipsis">${team(1, o.t1)}<div class="group-teams-divider">${divider}</div>${team(2, o.t2)}</div><div class="group-right">${o.format}</div></a>`;
};
const tableRow = (o: { team: string; teamId: number; marker?: string; record: string; matches: number; links: string[] }): string =>
  `<tr class="${o.marker ?? ''}"><td colspan="7"><div class="top-row"><div class=" group-name"><div class="team text-ellipsis"><div class="vrs-rank" title="VRS rank at date closest to event start date.">#${o.teamId + 10}</div><div class="logo-container">${logo(o.team, 'logo day-only')}${logo(o.team, 'logo night-only')}</div><div class="text-ellipsis"><a href="/team/${o.teamId}/${o.team.toLowerCase()}">${o.team}</a></div></div></div><div class=" cell-width-m">${o.matches}</div><div class=" cell-width-rw">26</div><div class=" cell-width-rl">14</div><div class=" cell-width-rd">12</div><div class="points cell-width-record">${o.record}</div><div class="group-expand cell-width-e"><span class="group-expand-btn"></span></div></div><div class="bottom-row-container hidden">${o.links.join('')}</div></td></tr>`;
const tableHeader = (groupName = 'Group Swiss'): string => `<tr><td class="table-header group-name">${groupName}</td><td class="table-header cell-width-m" title="Matches">M</td></tr>`;
/** One group of the page: its Swiss visual over its Detailed view table. */
const swissGroup = (visual: string, tableBody: string, groupName = 'Group Swiss'): string =>
  `<div class="group outer-group-class-id swiss-mode"><div>${visual}</div><div class="group-details-class-id"><table class="table standard-box"><tbody>${tableHeader(groupName)}${tableBody}</tbody></table></div><div></div></div>`;
const groupsContainer = (...groups: string[]): string => `<div class="event-groups-container" id="GroupPlay"><div class="groups-container">${groups.join('')}</div></div>`;

const jsonTeam = (name: string | null): Json =>
  name === null ? { type: 'text', description: null } : { type: 'known', id: { teamId: 1 }, name, logo: { type: 'image' } };
/** The page's other TBD: which of several teams fills the slot is not decided. */
const UNDECIDED: Json = { type: 'oneOf', description: null, candidates: [] };
const jsonSide = (t: string | Json | null): Json => (typeof t === 'string' || t === null ? jsonTeam(t) : t);
/** One bracket JSON slot. The match page slug is lower case, as on the page ("…/aurora-vs-g2-event"). */
const jsonSlot = (o: { a: string | Json | null; b: string | Json | null; id?: number; hidden?: boolean; winner?: string; loser?: string }): Json => ({
  slotId: { id: 'Slot' },
  matchup: {
    match:
      o.id === undefined
        ? null
        : {
            matchId: o.id,
            status: 'Normal',
            startTime: 1000 * o.id,
            numberOfMaps: 3,
            matchPageURL: `/matches/${o.id}/${typeof o.a === 'string' ? slug(o.a) : 'tbd'}-vs-${typeof o.b === 'string' ? slug(o.b) : 'tbd'}-event`,
            watchURL: `/live?matchId=${o.id}`,
          },
    resultId: null,
    score: null,
    team1: jsonSide(o.a),
    team2: jsonSide(o.b),
  },
  winnerType: { type: 'ToNextRound', description: o.winner ?? 'Proceeds to next round' },
  loserType: { type: 'Eliminated', description: o.loser ?? 'Eliminated' },
  hidden: o.hidden ?? false,
});
const renderedMatch = (a: string, b: string): string =>
  `<div class="slot-wrapper" style="top: 0px;"><div class="match"><div class="team team1"><div class="slot-team-image-container"><img class="team-image day-only" src="https://img-cdn.hltv.org/teamlogo/a.png"><img class="team-image night-only" src="https://img-cdn.hltv.org/teamlogo/a-night.png" title="${a}"></div><span class="team-name text-ellipsis">${a}</span><span class="result">2</span></div><div class="team team2"><div class="slot-team-image-container"><img class="team-image" src="https://img-cdn.hltv.org/teamlogo/b.png"></div><span class="team-name text-ellipsis">${b}</span><span class="result">0</span></div></div></div>`;
const renderedRound = (header: string, ...pairs: [string, string][]): string =>
  `<div class="round"><div class="round-header">${header}</div><div class="slots">${pairs.map((p) => renderedMatch(p[0], p[1])).join('')}</div></div>`;
/** One tier of a rendered bracket. Single elimination has a single tier without a header; double elimination names its two. */
const tier = (header: string, ...rounds: string[]): string =>
  `<div class="slotted-bracket-tier">${header ? `<div class="bracket-tier-header">${header}</div>` : ''}<div class="rounds">${rounds.join('')}</div></div>`;
/** A bracket placeholder as the page renders it: the rounds sit in `.slotted-bracket`, tier by tier. */
const bracketPlaceholder = (o: { json?: unknown; raw?: string; name?: string; body: string }): string =>
  `<div class="slotted-bracket-placeholder" style="--bracket-body-height: 230px" data-slotted-bracket-json="${o.raw ?? attr(o.json)}" data-slotted-bracket-prediction-json="x"><div class="slotted-bracket-header togglable"><span class="name">${o.name ?? ''}</span><i class="toggle fa fa-caret-up" title="Collapse"></i></div><div class="slotted-bracket togglable">${o.body}</div><iframe class="iframe-height-listener"></iframe><div class="slotted-bracket-partner"><div class="dynamic-placement-wrapper"><a href="https://ads.example/click"><img src="https://ads.example/banner.png"></a></div></div></div>`;

test('synthetic: "Grouped events" entries carry the carousel caption, the logo title and their dates; the current event is active', () => {
  const page = `
    <div class="event-hub"><a href="/events/10/example-2026" class="event-hub-top"><h1 class="event-hub-title">Example 2026</h1></a><a href="/events/10/example-2026" class="event-hub-link active">Overview</a></div>
    <div class="carousel-slider-header-wrapper"><div class="section-header">Grouped events</div><div class="carousel-slider-controller"><button type="button"></button></div></div>
    <div class="carousel-slider-elements linked-events-container-slider disable-scrollbar">
      <a href="/events/10/example-2026" class="a-reset linked-event"><img class="linked-event-logo" title="Example 2026" alt="Example 2026"><div class="linked-event-right"><div class="linked-event-title">Main event</div><div class="linked-event-info"><span data-unix="1000">Jan 1st</span> - <span data-unix="2000">Jan 2nd</span></div></div></a>
      <a href="/events/11/example-2026-stage-1" class="a-reset linked-event"><img class="linked-event-logo" title="Example 2026 Stage 1"><div class="linked-event-right"><div class="linked-event-title">Stage 1</div></div></a>
      <a href="/events/10/example-2026" class="a-reset linked-event"><div class="linked-event-title">repeated</div></a>
    </div>`;
  const d = parseEventPage(page, '/events/10/example-2026');
  assert.equal(d.stageEvents.length, 2, 'an event is listed once');
  assert.deepEqual(d.stageEvents[0], { name: 'Example 2026', eventId: 10, url: '/events/10/example-2026', active: true, label: 'Main event', dateStart: 1000, dateEnd: 2000 });
  assert.deepEqual(d.stageEvents[1], { name: 'Example 2026 Stage 1', eventId: 11, url: '/events/11/example-2026-stage-1', label: 'Stage 1', dateStart: null, dateEnd: null });
  // without an id in the url, the page's own hub link tells which event this is
  assert.equal(parseEventPage(page, '/no-id-here').stageEvents[0].active, true);
});

test('synthetic: a Swiss outside any section header is "Swiss stage"; "?" reads as TBD; an id without a link gets the placeholder url', () => {
  const visual = `<div class="swiss-visual-container">${swissColumn('0:0', matchup('Alpha', 'Beta', 500) + matchup('Gamma', '?', null), 'upcoming')}</div>`;
  const d = parseEventPage(visual, '/events/1/x');
  assert.equal(d.stages.length, 1);
  const [s] = d.stages;
  assert.deepEqual([s.kind, s.title, s.section, s.simulated], ['swiss', 'Swiss stage', '', undefined]);
  assert.deepEqual(columnsOf(s).map((c) => [c.title, c.state]), [['0:0', 'upcoming']]);
  const [decided, partial] = s.matches;
  assert.deepEqual([decided.id, decided.url, decided.team1, decided.team2, decided.status, decided.record, decided.source], [500, '/matches/500/matchup', 'Alpha', 'Beta', 'decided', '0:0', ['visual']]);
  // the day/night logo PAIR of Alpha reads as one team
  assert.deepEqual([partial.id, partial.url, partial.team1, partial.team2, partial.status], [null, null, 'Gamma', 'TBD', 'partial']);
  assert.deepEqual(s.totals, { matches: 2, withId: 1, decided: 1, partial: 1, tbd: 0, unresolved: 0, hidden: 0 });
  // only the matchup with a match page is clickable
  assert.deepEqual(attrs(s.html, '.swiss-visual-matchup[data-url]', 'data-url'), ['/matches/500/matchup']);
  assert.deepEqual(d.swiss, [{ title: '0:0', matchups: ['Alpha vs Beta'] }], 'the legacy list keeps the decided pairings only');
  assert.equal(d.swissHtml, s.html);
  assert.equal(d.bracketHtml, '');
});

test('synthetic: a Swiss without a single match id is the simulator view — no text lines either', () => {
  const visual = `<div class="swiss-visual-container">${swissColumn('0:0', matchup('Alpha', 'Beta', null))}${swissColumn('1:0', matchup('?', '?', null))}</div>`;
  const d = parseEventPage(visual, '/events/1/x');
  const [s] = d.stages;
  assert.equal(s.simulated, true);
  assert.deepEqual(s.totals, { matches: 2, withId: 0, decided: 1, partial: 0, tbd: 1, unresolved: 0, hidden: 0 });
  assert.equal(s.teams, undefined, 'no Detailed view table, no team rows');
  assert.deepEqual(columnsOf(s).map((c) => c.matches.map((m) => m.status)), [['decided'], ['tbd']]);
  assert.deepEqual(d.swiss, [], 'the simulator drew "Alpha vs Beta": no match exists, no text line');
  assert.equal(d.swissHtml, s.html, 'the visual itself is rendered');
});

test('synthetic: a column lists the teams already through and already out', () => {
  const visual = `<div class="swiss-visual-container">${swissColumn(
    '2:1',
    matchup('Alpha', 'Beta', 500) + matchup('Gamma', 'Delta', 501),
    'finished',
    standingBox('advanced', ['3:0', ['Epsilon', 'Zeta']]),
    standingBox('eliminated', ['0:3', ['Omega', 'Psi']]),
  )}${swissColumn('2:2', matchup('?', '?', null), 'upcoming', standingBox('advanced', ['3:1', ['?', '?', '?']], ['3:2', ['?', '?', '?']]), standingBox('eliminated', ['1:3', ['?', '?', '?']], ['2:3', ['?', '?', '?']]))}</div>`;
  const [s] = parseEventPage(visual, '/events/1/x').stages;
  const [fourth, fifth] = columnsOf(s);
  assert.equal(fourth.title, '3:0', 'a column is known by its first box — the advanced one from round 4 on');
  assert.deepEqual(fourth.standings, [
    { kind: 'advanced', records: [{ record: '3:0', teams: ['Epsilon', 'Zeta'] }] },
    { kind: 'eliminated', records: [{ record: '0:3', teams: ['Omega', 'Psi'] }] },
  ]);
  // a round not played yet: "?" teams read as TBD, one row per record title
  assert.deepEqual(fifth.standings, [
    { kind: 'advanced', records: [{ record: '3:1', teams: ['TBD', 'TBD', 'TBD'] }, { record: '3:2', teams: ['TBD', 'TBD', 'TBD'] }] },
    { kind: 'eliminated', records: [{ record: '1:3', teams: ['TBD', 'TBD', 'TBD'] }, { record: '2:3', teams: ['TBD', 'TBD', 'TBD'] }] },
  ]);
  assert.deepEqual([fourth.matches.length, fifth.matches.length], [2, 1], 'standing boxes list teams, not matchups');
});

test('synthetic: the Detailed view folds links, times and scores into the visual by match id', () => {
  const visual = `<div class="swiss-visual-container">${swissColumn('0:0', matchup('Alpha', 'Beta', 500) + matchup('Gamma', 'Delta', 505) + matchup('Delta', 'Gamma', 506))}</div>`;
  const alpha = tableRow({
    team: 'Alpha',
    teamId: 1,
    marker: 'up-marker',
    record: '2 - 0',
    matches: 2,
    links: [
      bottomRow({ id: 500, href: 'alpha-vs-beta-event', t1: 'Alpha', t2: 'Beta', score: ['2', '1'], winner: 1, date: 1000, format: 'bo3' }),
      bottomRow({ id: 502, href: 'alpha-vs-delta-event', t1: 'Alpha', t2: 'Delta', score: ['13', '9'], winner: 1, date: 2000, format: 'mrg' }),
    ],
  });
  const beta = tableRow({
    team: 'Beta',
    teamId: 2,
    marker: 'below-marker',
    record: '0 - 1',
    matches: 1,
    links: [
      bottomRow({ id: 500, href: 'alpha-vs-beta-event', t1: 'Beta', t2: 'Alpha', score: ['1', '2'], winner: 2, date: 1000, format: 'bo3' }),
      bottomRow({ id: 501, href: 'gamma-vs-beta-event', t1: 'Beta', t2: 'Gamma', winner: 1, time: 3000, format: 'bo3' }),
    ],
  });
  const gamma = tableRow({
    team: 'Gamma',
    teamId: 3,
    marker: 'below-marker',
    record: '1 - 1',
    matches: 2,
    links: [
      bottomRow({ id: 501, href: 'gamma-vs-beta-event', t1: 'Gamma', t2: 'Beta', winner: 2, time: 3000, format: 'bo3' }),
      bottomRow({ id: 504, href: 'gamma-vs-delta-event', t1: 'Gamma', t2: 'Delta', winner: 1, format: 'bo3', live: [1, 0, 5, 2] }),
      bottomRow({ id: 503, href: 'gamma-vs-epsilon-event', t1: 'Gamma', t2: 'Epsilon', score: ['0', '1'], winner: 2, date: 4000, format: 'def' }),
      // the only row that lists 506, and the other way round than the visual
      bottomRow({ id: 506, href: 'delta-vs-gamma-event', t1: 'Gamma', t2: 'Delta', score: ['1', '2'], winner: 2, date: 5000, format: 'bo3' }),
    ],
  });
  const page = `<div class="event-page">${sectionHeader('Group play', 'Detailed view', 'Pick\'Em')}${groupsContainer(swissGroup(visual, alpha + beta + gamma))}</div>`;
  const d = parseEventPage(page, '/events/1/x');
  const [s] = d.stages;
  assert.deepEqual([s.title, s.section, s.groupName, s.simulated], ['Group play', 'Group play', 'Group Swiss', undefined]);
  // a match of both sources: the visual's pairing, the table's link / score / time
  const merged = byId(s, 500);
  assert.deepEqual(
    [merged.team1, merged.score1, merged.score2, merged.team2, merged.startTime, merged.format, merged.url, merged.source],
    ['Alpha', 2, 1, 'Beta', 1000, 'bo3', '/matches/500/alpha-vs-beta-event', ['visual', 'detailed']],
    "Beta's row lists the series the other way round — the score follows the visual's order",
  );
  // … even when the row that way round is the only one listing the match
  const reversed = byId(s, 506);
  assert.deepEqual([reversed.team1, reversed.score1, reversed.score2, reversed.team2, reversed.url, reversed.source], ['Delta', 2, 1, 'Gamma', '/matches/506/delta-vs-gamma-event', ['visual', 'detailed']]);
  // a pairing the table does not list keeps the placeholder url and no score
  const visualOnly = byId(s, 505);
  assert.deepEqual([visualOnly.url, visualOnly.score1, visualOnly.source], ['/matches/505/matchup', null, ['visual']]);
  // matches that exist only in the table
  const bo1 = byId(s, 502);
  assert.deepEqual([bo1.team1, bo1.score1, bo1.score2, bo1.team2, bo1.format, bo1.startTime, bo1.source], ['Alpha', 1, 0, 'Delta', 'mrg', 2000, ['detailed']], 'a single map: 13 - 9 rounds fold to 1 - 0');
  const upcoming = byId(s, 501);
  assert.deepEqual([upcoming.team1, upcoming.team2, upcoming.score1, upcoming.startTime, upcoming.source], ['Gamma', 'Beta', null, 3000, ['detailed']], "both rows list it in their own order (Beta's comes first): the link's slug decides");
  const live = byId(s, 504);
  assert.deepEqual([live.team1, live.score1, live.score2, live.team2, live.startTime], ['Gamma', 1, 0, 'Delta', null], 'a live row prints rounds(maps won): the maps count');
  const forfeit = byId(s, 503);
  assert.deepEqual([forfeit.team1, forfeit.score1, forfeit.score2, forfeit.format], ['Gamma', 0, 1, 'def']);
  assert.equal(s.matches.length, 7, '3 visual pairings + 4 table-only matches');
  assert.deepEqual(
    teamsOf(s).map((t) => [t.team, t.teamId, t.vrsRank, t.record, t.advances, t.matchesList.map((m) => m.id)]),
    [
      ['Alpha', 1, '#11', '2 - 0', true, [500, 502]],
      ['Beta', 2, '#12', '0 - 1', false, [500, 501]],
      ['Gamma', 3, '#13', '1 - 1', false, [501, 504, 503, 506]],
    ],
  );
  assert.ok(teamsOf(s)[1].matchesList[0] === merged, 'the team rows point at the very same records as the columns');
  assert.deepEqual(teamsOf(s)[2].matchesList[0].team1, 'Gamma', '… whatever order the row lists it in');
  assert.deepEqual(attrs(s.html, '.swiss-visual-matchup', 'data-url'), ['/matches/500/alpha-vs-beta-event', '/matches/505/matchup', '/matches/506/delta-vs-gamma-event'], 'the native block links to the real page when the table has it');
  assert.deepEqual(d.swiss.flatMap((c) => c.matchups), ['Alpha vs Beta 2 - 1', 'Gamma vs Delta', 'Delta vs Gamma 2 - 1'], 'the legacy lines show the merged score');
});

test('synthetic: a Detailed view table without the qualification line leaves advances unset', () => {
  const visual = `<div class="swiss-visual-container">${swissColumn('0:0', matchup('Alpha', 'Beta', 500))}</div>`;
  const rows =
    tableRow({ team: 'Alpha', teamId: 1, record: '1 - 0', matches: 1, links: [bottomRow({ id: 500, href: 'alpha-vs-beta-event', t1: 'Alpha', t2: 'Beta', score: ['2', '0'], winner: 1, date: 1000, format: 'bo3' })] }) +
    tableRow({ team: 'Beta', teamId: 2, record: '0 - 1', matches: 1, links: [bottomRow({ id: 500, href: 'alpha-vs-beta-event', t1: 'Beta', t2: 'Alpha', score: ['0', '2'], winner: 2, date: 1000, format: 'bo3' })] });
  const [s] = parseEventPage(groupsContainer(swissGroup(visual, rows)), '/events/1/x').stages;
  assert.deepEqual(teamsOf(s).map((t) => t.advances), [undefined, undefined]);
  assert.equal(byId(s, 500).score1, 2);
});

test('synthetic: two Swiss groups under one header are told apart by the name their table gives them', () => {
  const visual = (a: string, b: string, id: number): string => `<div class="swiss-visual-container">${swissColumn('0:0', matchup(a, b, id))}</div>`;
  const row = (team: string, teamId: number, id: number, href: string, other: string): string =>
    tableRow({ team, teamId, record: '1 - 0', matches: 1, links: [bottomRow({ id, href, t1: team, t2: other, score: ['2', '0'], winner: 1, date: 1000, format: 'bo3' })] });
  const withTables = parseEventPage(sectionHeader('Group Stage') + groupsContainer(swissGroup(visual('Alpha', 'Beta', 500), row('Alpha', 1, 500, 'alpha-vs-beta-event', 'Beta'), 'Group A'), swissGroup(visual('Gamma', 'Delta', 501), row('Gamma', 3, 501, 'gamma-vs-delta-event', 'Delta'), 'Group B')), '/events/1/x');
  assert.deepEqual(withTables.stages.map((s) => [s.kind, s.title, s.section, s.groupName, s.totals.withId]), [
    ['swiss', 'Group A', 'Group Stage', 'Group A', 1],
    ['swiss', 'Group B', 'Group Stage', 'Group B', 1],
  ]);
  // each stage reads its own table: the link of 500 lands in the first, the one of 501 in the second
  assert.deepEqual(withTables.stages.map((s) => teamsOf(s).map((t) => [t.team, t.matchesList[0]?.url])), [[['Alpha', '/matches/500/alpha-vs-beta-event']], [['Gamma', '/matches/501/gamma-vs-delta-event']]]);
  assert.deepEqual(withTables.swiss.map((c) => [c.title, c.matchups]), [
    ['Group A · 0:0', ['Alpha vs Beta 2 - 0']],
    ['Group B · 0:0', ['Gamma vs Delta 2 - 0']],
  ]);
  // no table, no group name: a counter tells the stages apart
  const bare = (...containers: string[]): string => groupsContainer(...containers.map((c) => `<div class="group outer-group-class-id swiss-mode"><div>${c}</div></div>`));
  const numbered = parseEventPage(sectionHeader('Group Stage') + bare(visual('Alpha', 'Beta', 500), visual('Gamma', 'Delta', 501)), '/events/1/x');
  assert.deepEqual(numbered.stages.map((s) => [s.title, s.section, s.simulated]), [
    ['Group Stage 1', 'Group Stage', undefined],
    ['Group Stage 2', 'Group Stage', undefined],
  ]);
  assert.deepEqual(numbered.swiss.map((c) => c.title), ['Group Stage 1 · 0:0', 'Group Stage 2 · 0:0']);
});

test('synthetic: a bracket with a DOM that contradicts its JSON never guesses a link', () => {
  const gsl = {
    type: 'doubleElimination4',
    bracketId: { id: 1 },
    name: 'Group A',
    display: 'Expanded',
    upperTierName: 'Upper Bracket',
    lowerTierName: 'Lower Bracket',
    upperRound1: { roundName: { name: 'Opening round', shortName: 'Opening rd' }, slot1: jsonSlot({ a: 'Aurora', b: 'G2', id: 501 }), slot2: jsonSlot({ a: 'Spirit', b: 'FaZe', id: 502 }) },
    lowerFinal: { roundName: { name: 'Lower final' }, slot1: jsonSlot({ a: 'Aurora', b: 'G2', id: 503 }) },
  };
  /** data-url of every rendered match in document order, then the stage's count of unpaired ones */
  const links = (body: string): (string | number | null)[] => {
    const [s] = parseEventPage(bracketPlaceholder({ json: gsl, name: 'Group A', body }), '/events/1/x').stages;
    return [...attrs(s.html, '.match', 'data-url'), s.totals.unresolved];
  };
  const A = '/matches/501/aurora-vs-g2-event';
  const B = '/matches/502/spirit-vs-faze-event';
  const C = '/matches/503/aurora-vs-g2-event';
  // the same pair in two rounds: position tells the two meetings apart
  assert.deepEqual(links(tier('Upper Bracket', renderedRound('Opening round', ['Aurora', 'G2'], ['Spirit', 'FaZe'])) + tier('Lower Bracket', renderedRound('Lower final', ['Aurora', 'G2']))), [A, B, C, 0]);
  // the site prints the round in another order than the JSON: the names fix it inside the round
  assert.deepEqual(links(tier('Upper Bracket', renderedRound('Opening round', ['Spirit', 'FaZe'], ['Aurora', 'G2'])) + tier('Lower Bracket', renderedRound('Lower final', ['Aurora', 'G2']))), [B, A, C, 0]);
  // a match the JSON does not know stays unlinked and is counted
  const [stage] = parseEventPage(
    bracketPlaceholder({ json: gsl, name: 'Group A', body: tier('Upper Bracket', renderedRound('Opening round', ['Spirit', 'FaZe'], ['Vitality', 'MOUZ'])) + tier('Lower Bracket', renderedRound('Lower final', ['Aurora', 'G2'])) }),
    '/events/1/x',
  ).stages;
  assert.equal(stage.totals.unresolved, 1);
  assert.deepEqual(attrs(stage.html, '.match', 'data-url'), [B, null, C]);
  assert.equal(cheerio.load(stage.html)('span.team-name:contains("Vitality")').length, 1, 'the unknown match is still rendered');
  assert.deepEqual(eventCoverage({ ...bareDetail(), stages: [stage] }).unlinkedStages, ['Group A']);
  // without any round wrapper the two Aurora–G2 meetings cannot be told apart: only Spirit–FaZe is linked
  assert.deepEqual(
    links(`<div class="rounds"><div class="match"><div class="team"><span class="team-name">Aurora</span></div></div><div class="round">${renderedMatch('Spirit', 'FaZe')}</div>${renderedMatch('Aurora', 'G2')}</div>`),
    [null, B, null, 2],
  );
});

test('regression StarSeries Fall 2026: repeated opponents retain all four match ids by round and slot', () => {
  const json = {
    type: 'doubleElimination4',
    name: 'Playoffs',
    upperTierName: 'Upper Bracket',
    lowerTierName: 'Lower Bracket',
    upperRound1: {
      roundName: { name: 'Opening round' },
      slot1: jsonSlot({ a: 'Team A', b: 'Team B', id: 2398102 }),
      slot2: jsonSlot({ a: 'Team C', b: 'Team D', id: 2398105 }),
    },
    lowerFinal: {
      roundName: { name: 'Lower final' },
      slot1: jsonSlot({ a: 'Team A', b: 'Team B', id: 2398107 }),
      slot2: jsonSlot({ a: 'Team C', b: 'Team D', id: 2398108 }),
    },
  };
  const body =
    tier(
      'Upper Bracket',
      renderedRound('Opening round', ['Team A', 'Team B'], ['Team C', 'Team D']),
    ) +
    tier(
      'Lower Bracket',
      renderedRound('Lower final', ['Team A', 'Team B'], ['Team C', 'Team D']),
    );
  const [stage] = parseEventPage(bracketPlaceholder({ json, name: 'Playoffs', body }), '/events/8057/starladder-starseries-fall-2026').stages;
  assert.deepEqual(
    attrs(stage.html, '.match', 'data-url').map((url) => matchIdIn(url ?? undefined)),
    [2398102, 2398105, 2398107, 2398108],
  );
});

test('synthetic: an unparsable bracket JSON still yields the rendered stage, unlinked', () => {
  const d = parseEventPage(sectionHeader('Brackets') + bracketPlaceholder({ raw: '{not json', name: 'Playoffs', body: tier('', renderedRound('Opening round', ['Aurora', 'G2'])) }), '/events/1/x');
  const [s] = d.stages;
  assert.deepEqual([s.kind, s.title, s.section, s.rounds, s.matches, s.bracketType], ['bracket', 'Playoffs', 'Brackets', undefined, [], undefined]);
  assert.deepEqual(s.totals, { matches: 0, withId: 0, decided: 0, partial: 0, tbd: 0, unresolved: 1, hidden: 0 });
  assert.equal(cheerio.load(s.html)('.match').length, 1, 'the rendered match is kept');
  assert.equal(cheerio.load(s.html)('.match[data-url]').length, 0, '… without a link');
  assert.deepEqual(d.brackets, [{ title: 'Playoffs', rounds: [] }]);
});

test('synthetic: a bracket without any name of its own takes its section plus a counter', () => {
  const unnamed = { type: 'singleElimination', rounds: [{ roundName: { name: 'Quarter-finals' }, slot1: jsonSlot({ a: null, b: null }) }] };
  const named = { ...unnamed, name: 'Brackets 1' };
  const body = tier('', renderedRound('Quarter-finals', ['TBD', 'TBD']));
  const d = parseEventPage(sectionHeader('Brackets', 'Pick\'Em') + bracketPlaceholder({ json: unnamed, body }) + bracketPlaceholder({ json: unnamed, body }), '/events/1/x');
  assert.deepEqual(d.stages.map((s) => s.title), ['Brackets 1', 'Brackets 2']);
  // a counter never collides with a title the page itself gives
  const e = parseEventPage(sectionHeader('Brackets') + bracketPlaceholder({ json: named, name: 'Brackets 1', body }) + bracketPlaceholder({ json: unnamed, body }), '/events/1/x');
  assert.deepEqual(e.stages.map((s) => s.title), ['Brackets 1', 'Brackets 2']);
  assert.deepEqual(e.brackets.map((b) => b.title), ['Brackets 1', 'Brackets 2']);
});

test('synthetic: hidden slots stay out of the rounds; unknown teams are TBD; destinations come from the page', () => {
  const json = {
    type: 'singleElimination',
    name: 'Playoffs',
    rounds: [
      {
        roundName: { name: 'Quarter-finals', shortName: 'Quarters' },
        slot1: jsonSlot({ a: 'Spirit', b: null, winner: 'Qualified' }),
        slot2: jsonSlot({ a: null, b: null, hidden: true }),
      },
      { roundName: { name: 'Semi-finals' }, slot1: jsonSlot({ a: UNDECIDED, b: jsonTeam(null), hidden: true }) },
      { roundName: { name: 'Grand final' }, slot1: jsonSlot({ a: jsonTeam(null), b: jsonTeam(null), hidden: true }) },
    ],
  };
  const d = parseEventPage(bracketPlaceholder({ json, name: 'Playoffs', body: '' }), '/events/1/x');
  const [s] = d.stages;
  assert.deepEqual(roundsOf(s).map((r) => [r.name, r.tier, r.slots.length]), [['Quarter-finals', '', 1]]);
  assert.equal(s.totals.hidden, 3, 'two whole rounds plus one slot are hidden');
  const [slot] = s.matches;
  assert.deepEqual([slot.id, slot.url, slot.team1, slot.team2, slot.status, slot.source, slot.format, slot.startTime], [null, null, 'Spirit', 'TBD', 'partial', ['json'], undefined, null]);
  assert.deepEqual([slot.winnerGoesTo, slot.loserGoesTo], ['Qualified', 'Eliminated']);
  assert.equal(s.html, '', 'the page rendered nothing');
  assert.deepEqual(eventCoverage(d), { distinctMatches: 1, withId: 0, unlinkedStages: [] });
});

test('synthetic: the sanitizer keeps layout, drops page machinery, turns logos into media slots', () => {
  const json = { type: 'singleElimination', name: 'Playoffs', rounds: [{ roundName: { name: 'Grand final' }, slot1: jsonSlot({ a: 'Aurora', b: 'G2', id: 501 }) }] };
  const body = `<div class="round" style="height: 63px"><script>alert(1)</script><style>.x{}</style><ins data-x="1"></ins><div class="tooltip-con">tip</div><div class="round-header">Grand final</div><a href="/team/1/aurora" class="team-link">Aurora</a>${renderedMatch('Aurora', 'G2')}<img alt="" src="" class="no-src"></div>`;
  const [s] = parseEventPage(bracketPlaceholder({ json, name: 'Playoffs', body: tier('', body) }), '/events/1/x').stages;
  assert.doesNotMatch(s.html, /<script|<style|<ins|tooltip-con|<iframe|slotted-bracket-partner|ads\.example|data-slotted-bracket-json=|no-src/i);
  assert.match(s.html, /style="height: 63px"/, 'inline styles drive the layout');
  assert.match(s.html, /style="top: 0px;"/);
  assert.match(s.html, /<a href="\/team\/1\/aurora" class="team-link natlink">Aurora<\/a>/, 'links are tagged for in-editor routing');
  assert.match(s.html, /class="slotted-bracket-placeholder" style="--bracket-body-height: 230px"/, 'the wrapper keeps its class and css variable');
  assert.deepEqual(attrs(s.html, '.match', 'data-url'), ['/matches/501/aurora-vs-g2-event']);
  assert.match(s.html, /<div class="match bracket-match" data-url="\/matches\/501\/aurora-vs-g2-event">/);
  const $n = cheerio.load(s.html);
  assert.deepEqual(
    $n('span.media-slot')
      .toArray()
      .map((slot) => [$n(slot).attr('class'), $n(slot).attr('data-kind'), $n(slot).attr('data-src'), $n(slot).attr('title')])
      .map((row) => [row[0], row[1], row[2], row[3] ?? undefined]),
    [
      ['media-slot team-image day-only', 'image', 'https://img-cdn.hltv.org/teamlogo/a.png', undefined],
      ['media-slot team-image night-only', 'image', 'https://img-cdn.hltv.org/teamlogo/a-night.png', 'Aurora'],
      ['media-slot team-image', 'image', 'https://img-cdn.hltv.org/teamlogo/b.png', undefined],
    ],
    'one slot per logo, class and title kept; the logo without src and the ad banner are gone',
  );
});

test('synthetic: header, formats, teams, related events and stylesheets', () => {
  const page = `
    <div class="event-hub"><h1 class="event-hub-title">Synthetic Cup</h1></div>
    <div class="event-header-component standard-box"><table class="info"><tbody><tr>
      <td class="eventdate"><span data-unix="1000">Jan 1st</span> - <span data-unix="2000">Jan 2nd 2026</span></td>
      <td class="prizepool text-ellipsis" title="$10,000">$10,000</td>
      <td class="teamsNumber">8</td>
      <td class="location gtSmartphone-only"><div class="flag-align"><img alt="EU" src="/img/static/flag.gif" class="flag" title="EU"><span class="text-ellipsis">Online, Europe</span></div></td>
    </tr></tbody></table></div>
    <table class="formats"><tbody><tr><th class="format-header">Group stage</th><td class="format-data">Swiss Bo3</td></tr><tr><th class="format-header"></th><td class="format-data">ignored</td></tr></tbody></table>
    <div class="teams-attending"><div class="team-box"><div class="team-name"><a href="/team/5/alpha"><span class="text">Alpha</span></a></div><div class="logo-box"><img class="logo" src="/img/static/logo/alpha.png"></div><div class="event-world-rank">#3</div><div class="event-vrs-rank">#4</div></div></div>
    <div class="related-events"><div class="related-event"><a href="/events/21/other"><span class="event-name">Other Cup</span></a></div><div class="related-event"><a href="/results?event=1">results</a></div></div>
    <link rel="stylesheet" href="/vendor/font-awesome/css/font-awesome.min.css">
    <link rel="stylesheet" href="https://resources.hltv.org/hltv-everything.css/abc.css">
    <link rel="stylesheet" href="/x/other.css?v=1">
    <link rel="preload" href="/y.css">`;
  const d = parseEventPage(page, '/events/1/synthetic-cup');
  assert.deepEqual(
    [d.name, d.dateStart, d.dateEnd, d.prize, d.teamsCount, d.location],
    ['Synthetic Cup', 1000, 2000, '$10,000', '8', 'Online, Europe'],
  );
  assert.deepEqual(d.formats, [{ name: 'Group stage', value: 'Swiss Bo3' }]);
  assert.deepEqual(d.teams, [{ id: 5, name: 'Alpha', logo: '/img/static/logo/alpha.png', worldRank: '#3', vrsRank: '#4' }]);
  assert.deepEqual(d.relatedEvents, [{ name: 'Other Cup', url: '/events/21/other' }], 'only links to event pages are related events');
  assert.deepEqual(d.cssUrls, [
    'https://www.hltv.org/vendor/font-awesome/css/font-awesome.min.css',
    'https://resources.hltv.org/hltv-everything.css/abc.css',
    'https://www.hltv.org/x/other.css?v=1',
  ]);
});

function bareDetail(): EventDetail {
  return {
    url: '/events/1/x',
    name: 'x',
    dateStart: null,
    dateEnd: null,
    prize: '',
    teamsCount: '',
    location: '',
    formats: [],
    teams: [],
    brackets: [],
    swiss: [],
    relatedEvents: [],
    bracketHtml: '',
    swissHtml: '',
    cssUrls: [],
    stages: [],
    stageEvents: [],
    coverage: { distinctMatches: 0, withId: 0 },
  };
}

test('synthetic: a page without any stage', () => {
  const d = parseEventPage('<html><body><h1>Nothing here</h1></body></html>', '/events/1/nothing');
  assert.deepEqual(
    [d.stages, d.stageEvents, d.brackets, d.swiss, d.bracketHtml, d.swissHtml, d.coverage, d.name, d.formats, d.teams, d.relatedEvents, d.cssUrls],
    [[], [], [], [], '', '', { distinctMatches: 0, withId: 0 }, 'Nothing here', [], [], [], []],
  );
});

// ---- eventCoverage ----------------------------------------------------------

/** A stage match as the parser builds it: 'TBD' on either side makes it partial / undrawn. */
const rec = (id: number | null, team1 = 'Alpha', team2 = 'Bravo'): StageMatch => {
  const known = [team1, team2].filter((t) => t !== TBD).length;
  return { id, url: id === null ? null : `/matches/${id}/matchup`, team1, team2, score1: null, score2: null, startTime: null, status: known === 2 ? 'decided' : known === 1 ? 'partial' : 'tbd', source: ['json'] };
};
const stageOf = (kind: EventStage['kind'], title: string, matches: StageMatch[], unresolved = 0): EventStage => ({
  kind,
  title,
  section: '',
  html: '',
  matches,
  totals: {
    matches: matches.length,
    withId: matches.filter((m) => m.id !== null).length,
    decided: matches.filter((m) => m.status === 'decided').length,
    partial: matches.filter((m) => m.status === 'partial').length,
    tbd: matches.filter((m) => m.status === 'tbd').length,
    unresolved,
    hidden: 0,
  },
});

test('eventCoverage recomputes from the stages alone', () => {
  const d = bareDetail();
  assert.deepEqual(eventCoverage(d), { distinctMatches: 0, withId: 0, unlinkedStages: [] }, 'no stage, no match');
  // one match the Swiss visual and its Detailed view both list is one record;
  // here the same id sits in two stages and still counts once
  const shared = rec(1);
  const second = rec(2);
  const drawn = rec(null, 'Alpha', TBD);
  const undrawn = rec(null, TBD, TBD);
  d.stages = [stageOf('swiss', 'Group play', [shared, drawn]), stageOf('bracket', 'Playoffs', [rec(1), second, undrawn]), stageOf('bracket', 'Group A', [], 2)];
  // the stored coverage is not consulted: a stale value changes nothing
  d.coverage = { distinctMatches: 99, withId: 99 };
  assert.deepEqual(eventCoverage(d), { distinctMatches: 4, withId: 2, unlinkedStages: ['Group A'] }, '2 ids + 2 id-less pairings; the stage with unpaired rendered matches is named');
  // … while parseEventPage stores what it computed
  const parsed = parseEventPage(bracketPlaceholder({ json: { type: 'singleElimination', name: 'Playoffs', rounds: [{ roundName: { name: 'Grand final' }, slot1: jsonSlot({ a: 'Alpha', b: 'Bravo', id: 7 }) }] }, body: '' }), '/events/1/x');
  assert.deepEqual([parsed.coverage, eventCoverage(parsed)], [
    { distinctMatches: 1, withId: 1 },
    { distinctMatches: 1, withId: 1, unlinkedStages: [] },
  ]);
});
