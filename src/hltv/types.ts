export interface TeamRef {
  id: number | null;
  name: string;
  logo?: string;
}

export interface EventRef {
  id: number | null;
  name: string;
}

export interface LiveScore {
  /** current map round score per team id */
  current: { [teamId: number]: number };
  /** maps won per team id */
  mapsWon: { [teamId: number]: number };
  maps: { name: string; ordinal: number; scores: { [teamId: number]: number }; over: boolean }[];
  updatedAt: number;
}

export interface Match {
  id: number;
  url: string;
  team1: TeamRef;
  team2: TeamRef;
  event: EventRef;
  startTime: number | null; // epoch ms
  format: string; // "bo3" | "bo1" ...
  stars: number;
  live: boolean;
  lan: boolean;
  region?: string;
  stage?: string;
  liveScore?: LiveScore;
}

export interface ResultMatch {
  id: number;
  url: string;
  team1: TeamRef;
  team2: TeamRef;
  score1: string;
  score2: string;
  event: EventRef;
  startTime: number | null; // epoch ms — per-row data-zonedgrouping-entry-unix
  format: string;
  /** The map a BO1 was played on (full name, e.g. "Inferno"); a BO1 row carries it instead of "bo1". */
  map?: string;
  stars: number;
}

export interface EventSummary {
  id: number;
  url: string;
  name: string;
  dateText: string;
  dateStart: number | null; // epoch ms
  prize: string;
  teamsCount: string;
  location: string;
  type: string;
  big: boolean;
  ongoing: boolean;
}

export interface EventTeam {
  id: number | null;
  name: string;
  logo: string;
  worldRank: string;
  vrsRank: string;
}

export interface BracketMatchup {
  label: string;
  matchUrl: string | null;
  startTime: number | null;
  team1: string;
  team2: string;
  score1: number | null;
  score2: number | null;
}

export interface BracketSection {
  title: string;
  rounds: { name: string; matchups: BracketMatchup[] }[];
}

/** Where a StageMatch was read from: the Swiss visual / its "Detailed view"
 *  table, the bracket JSON / the DOM the site rendered from it. */
export type StageMatchSource = 'visual' | 'detailed' | 'json' | 'rendered';

/**
 * One matchup of a stage. Its identity is the HLTV match id — never the team
 * names: the same pair meets twice inside one double-elimination bracket
 * (BLAST Open Porto, Group A: Aurora-G2 in the opening round and again in
 * the lower final).
 */
export interface StageMatch {
  /** null while the page shows the pairing without a match page (undecided
   *  Swiss pairings, bracket slots not drawn yet) */
  id: number | null;
  /** the page's own link when it prints one, else /matches/<id>/matchup; null without an id */
  url: string | null;
  /** 'TBD' wherever the page shows no team (its "?" placeholder in the Swiss visual included) */
  team1: string;
  team2: string;
  /** maps won per side; null when the page shows no series score */
  score1: number | null;
  score2: number | null;
  startTime: number | null; // epoch ms
  /** decided = both teams known · partial = one team known · tbd = neither */
  status: 'decided' | 'partial' | 'tbd';
  source: StageMatchSource[];
  /** Swiss: record box the matchup is displayed in ("2:1") */
  record?: string;
  /** `bo<n>`, or — for a single-map Detailed view row — the map code ("mrg") or "def" for a defaulted map */
  format?: string;
  /** bracket: where the page sends the slot's winner / loser in this format
   *  ("Proceeds to semi-finals", "Proceeds to stage 2", "Qualified", "Event
   *  winner" / "Moves to lower bracket", "Eliminated") */
  winnerGoesTo?: string;
  loserGoesTo?: string;
}

/**
 * A box of a Swiss column that lists teams, not matchups: the teams already
 * through ("swiss-visual-matchups-advanced") or already out
 * ("swiss-visual-matchups-eliminated") when the round is reached. PGL Major
 * Stage 1's round 4 opens with 3:0 FlyQuest / Ninjas in Pyjamas and closes
 * with 0:3 DENDELE / BC.Game.
 */
export interface SwissStandingBox {
  kind: 'advanced' | 'eliminated';
  /** One entry per record title the box prints ("3:1", "3:2"), each with the
   *  teams holding it, in page order; the teams read 'TBD' ("?" on the page)
   *  until the round is played. */
  records: { record: string; teams: string[] }[];
}

