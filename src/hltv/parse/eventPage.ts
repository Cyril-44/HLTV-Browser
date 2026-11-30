import * as cheerio from 'cheerio';
import {
  BracketMatchup,
  BracketRound,
  BracketSection,
  EventDetail,
  EventStage,
  EventTeam,
  StageEvent,
  StageMatch,
  StageMatchSource,
  SwissColumn,
  SwissStandingBox,
  SwissTeamRow,
} from '../types';

/** A cheerio collection, as the loaders hand them out. */
type Nodes = ReturnType<cheerio.CheerioAPI>;
/** One node of the loaded document (the element type of a collection). */
type DomNode = Nodes extends cheerio.Cheerio<infer T> ? T : never;

const BASE = 'https://www.hltv.org';
/** Team name used wherever the page shows no team. */
const TBD = 'TBD';
/** Bracket JSON keys that are not keyed rounds (`rounds` is the array form, read on its own). */
const BRACKET_META = new Set(['type', 'bracketId', 'name', 'display', 'tierName', 'upperTierName', 'lowerTierName', 'rounds']);
const SWISS_COLUMN_STATES = ['finished', 'active', 'upcoming'] as const;

// Shape of the data-slotted-bracket-json attribute.
interface RawTeam {
  type?: string;
  name?: string | null;
}

interface RawMatch {
  matchId?: number;
  startTime?: number;
  numberOfMaps?: number;
  matchPageURL?: string;
}

interface RawMatchup {
  match?: RawMatch | null;
  score?: { team1Score?: number | null; team2Score?: number | null } | null;
  team1?: RawTeam | null;
  team2?: RawTeam | null;
}

interface RawSlot {
  matchup?: RawMatchup | null;
  hidden?: boolean;
  winnerType?: { description?: string | null } | null;
  loserType?: { description?: string | null } | null;
}

interface RawBracket {
  type?: string;
  name?: string;
  upperTierName?: string;
  lowerTierName?: string;
  rounds?: unknown;
  [key: string]: unknown;
}

/** One JSON round reduced to its slots, in slot1…slotN order. */
interface JsonRound {
  tier: BracketRound['tier'];
  name: string;
  slots: RawSlot[];
}