/** One `.swiss-visual-column`, i.e. one Swiss round. The page titles every
 *  record box inside a column separately, so each match carries its own
 *  `record` and the column itself is only known by its first box. */
export interface SwissColumn {
  /** The first record box's title: the column carries no header of
   *  its own — round 2 opens with "1:0" and goes on with "0:1", round 4 opens
   *  with the advanced box's "3:0". */
  title: string;
  /** the column's own state class on the page */
  state?: 'finished' | 'active' | 'upcoming';
  matches: StageMatch[];
  /** The column's advanced / eliminated boxes in page order; absent while the
   *  column holds matchups only (every column before round 4). */
  standings?: SwissStandingBox[];
}

/** One team row of the Swiss "Detailed view" table. */
export interface SwissTeamRow {
  team: string;
  teamId: number | null;
  vrsRank: string | null;
  matches: number | null;
  roundsWon: number | null;
  roundsLost: number | null;
  roundDiff: number | null;
  /** the table's win - loss record, "3 - 1" */
  record: string;
  /**
   * Qualification line the table draws: true up to and including the row
   * carrying "up-marker", false from the first "below-marker" row. Absent
   * when the table draws no line or the row sits between the two markers.
   */
  advances?: boolean;
  /** this team's expandable match list — the same records the stage's matches refer to */
  matchesList: StageMatch[];
}

export interface BracketRound {
  /** the JSON roundName ("Upper final", "Tiebreaker") */
  name: string;
  tier: 'upper' | 'lower' | '';
  /** the slots the page renders, in order; slots it hides (byes, rounds the format does not play) are left out */
  slots: StageMatch[];
}

export type EventStageKind = 'swiss' | 'bracket';

/** One stage of the event exactly as the page lays it out: a Swiss visual
 *  container or one bracket placeholder. */
export interface EventStage {
  kind: EventStageKind;
  /** The page's own name: the bracket JSON `name` ("Group A", "Playoffs",
   *  "Stage 2", "3rd Place Decider Match"); the section label for Swiss —
   *  its Detailed view table's group name when several Swiss stages share one
   *  section, "Swiss stage" when it has none. */
  title: string;
  /** Label of the section header the stage sits under ("Brackets", "Playoffs",
   *  "Group Stage", "Group play"), '' without any. Never the header's toggle
   *  labels (Pick'Em, Detailed view, Simulator). */
  section: string;
  /** bracket JSON `type`: "singleElimination", "doubleElimination4", "doubleElimination8", "doubleElimination16"… */
  bracketType?: string;
  /** bracket JSON tier names ("Upper Bracket" / "Lower Bracket"); single elimination has none */
  upperTierName?: string;
  lowerTierName?: string;
  /** Swiss displayed without a single real match — the page's simulator view
   *  of a stage that has not started. */
  simulated?: boolean;
  /** Swiss: the "Detailed view" table's own name for the group ("Group Swiss", "Group Stage 3") */
  groupName?: string;
  columns?: SwissColumn[];
  rounds?: BracketRound[];
  teams?: SwissTeamRow[];
  /** sanitized native DOM of exactly this stage, '' when the page rendered nothing */
  html: string;
  /** Every StageMatch of the stage exactly once, in page order: what
   *  columns / rounds / teams[].matchesList point to, plus the matches the
   *  page lists only inside a Detailed view row. */
  matches: StageMatch[];
  totals: {
    matches: number;
    withId: number;
    decided: number;
    partial: number;
    tbd: number;
    /** rendered bracket matches no JSON slot claimed — they carry no link rather than a guessed one */
    unresolved: number;
    /** bracket JSON slots the page hides; they are in neither rounds nor matches */
    hidden: number;
  };
}

/** One entry of the page's "Grouped events" carousel: the other stage events
 *  of a staged event (the carousel leaves the event itself out). */
export interface StageEvent {
  /** the linked event's full name, as on its logo ("PGL Major Singapore 2026 Stage 1") */
  name: string;
  eventId: number | null;
  url: string;
  /** true when the entry links back to this very event */
  active?: boolean;
  /** the carousel's own short caption ("Stage 1", "Stage 3 & Playoffs", "LAN Finals") */
  label: string;
  dateStart: number | null; // epoch ms
  dateEnd: number | null; // epoch ms
}

export interface EventDetail {
  url: string;
  name: string;
  dateStart: number | null;
  dateEnd: number | null;
  prize: string;
  teamsCount: string;
  location: string;
  formats: { name: string; value: string }[];
  teams: EventTeam[];
  /** View of `stages`: one entry per bracket stage. */
  brackets: BracketSection[];
  /** View of `stages`: one entry per Swiss column of a non-simulated stage
   *  (a simulator draw is no match), decided matchups only ("A vs B 2 - 1");
   *  the column title is prefixed with the stage's when several Swiss stages
   *  repeat it ("Group A · 0:0"). */
  swiss: { title: string; matchups: string[] }[];
  relatedEvents: { name: string; url: string }[];
  /** Rendered bracket DOM (sanitized) for native display, '' when absent —
   *  the bracket stages' `html` joined. */
  bracketHtml: string;
  /** Rendered swiss-round section DOM (sanitized), '' when absent — the Swiss
   *  stages' `html` joined. */
  swissHtml: string;
  /** Stylesheet URLs of the source page (native rendering path). */
  cssUrls: string[];
  /** Every stage of the page, in page order. */
  stages: EventStage[];
  /** The page's "Grouped events" carousel, in page order. */
  stageEvents: StageEvent[];
  /** eventCoverage() of `stages`. */
  coverage: { distinctMatches: number; withId: number };
}

/** One real map card of the match page (the sponsored "Simulated" veto cards are never listed here). */
export interface MapBlock {
  /** Display name as printed ("Ancient"), "TBA" before the veto */
  name: string;
  /** Final or in-progress score, "-" while unknown */
  score1: string;
  score2: string;
  /** Half scores team1:team2 as printed, e.g. "(8:4; 5:3)", "(5:7; 7:5) (4:1)" with
   *  overtime; an unstarted half prints "-:-" — so an in-progress map has a
   *  non-empty string too. */
  halves: string;
  /** Map stats link; non-empty only once the map is complete (observed on every
   *  finished map card, never on an in-progress one) */
  statsUrl: string;
}

/** "Veto simulation" block (sponsored, rendered when #simulated-veto-toggle is checked). */
export interface VetoSimulation {
  /** How often each team starts the veto, percent: [team1, team2]; null when the page prints none */
  startChance: [number | null, number | null];
  /** One simulated veto per starting team */
  alternatives: {
    team: 1 | 2;
    /** e.g. "1. FORZE Reload removes Inferno"; chance null when the page prints none */
    steps: { text: string; chance: number | null }[];
    /** e.g. "Cache, Mirage and Ancient played in 49% of simulations" */
    mapsLine: string;
  }[];
  /** How likely each map is to be played at all, in any order */
  mapChances: { map: string; chance: number | null }[];
}

/** Community poll "Pick a winner". Percent null when the page prints none. */
export interface PickAWinner {
  team1: string;
  team2: string;
  pct1: number | null;
  pct2: number | null;
}

export type MapStatsMetric = 'win' | 'pick' | 'ban';

export interface MapStatsCell {
  /** Percent as printed ("74%" → 74); null when the page prints "-" (no data) */
  pct: number | null;
  /** The second figure of the cell. The page prints "31 maps" on the Win % tab but
   *  "44 possibilities" (how often the team could pick/ban that map) on Pick % /
   *  Ban % — which is why this is not called `maps`. Null when absent. */
  sample: number | null;
}

/** One tab of the "Map stats" infobox (past 3 months, lineup core). */
export interface MapStatsTab {
  team1: string;
  team2: string;
  metric: MapStatsMetric;
  rows: { map: string; team1: MapStatsCell; team2: MapStatsCell }[];
}

/** One map the two teams played against each other before ("Head to head" listing). */
export interface HeadToHeadMap {
  date: string;
  event: string;
  /** Full map name as printed ("Ancient") */
  mapOrFormat: string;
  /** Map score team1 - team2 as printed ("10 - 13") */
  score: string;
  winner: 1 | 2 | null;
  /** The past match the map belongs to */
  url: string;
}