export function parseEventPage(html: string, url: string): EventDetail {
  const $ = cheerio.load(html);

  const unixSpans = $('.event-header-component [data-unix]').map((_, s) => Number($(s).attr('data-unix'))).get();
  const dateStart = unixSpans.length ? Math.min(...unixSpans) : null;
  const dateEnd = unixSpans.length ? Math.max(...unixSpans) : null;

  const info = $('.event-header-component table.info');
  const prizeTd = info.find('td.prizepool').first();
  const prize = prizeTd.attr('title')?.trim() || prizeTd.text().replace(/\s+/g, ' ').trim();
  const teamsCount = info.find('td.teamsNumber').first().text().trim();
  const location = info.find('td.location').first().text().replace(/\s+/g, ' ').trim();

  const formats: { name: string; value: string }[] = [];
  for (const tr of $('table.formats tr')) {
    const $tr = $(tr);
    const name = $tr.find('.format-header').text().trim();
    const value = $tr.find('.format-data').text().trim();
    if (name) {
      formats.push({ name, value });
    }
  }

  const teams: EventTeam[] = [];
  for (const box of $('.teams-attending .team-box')) {
    const $box = $(box);
    const name = $box.find('.team-name .text').first().text().trim();
    const href = $box.find('.team-name a[href*="/team/"]').attr('href') ?? '';
    const m = /\/team\/(\d+)\//.exec(href);
    teams.push({
      id: m ? Number(m[1]) : null,
      name,
      logo: $box.find('.logo-box img.logo').attr('src') ?? '',
      worldRank: $box.find('.event-world-rank').first().text().trim(),
      vrsRank: $box.find('.event-vrs-rank').first().text().trim(),
    });
  }

  // ---- stages -------------------------------------------------------------
  // A stage is the Swiss visual container or the bracket placeholder itself.
  // Its section is the nearest section header BEFORE it in document order:
  // prevAll() only sees siblings and would miss the ones that are not (the
  // Swiss visual sits two divs below its "Group play" header, and BLAST
  // Rivals nests its two group brackets in a side-by-side wrapper).
  const order = documentOrder($);
  const headers: { at: number; label: string }[] = [];
  $('div.section-header').each((_, h) => {
    const label = headerLabel($(h));
    if (label) {
      headers.push({ at: order.get(h) ?? -1, label });
    }
  });
  const sectionOf = (el: DomNode): string => {
    const at = order.get(el) ?? -1;
    let label = '';
    for (const h of headers) {
      if (h.at >= at) {
        break;
      }
      label = h.label;
    }
    return label;
  };

  const built: { at: number; stage: EventStage }[] = [];
  const collect = (root: Nodes, stage: EventStage): void => {
    const node = root.get(0);
    if (node) {
      built.push({ at: order.get(node) ?? 0, stage });
    }
  };
  $('.swiss-visual-container').each((_, el) => collect($(el), swissStage($, $(el), sectionOf(el))));
  $('[data-slotted-bracket-json]').each((_, el) => collect($(el), bracketStage($, $(el), sectionOf(el))));
  const stages: EventStage[] = built.sort((a, b) => a.at - b.at).map((b) => b.stage);

  // Titles the page itself gives (bracket JSON names) are kept even when the
  // page repeats them; every derived title has to stay apart from the rest.
  const titled = new Set(stages.map((s) => s.title));
  const counters = new Map<string, number>();
  const number = (s: EventStage, base: string): void => {
    for (let n = (counters.get(base) ?? 0) + 1; ; n++) {
      if (!titled.has(`${base} ${n}`)) {
        counters.set(base, n);
        s.title = `${base} ${n}`;
        titled.add(s.title);
        break;
      }
    }
  };
  // a bracket without any name of its own gets its section plus a counter
  for (const s of stages) {
    if (!s.title) {
      number(s, s.section || 'Bracket');
    }
  }
  // A Swiss stage is named after its section, so two of them under one header
  // ("Group Stage" over two groups) would share a title: each takes the name
  // its Detailed view table gives the group, a numbered one without a table.
  const shared = new Map<string, number>();
  for (const s of stages) {
    shared.set(s.title, (shared.get(s.title) ?? 0) + 1);
  }
  for (const s of stages) {
    const group = text(s.groupName);
    if (s.kind !== 'swiss' || (shared.get(s.title) ?? 0) < 2) {
      continue;
    }
    if (group && !titled.has(group)) {
      s.title = group;
      titled.add(group);
    } else {
      number(s, s.title);
    }
  }

  // brackets / swiss / bracketHtml / swissHtml are views of the stages, so
  // the text fallback and the native DOM can never disagree with them
  const brackets: BracketSection[] = stages
    .filter((s) => s.kind === 'bracket')
    .map((s) => ({
      title: s.title,
      rounds: (s.rounds ?? []).map((r) => ({ name: r.name, matchups: r.slots.map(bracketMatchup) })),
    }));
  // a simulated stage lists no matchups: its pairings are the simulator's
  // draw, no match exists
  const swissStages = stages.filter((s) => s.kind === 'swiss' && !s.simulated);
  const swiss: { title: string; matchups: string[] }[] = [];
  for (const s of swissStages) {
    // unannounced pairings ("TBD vs TBD") are left out of the text lines — a
    // wall of them carries no information
    const lines = (list: StageMatch[]): string[] =>
      list
        .filter((m) => m.status === 'decided')
        .map((m) => `${m.team1} vs ${m.team2}${m.score1 !== null && m.score2 !== null ? ` ${m.score1} - ${m.score2}` : ''}`);
    // several Swiss stages repeat the column titles ("0:0"…): the stage's
    // own name keeps them apart
    const columnTitle = (c: SwissColumn): string => (swissStages.length > 1 ? `${s.title} · ${c.title}` : c.title);
    const columns = s.columns ?? [];
    if (columns.length) {
      for (const c of columns) {
        swiss.push({ title: columnTitle(c), matchups: lines(c.matches) });
      }
    } else {
      swiss.push({ title: s.title, matchups: lines(s.matches) });
    }
  }
  const joinHtml = (kind: EventStage['kind']): string =>
    stages
      .filter((s) => s.kind === kind)
      .map((s) => s.html)
      .join('\n');

  // the stylesheet hrefs are site-relative ("/vendor/font-awesome…") as often
  // as absolute — they are fetched as URLs, so hand them out absolute
  const cssUrls = $('link[rel="stylesheet"]')
    .map((_, l) => absoluteUrl($(l).attr('href')))
    .get()
    .filter((h) => /\.css(\?|$)/.test(h));

  const relatedEvents: { name: string; url: string }[] = [];
  for (const a of $('.related-event a[href*="/events/"], .related-events a[href*="/events/"]')) {
    const $a = $(a);
    const href = $a.attr('href') ?? '';
    if (/\/events\/\d+(\/|$)/.test(href)) {
      relatedEvents.push({ name: $a.text().replace(/\s+/g, ' ').trim(), url: href });
    }
  }

  // "Grouped events": the carousel of a staged event's sibling stage events.
  // Its caption is short ("Stage 1", "LAN Finals"); the linked event's full
  // name sits on the logo's title.
  const selfId =
    eventIdIn(url) ?? eventIdIn($('.event-hub-link.active').attr('href') ?? '') ?? eventIdIn($('link[rel="canonical"]').attr('href') ?? '');
  const stageEvents: StageEvent[] = [];
  const seenEvents = new Set<number>();
  $('.linked-events-container-slider a.linked-event[href*="/events/"]').each((_, a) => {
    const $a = $(a);
    const href = $a.attr('href') ?? '';
    const eventId = eventIdIn(href);
    if (eventId !== null && seenEvents.has(eventId)) {
      return;
    }
    if (eventId !== null) {
      seenEvents.add(eventId);
    }
    const times = $a
      .find('[data-unix]')
      .map((__, s) => Number($(s).attr('data-unix')))
      .get()
      .filter((t) => Number.isFinite(t));
    const ev: StageEvent = {
      name: text($a.find('.linked-event-logo').first().attr('title')) || text($a.find('.linked-event-title').first().text()),
      eventId,
      url: href,
      label: text($a.find('.linked-event-title').first().text()),
      dateStart: times.length ? Math.min(...times) : null,
      dateEnd: times.length ? Math.max(...times) : null,
    };
    if (eventId !== null && eventId === selfId) {
      ev.active = true;
    }
    stageEvents.push(ev);
  });

  const detail: EventDetail = {
    url,
    name: $('.event-hub-title').first().text().trim() || $('h1').first().text().trim(),
    dateStart,
    dateEnd,
    prize,
    teamsCount,
    location,
    formats,
    teams,
    brackets,
    swiss,
    relatedEvents,
    bracketHtml: joinHtml('bracket'),
    swissHtml: joinHtml('swiss'),
    cssUrls,
    stages,
    stageEvents,
    coverage: { distinctMatches: 0, withId: 0 },
  };
  const coverage = eventCoverage(detail);
  detail.coverage = { distinctMatches: coverage.distinctMatches, withId: coverage.withId };
  return detail;
}