/** Wins / overtimes / wins banner above the head-to-head listing. */
export interface HeadToHeadSummary {
  wins1: number;
  overtimes: number;
  wins2: number;
}

export interface StatRow {
  player: string;
  nick: string;
  kd: string;
  ekd: string;
  swing: string;
  adr: string;
  eadr: string;
  kast: string;
  ekast: string;
  rating: string;
  ratingClass: string;
}

export type StatSide = 'both' | 't' | 'ct';

export interface StatsTable {
  team: string;
  /** The match page embeds all three variants (totalstats/tstats/ctstats) and
   *  toggles visibility client-side — no extra request is ever needed. */
  side: StatSide;
  rows: StatRow[];
}

export interface LineupPlayer {
  nick: string;
  fullName: string;
  /** HLTV player id (data-player-id on the page); equals `dbId` of a live scoreboard player */
  id?: number | null;
}

export interface PastMatch {
  opponent: string;
  timeAgo: string;
  format: string;
  score: string;
  won: boolean | null; // null = draw/unknown
  url: string;
}

export interface TeamPastMatches {
  team: string;
  matches: PastMatch[];
}

export interface MatchDetail {
  id: number;
  url: string;
  team1: TeamRef;
  team2: TeamRef;
  startTime: number | null;
  event: EventRef;
  stage: string;
  format: string;
  /** The page carries #scoreboardElement — HLTV still runs a scoreboard for the match */
  live: boolean;
  /** Maps won per team from the page header, "1 : 2". Empty while the match is live:
   *  the header of a live match prints no series score (a BO1 prints its map score). */
  seriesScore: string;
  /** The real veto only ("1. El macaron removed Nuke" …); empty before the veto */
  vetoes: string[];
  maps: MapBlock[];
  statMaps: { id: string; name: string }[];
  stats: { [mapId: string]: StatsTable[] };
  lineups: { team: string; players: LineupPlayer[] }[];
  pastMatches: TeamPastMatches[];
  scorebot: {
    url: string;
    id: number;
    team1Id: number | null;
    team2Id: number | null;
    /** Map HLTV's own scoreboard was on when the page was fetched, wire form
     *  ("de_cache" from #scoreboardElement.live-map-*); null when absent */
    liveMap: string | null;
    /** Player photos keyed by lower-case nick (data-player-pictures); empty when absent */
    playerPictures: { [nick: string]: string };
  } | null;
  /** data-scorebot-token of #scoreboardElement, null when element or attribute is absent */
  scorebotToken: string | null;
  /** Present only when the page renders the block */
  vetoSimulation?: VetoSimulation;
  pickAWinner?: PickAWinner;
  /** One entry per tab whose numbers really are in the DOM (Win % visible, Pick % /
   *  Ban % in hidden nodes) */
  mapStats?: MapStatsTab[];
  /** Present (possibly empty: the teams never met) only when the page has the section */
  headToHead?: HeadToHeadMap[];
  headToHeadSummary?: HeadToHeadSummary;
}

export interface NewsItem {
  id: string;
  url: string;
  title: string;
  timeText: string;
  comments: string;
}

export interface NewsComment {
  num: string;
  author: string;
  fan: string;
  text: string;
  time: number | null;
  plus: string;
  depth: number;
}

/**
 * News articles render as a pure passthrough: the original article DOM
 * (sanitized) + HLTV's own stylesheet. There is no structured text-block
 * representation anymore.
 */
export interface NewsDetail {
  url: string;
  title: string;
  author: string;
  date: number | null;
  intro: string;
  /** Sanitized original article body (native rendering path). */
  bodyHtml: string;
  /** Stylesheet URLs used by the source page (native rendering path). */
  cssUrls: string[];
  comments: NewsComment[];
}

// ---- scorebot wire types ----

export interface ScoreFrame {
  listId: number;
  wins: { [teamId: string]: number };
  mapScores: {
    [ordinal: string]: {
      map: string;
      mapOver: boolean;
      scores: { [teamId: string]: number };
      firstHalf: HalfScore | null;
      secondHalf: HalfScore | null;
    };
  };
  forcedLive: boolean;
}

export interface HalfScore {
  ctTeamDbId: number;
  ctScore: number;
  tTeamDbId: number;
  tScore: number;
}

export interface LogItem {
  [event: string]: unknown;
}