/**
 * Recompute the page's match coverage from the stages. distinctMatches counts
 * every match once — identified ones by id (a match the Swiss visual and its
 * Detailed view both list is one), the id-less pairings one record each,
 * undecided Swiss pairings and undrawn bracket slots included. unlinkedStages
 * names the stages holding rendered bracket matches no JSON slot claimed.
 */
export function eventCoverage(d: EventDetail): { distinctMatches: number; withId: number; unlinkedStages: string[] } {
  const ids = new Set<number>();
  let idless = 0;
  for (const stage of d.stages) {
    for (const m of stage.matches) {
      if (typeof m.id === 'number') {
        ids.add(m.id);
      } else {
        idless++;
      }
    }
  }
  return {
    distinctMatches: ids.size + idless,
    withId: ids.size,
    unlinkedStages: d.stages.filter((s) => s.totals.unresolved > 0).map((s) => s.title),
  };
}

// ---- Swiss -----------------------------------------------------------------

function swissStage($: cheerio.CheerioAPI, root: Nodes, section: string): EventStage {
  const byId = new Map<number, StageMatch>();
  const matches: StageMatch[] = [];
  const columns: SwissColumn[] = [];

  // One column per Swiss round. The page titles every record box inside a
  // column separately (round 2 opens with "1:0" and goes on with "0:1"), so
  // the column takes its first box's title and each matchup its own box.
  const columnOf = new Map<DomNode, SwissColumn>();
  root.find('.swiss-visual-column').each((_, col) => {
    const $col = $(col);
    const column: SwissColumn = { title: text($col.find('.swiss-visual-matchups-title').first().text()), matches: [] };
    const state = SWISS_COLUMN_STATES.find((s) => $col.hasClass(s));
    if (state) {
      column.state = state;
    }
    columns.push(column);
    columnOf.set(col, column);

    // Round 4 and 5 columns open with a box of the teams already through and
    // close with one of the teams already out — teams, not matchups: one
    // title per final record ("3:1", "3:2"), each followed by its own team
    // row, "?" until the round is played.
    const standings: SwissStandingBox[] = [];
    $col.children('.swiss-visual-matchups-wrapper').each((__, box) => {
      const $box = $(box);
      const kind: SwissStandingBox['kind'] | null = $box.hasClass('swiss-visual-matchups-advanced')
        ? 'advanced'
        : $box.hasClass('swiss-visual-matchups-eliminated')
          ? 'eliminated'
          : null;
      if (!kind) {
        return;
      }
      const titles = $box
        .children('.swiss-visual-matchups-title')
        .map((___, t) => text($(t).text()))
        .get();
      // cheerio's map() flattens arrays: the team rows are collected per wrapper
      const rows = $box
        .children('.swiss-matchups-team-wrapper')
        .toArray()
        .map((row) =>
          $(row)
            .children('.swiss-visual-team')
            .map((____, team) => knownName($(team).find('img[title]').first().attr('title')))
            .get(),
        );
      standings.push({ kind, records: titles.map((record, i) => ({ record, teams: rows[i] ?? [] })) });
    });
    if (standings.length) {
      column.standings = standings;
    }
  });

  // Matchups carry no links, only data-match-details-popup-json with the match
  // id (absent while no match page exists). Team names live on the logo img's
  // title, and the logos come in day/night PAIRS sharing one title — hence
  // one name per .swiss-visual-team container.
  const visual: StageMatch[] = [];
  root.find('.swiss-visual-matchup').each((_, mu) => {
    const $mu = $(mu);
    const names = $mu
      .children('.swiss-visual-team')
      .map((__, team) => knownName($(team).find('img[title]').first().attr('title')))
      .get();
    const id = popupMatchId($mu.attr('data-match-details-popup-json'));
    let match = id === null ? undefined : byId.get(id);
    if (!match) {
      match = stageMatch(id, id === null ? null : matchUrl(id), names[0] ?? TBD, names[1] ?? TBD, ['visual']);
      if (id !== null) {
        byId.set(id, match);
      }
      matches.push(match);
    }
    const record = text($mu.closest('.swiss-visual-matchups-wrapper').find('.swiss-visual-matchups-title').first().text());
    if (record && !match.record) {
      match.record = record;
    }
    visual.push(match);
    const colEl = $mu.closest('.swiss-visual-column').get(0);
    const column = colEl ? columnOf.get(colEl) : undefined;
    if (column) {
      column.matches.push(match);
    }
  });

  // The "Detailed view" table of the same group: standings plus, per team,
  // its matches with links, times and scores. The visual has ids only, so
  // this is where urls and scores come from — and the only place some matches
  // exist at all (CCT 2026 Europe Series 15 lists three there that the visual
  // has no id for).
  const teams: SwissTeamRow[] = [];
  let groupName: string | undefined;
  for (const table of detailedTables(root)) {
    groupName = groupName || text(table.find('td.group-name').first().text()) || undefined;
    const rows = table
      .find('tbody > tr')
      .filter((_, tr) => $(tr).find('.top-row').length > 0)
      .toArray();
    // qualification line: the last advancing row carries "up-marker", every
    // row under the line "below-marker"
    const upAt = rows.findIndex((tr) => $(tr).hasClass('up-marker'));
    const belowAt = rows.findIndex((tr) => $(tr).hasClass('below-marker'));
    rows.forEach((tr, i) => {
      const $tr = $(tr);
      const $top = $tr.find('.top-row').first();
      const $team = $top.find('.team').first();
      const teamLink = $team.find('a[href^="/team/"]').first();
      const row: SwissTeamRow = {
        team: text(teamLink.text()) || text($team.find('.text-ellipsis').last().text()) || knownName($team.find('img[title]').first().attr('title')),
        teamId: idIn(/\/team\/(\d+)\//, teamLink.attr('href')),
        vrsRank: text($top.find('.vrs-rank').first().text()) || null,
        matches: toInt($top.find('.cell-width-m').first().text()),
        roundsWon: toInt($top.find('.cell-width-rw').first().text()),
        roundsLost: toInt($top.find('.cell-width-rl').first().text()),
        roundDiff: toInt($top.find('.cell-width-rd').first().text()),
        record: text($top.find('.cell-width-record').first().text()),
        matchesList: [],
      };
      const advances = upAt >= 0 && i <= upAt ? true : belowAt >= 0 && i >= belowAt ? false : undefined;
      if (advances !== undefined) {
        row.advances = advances;
      }
      // every bottom row is written from the row team's side: it is team-1,
      // the opponent team-2
      const listed = new Set<number>();
      $tr.find('.bottom-row-container').first().find('a.bottom-row[href*="/matches/"]').each((__, a) => {
        const $a = $(a);
        const href = $a.attr('href') ?? '';
        const id = idIn(/\/matches\/(\d+)\//, href);
        if (id === null || listed.has(id)) {
          return;
        }
        listed.add(id);
        const t1 = text($a.find('.group-team.team-1').first().text()) || row.team;
        const t2 = text($a.find('.group-team.team-2').first().text());
        const score = detailedScore($a);
        const startTime = toInt($a.find('[data-unix]').first().attr('data-unix'));
        const format = text($a.find('.group-right').first().text());
        let match = byId.get(id);
        if (!match) {
          // both teams' rows list a match in their own order; the page's own
          // link is the only order that depends on neither row
          const [team1, team2] = slugOrder(href, knownName(t1), knownName(t2));
          match = stageMatch(id, href, team1, team2, ['detailed']);
          if (score) {
            [match.score1, match.score2] = score;
          }
          byId.set(id, match);
          matches.push(match);
        } else {
          match.url = href;
          addSource(match, 'detailed');
          if (score && match.score1 === null) {
            if (t1 === match.team1 && t2 === match.team2) {
              [match.score1, match.score2] = score;
            } else if (t1 === match.team2 && t2 === match.team1) {
              [match.score2, match.score1] = score;
            }
          }
        }
        if (match.startTime === null && startTime !== null) {
          match.startTime = startTime;
        }
        if (!match.format && format) {
          match.format = format;
        }
        row.matchesList.push(match);
      });
      teams.push(row);
    });
  }

  const stage: EventStage = {
    kind: 'swiss',
    title: section || 'Swiss stage',
    section,
    html: '',
    matches,
    totals: stageTotals(matches, 0, 0),
  };
  if (columns.length) {
    stage.columns = columns;
  }
  if (teams.length) {
    stage.teams = teams;
  }
  if (groupName) {
    stage.groupName = groupName;
  }
  // the simulator view of a stage that has not started: real teams, "?" for
  // everything past the first round, and not one match id anywhere
  if (visual.length && !byId.size) {
    stage.simulated = true;
  }

  // the native block is clickable through data-url: take it from the merged
  // record, so a match the table links carries its real url
  const clone = root.clone();
  clone.find('.swiss-visual-matchup').each((i, mu) => {
    const link = visual[i]?.url;
    if (link) {
      $(mu).attr('data-url', link).addClass('bracket-match');
    }
  });
  stage.html = sanitizeStageDom($, clone);
  return stage;
}

/** The Detailed view tables that belong to a Swiss container: those of its own group; a lone table next to a lone container otherwise. */
function detailedTables(root: Nodes): Nodes[] {
  const group = root.closest('.group');
  const own = (group.length ? group : root).find('.group-details-class-id');
  if (own.length) {
    return [own];
  }
  const scope = root.closest('.event-groups-container');
  const tables = scope.find('.group-details-class-id');
  return tables.length === 1 && scope.find('.swiss-visual-container').length === 1 ? [tables] : [];
}

/**
 * Series score of a Detailed view row, in the row's own order (the row team
 * is team-1). A finished row prints `.score-left` / `.score-right`: for Bo3+
 * the format cell says "bo3" and the numbers are maps won; for a single map
 * it names the map ("mrg") and they are that map's rounds — 1 - 0 for the
 * `.score-won` side then. A live row prints "5(1) - 2(0)" (rounds, maps won
 * in brackets) per side; an upcoming row prints the start time where the
 * score goes.
 */
function detailedScore($a: Nodes): [number, number] | null {
  const $divider = $a.find('.group-teams-divider').first();
  const $left = $divider.find('.score-left').first();
  const $right = $divider.find('.score-right').first();
  if (!$left.length || !$right.length) {
    return null;
  }
  const maps: [number | null, number | null] = [
    toInt($left.find('[data-livescore-maps-won-for]').first().text()),
    toInt($right.find('[data-livescore-maps-won-for]').first().text()),
  ];
  if (maps[0] !== null && maps[1] !== null) {
    return [maps[0], maps[1]];
  }
  const shown: [number | null, number | null] = [toInt($left.text()), toInt($right.text())];
  if (shown[0] === null || shown[1] === null) {
    return null;
  }
  const format = text($a.find('.group-right').first().text());
  if (/^bo\d+$/i.test(format) || format === 'def') {
    return [shown[0], shown[1]];
  }
  return $left.hasClass('score-won') ? [1, 0] : [0, 1];
}

// ---- brackets --------------------------------------------------------------

function bracketStage($: cheerio.CheerioAPI, root: Nodes, section: string): EventStage {
  let json: RawBracket | null = null;
  try {
    json = JSON.parse(root.attr('data-slotted-bracket-json') ?? '') as RawBracket;
  } catch {
    // unparsable: the stage is whatever the page rendered
  }

  const rounds: BracketRound[] = [];
  const matches: StageMatch[] = [];
  let hidden = 0;
  for (const r of json ? bracketRounds(json) : []) {
    const round: BracketRound = { name: r.name, tier: r.tier, slots: [] };
    for (const slot of r.slots) {
      // hidden slots are byes (BLAST Open's two quarter-finals its group
      // winners skip) and rounds the format never plays (a BLAST group has
      // no grand final): the page does not render them
      if (slot.hidden === true) {
        hidden++;
        continue;
      }
      const match = slotMatch(slot);
      round.slots.push(match);
      matches.push(match);
    }
    if (round.slots.length) {
      rounds.push(round);
    }
  }

  const link = linkRendered($, root, json, rounds);
  // a placeholder without rendered matchups (playoffs not drawn yet) is an
  // empty gray strip: nothing to show
  const clone = root.clone();
  clone.find('.match').each((i, el) => {
    const url = link.urls[i];
    if (url) {
      $(el).attr('data-url', url).addClass('bracket-match');
    }
  });
  const html = root.find('.match, .team-name').length ? sanitizeStageDom($, clone) : '';

  const stage: EventStage = {
    kind: 'bracket',
    title: text(json?.name) || text(root.find('.slotted-bracket-header .name').first().text()),
    section,
    html,
    matches,
    totals: stageTotals(matches, link.unresolved, hidden),
  };
  if (rounds.length) {
    stage.rounds = rounds;
  }
  if (json?.type) {
    stage.bracketType = json.type;
  }
  if (json?.upperTierName) {
    stage.upperTierName = json.upperTierName;
  }
  if (json?.lowerTierName) {
    stage.lowerTierName = json.lowerTierName;
  }
  return stage;
}

/** Rounds of a bracket JSON in page order: single elimination ships them as an array; double elimination keys them upperRound1… / lowerRound1… and ends with consolidationFinal / grandFinal. */
function bracketRounds(json: RawBracket): JsonRound[] {
  const out: JsonRound[] = [];
  const add = (tier: BracketRound['tier'], raw: unknown): void => {
    if (Array.isArray(raw)) {
      raw.forEach((item) => add(tier, item));
      return;
    }
    if (!raw || typeof raw !== 'object') {
      return;
    }
    const obj = raw as Record<string, unknown>;
    const roundName = obj.roundName as { name?: string; shortName?: string } | null | undefined;
    const slots = Object.keys(obj)
      .filter((k) => /^slot\d+$/.test(k))
      .sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)))
      .map((k) => obj[k])
      .filter((s): s is RawSlot => Boolean(s) && typeof s === 'object');
    if (!roundName && !slots.length) {
      return;
    }
    out.push({ tier, name: text(roundName?.name) || text(roundName?.shortName), slots });
  };
  if (Array.isArray(json.rounds)) {
    json.rounds.forEach((r) => add('', r));
  }
  for (const [key, value] of Object.entries(json)) {
    if (!BRACKET_META.has(key)) {
      add(/^upper/.test(key) ? 'upper' : /^lower/.test(key) ? 'lower' : '', value);
    }
  }
  return out;
}

function slotMatch(slot: RawSlot): StageMatch {
  const matchup = slot.matchup;
  const match = matchup?.match ?? null;
  const id = positiveInt(match?.matchId) ?? idIn(/\/matches\/(\d+)\//, match?.matchPageURL);
  const m = stageMatch(id, match?.matchPageURL || (id === null ? null : matchUrl(id)), slotTeam(matchup?.team1), slotTeam(matchup?.team2), ['json']);
  const score1 = matchup?.score?.team1Score;
  const score2 = matchup?.score?.team2Score;
  if (typeof score1 === 'number' && typeof score2 === 'number') {
    m.score1 = score1;
    m.score2 = score2;
  }
  if (typeof match?.startTime === 'number') {
    m.startTime = match.startTime;
  }
  if (typeof match?.numberOfMaps === 'number' && match.numberOfMaps > 0) {
    m.format = `bo${match.numberOfMaps}`;
  }
  const winnerGoesTo = text(slot.winnerType?.description);
  const loserGoesTo = text(slot.loserType?.description);
  if (winnerGoesTo) {
    m.winnerGoesTo = winnerGoesTo;
  }
  if (loserGoesTo) {
    m.loserGoesTo = loserGoesTo;
  }
  return m;
}

/** "known" names a team; "text" (a description) and "oneOf" (candidates) are the page's own TBDs — it renders both as a "TBD" row. */
function slotTeam(team: RawTeam | null | undefined): string {
  const type = team?.type?.toLowerCase();
  if (type === 'known' || (!type && team?.name)) {
    return knownName(team?.name);
  }
  return TBD;
}

interface RenderedMatch {
  index: number;
  names: string[];
  slotIndex: number;
}

/**
 * Pair every rendered `.match` of a bracket with the JSON slot the site drew
 * it from and return, per rendered match in document order, the url it may
 * link to.
 *
 * The site renders a round as `.round > .slots > .slot-wrapper > .match`, in
 * JSON order and without the hidden slots, so POSITION is the key: a rendered
 * round is the JSON round of its tier and header text, and its n-th match is
 * that round's n-th visible slot. Team names only vet the pairing — a match
 * whose names contradict its position is re-sought by name inside the same
 * round, and one left without a slot gets no link at all rather than a
 * guessed one: pairing by names alone sent both Aurora-G2 meetings of a BLAST
 * group to the same match page.
 */
function linkRendered($: cheerio.CheerioAPI, root: Nodes, json: RawBracket | null, rounds: BracketRound[]): { urls: (string | null)[]; unresolved: number } {
  const urls: (string | null)[] = [];
  if (!root.find('.match').length) {
    return { urls, unresolved: 0 };
  }
  // rendered rounds in document order, keyed by their .round element (null
  // for a match the site placed outside any round)
  const groups = new Map<DomNode | null, RenderedMatch[]>();
  root.find('.match').each((i, el) => {
    const $wrapper = $(el).closest('.slot-wrapper');
    const names = $(el)
      .children('.team')
      .map((__, team) => knownName(text($(team).find('.team-name').first().text()) || $(team).find('[title]').first().attr('title')))
      .get();
    const key = $(el).closest('.round').get(0) ?? null;
    const list = groups.get(key) ?? [];
    list.push({ index: i, names, slotIndex: $wrapper.length ? $wrapper.index() : list.length });
    groups.set(key, list);
    urls.push(null);
  });

  const claimed = new Set<StageMatch>();
  const takenRounds = new Set<BracketRound>();
  const doubleElim = Boolean(json?.upperTierName || json?.lowerTierName);
  const tiers: DomNode[] = root.find('.slotted-bracket-tier').toArray();
  let unresolved = 0;
  for (const [roundEl, list] of groups) {
    const $round = roundEl ? $(roundEl) : null;
    const header = $round ? text($round.find('.round-header').first().text()) : '';
    const wrapperCount = $round ? $round.find('.slot-wrapper').length : list.length;
    const tierEl = roundEl ? $(roundEl).closest('.slotted-bracket-tier').get(0) : undefined;
    const tierIndex = tierEl ? tiers.indexOf(tierEl) : 0;
    // a double-elimination bracket renders one tier per `.slotted-bracket-tier`
    // (upper first); its unaffiliated rounds may sit in either
    const tier: BracketRound['tier'] = doubleElim ? (tierIndex === 0 ? 'upper' : tierIndex === 1 ? 'lower' : '') : '';
    const pool = rounds.filter((r) => !takenRounds.has(r) && (r.tier === tier || (doubleElim && r.tier === '')));
    const round = roundEl
      ? pool.find((r) => r.name === header && r.slots.length === wrapperCount) ??
        (header ? pool.find((r) => r.name === header) : undefined) ??
        pool.find((r) => r.slots.length === wrapperCount) ??
        pool.find((r) => r.tier === tier)
      : undefined;
    if (round) {
      takenRounds.add(round);
    }
    for (const m of list) {
      let slot: StageMatch | undefined;
      const byPosition = round?.slots[m.slotIndex];
      if (byPosition && !claimed.has(byPosition) && agrees(m.names, byPosition)) {
        slot = byPosition;
      } else if (round) {
        slot = round.slots.find((s) => !claimed.has(s) && sameTeams(m.names, s));
      }
      if (!slot) {
        // no JSON round lines up, or the names contradict the one that does:
        // a team pair that occurs once in the whole bracket still identifies
        // its slot, a pair that occurs twice leaves the match unlinked
        const found = rounds.flatMap((r) => r.slots).filter((s) => !claimed.has(s) && sameTeams(m.names, s));
        if (found.length === 1) {
          slot = found[0];
        }
      }
      if (!slot) {
        unresolved++;
        continue;
      }
      claimed.add(slot);
      addSource(slot, 'rendered');
      urls[m.index] = slot.url;
    }
  }
  return { urls, unresolved };
}

// ---- shared helpers --------------------------------------------------------

function stageMatch(id: number | null, url: string | null, team1: string, team2: string, source: StageMatchSource[]): StageMatch {
  return { id, url, team1, team2, score1: null, score2: null, startTime: null, status: statusOf(team1, team2), source };
}

function statusOf(team1: string, team2: string): StageMatch['status'] {
  if (team1 !== TBD && team2 !== TBD) {
    return 'decided';
  }
  return team1 !== TBD || team2 !== TBD ? 'partial' : 'tbd';
}

function addSource(match: StageMatch, source: StageMatchSource): void {
  if (!match.source.includes(source)) {
    match.source.push(source);
  }
}

function stageTotals(matches: StageMatch[], unresolved: number, hidden: number): EventStage['totals'] {
  const totals = { matches: matches.length, withId: 0, decided: 0, partial: 0, tbd: 0, unresolved, hidden };
  for (const m of matches) {
    if (m.id !== null) {
      totals.withId++;
    }
    totals[m.status]++;
  }
  return totals;
}

/** Legacy text view of one stage match. */
function bracketMatchup(m: StageMatch): BracketMatchup {
  return { label: '', matchUrl: m.url, startTime: m.startTime, team1: m.team1, team2: m.team2, score1: m.score1, score2: m.score2 };
}

/** A rendered match agrees with a slot when every team it shows is one of the slot's — a "TBD" it shows matches anything. */
function agrees(rendered: string[], slot: StageMatch): boolean {
  return rendered.filter((n) => n !== TBD).every((n) => knownTeams(slot).includes(n));
}

function sameTeams(rendered: string[], slot: StageMatch): boolean {
  const shown = rendered.filter((n) => n !== TBD);
  const json = knownTeams(slot);
  return shown.length > 0 && shown.length === json.length && shown.every((n) => json.includes(n));
}

function knownTeams(slot: StageMatch): string[] {
  return [slot.team1, slot.team2].filter((n) => n !== TBD);
}

/**
 * Sanitize a rendered stage (bracket / Swiss visual) for native webview
 * display. Unlike the news sanitizer we KEEP inline styles — the bracket
 * layout (tier heights, round offsets) is driven by them. Team logos become
 * opt-in media slots (original classes kept so site sizing applies) and links
 * are tagged for in-editor routing.
 */
function sanitizeStageDom($: cheerio.CheerioAPI, root: Nodes): string {
  // the height-listener iframe and the partner (ad) placement are page
  // machinery, not part of the stage
  root.find('script, style, ins, .tooltip-con, iframe, .slotted-bracket-partner').remove();
  root.removeAttr('data-slotted-bracket-json');
  root.find('img').each((_, img) => {
    const $img = $(img);
    const raw = $img.attr('src') ?? '';
    if (!raw) {
      $img.remove();
      return;
    }
    const srcUrl = raw.startsWith('/') ? `${BASE}${raw}` : raw;
    const keptClass = ($img.attr('class') ?? '').replace(/["'<>]/g, '');
    // keep the title: swiss team names live on the logo img's title attr and
    // the hover tooltip reads them from the slot
    const title = ($img.attr('title') ?? '').replace(/["<>]/g, '');
    const titleAttr = title ? ` title="${title}"` : '';
    const slot = $(
      `<span class="media-slot ${keptClass}"${titleAttr} data-kind="image" data-src="${srcUrl.replace(/"/g, '&quot;')}"></span>`,
    );
    $img.replaceWith(slot);
  });
  root.find('a').each((_, a) => {
    $(a).addClass('natlink');
  });
  // outer html of the wrapper itself — its class/inline style drive layout
  return $('<div></div>').append(root).html() ?? '';
}

function documentOrder($: cheerio.CheerioAPI): WeakMap<DomNode, number> {
  const order = new WeakMap<DomNode, number>();
  $('*').each((i, el) => {
    order.set(el, i);
  });
  return order;
}

/** The header's own label: its text and span children, up to the toggle controls that follow them ("Group play" + Detailed view / Pick'Em / Simulator). */
function headerLabel($header: Nodes): string {
  const $label = $header.clone();
  $label.children().not('span').remove();
  return text($label.text());
}

function text(s: unknown): string {
  return typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '';
}

/** The page's "?" placeholder and empty titles read as TBD, like the bracket slots do. */
function knownName(name: string | null | undefined): string {
  const t = text(name);
  return !t || t === '?' || t.toLowerCase() === 'tbd' ? TBD : t;
}

function idIn(re: RegExp, s: string | null | undefined): number | null {
  const m = re.exec(s ?? '');
  return m ? Number(m[1]) : null;
}

function positiveInt(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

function toInt(s: string | null | undefined): number | null {
  const t = text(s);
  return /^-?\d+$/.test(t) ? Number(t) : null;
}

/** Link of a match the page only names by id — the detail page is keyed on the id, the slug is irrelevant to it. */
function matchUrl(id: number): string {
  return `/matches/${id}/matchup`;
}

function eventIdIn(s: string | null | undefined): number | null {
  return idIn(/\/events\/(\d+)/, s);
}

function popupMatchId(raw: string | null | undefined): number | null {
  if (!raw) {
    return null;
  }
  try {
    const ref = (JSON.parse(raw) as { ref?: { matchId?: { matchId?: unknown } } }).ref;
    return positiveInt(ref?.matchId?.matchId);
  } catch {
    return null;
  }
}

/** Both teams' Detailed view rows list a match in their own order; the page's link slug ("…/a-vs-b-event") is the order that depends on neither row. */
function slugOrder(href: string, a: string, b: string): [string, string] {
  const slug = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const link = /^\/matches\/\d+\/([^/?#]+)/.exec(href.toLowerCase())?.[1] ?? '';
  const sa = slug(a);
  const sb = slug(b);
  if (sa && sb && link.startsWith(`${sa}-vs-${sb}`)) {
    return [a, b];
  }
  return sa && sb && link.startsWith(`${sb}-vs-${sa}`) ? [b, a] : [a, b];
}

function absoluteUrl(href: string | null | undefined): string {
  const h = text(href);
  if (!h) {
    return '';
  }
  return /^[a-z]+:\/\//i.test(h) ? h : `${BASE}${h.startsWith('/') ? '' : '/'}${h}`;
}
