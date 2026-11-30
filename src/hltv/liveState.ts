import { HalfScore, MapBlock, MatchDetail, ScoreFrame } from './types';

/**
 * Static match page × live scorebot: what the match page should show right now.
 *
 * Everything here is measured on the real captures of 2026-11-29:
 *  - a `score` frame lists only the maps that have started (a BO3 with map 2
 *    live carries exactly two entries); its `scores` are keyed by team id, its
 *    halves by side (ctTeamDbId / tTeamDbId);
 *  - a map card of the page carries `won`/`lost` classes while the map is
 *    still in progress (4-8 → lost/won, halves "(4:8; -:-)") and gets its map
 *    stats link only once it is complete;
 *  - the header of a live match prints no series score, a finished one prints
 *    the maps won beside the team names.
 */

export type MapStatus = 'pending' | 'live' | 'finished';

export interface DisplayMap {
  /** 1-based position in the series */
  ordinal: number;
  /** Display name ("Ancient"); "TBA" before the veto, '' when nothing is known */
  name: string;
  /** Unknown scores are null, never 0 */
  score1: number | null;
  score2: number | null;
  status: MapStatus;
  /** Half scores team1:team2, "firstHalf;secondHalf" ("5:7;7:5"); a half that
   *  has not started prints "-:-". Undefined without data. */
  halves?: string;
  /** Overtime team1:team2 ("4:1"), undefined when none was played */
  overtime?: string;
  winner: 1 | 2 | null;
  /** live: the live stream supplied this map (score frame, or the board when it counts further) · static: the page alone */
  source: 'static' | 'live';
}

export type MatchPhase =
  | 'upcoming'
  | 'warmup'
  | 'live'
  /** a map just ended and the live scoreboard is still on it */
  | 'map-finished'
  /** between two maps, nothing says the next one is under way */
  | 'intermission'
  | 'finished'
  | 'unknown';

export interface MatchDisplayState {
  /** maps won */
  seriesScore1: number;
  seriesScore2: number;
  maps: DisplayMap[];
  /** ordinal of the map being played, else of the next one to come (the
   *  lowest-ordinal map that is not over); null once the match is finished */
  currentMap: number | null;
  phase: MatchPhase;
  updatedAt: number;
  /** a live frame contributed to this state */
  live: boolean;
}

/** What the live stream knows beyond the score frame. */
export interface LiveHints {
  /** Latest scoreboard summary (summarizeScoreboard). The map it is on proves
   *  that map has started; its round number tells a 0-0 map in play from a
   *  warmup; its still showing an ended map means "map-finished". */
  scoreboard?: ScoreboardSnapshot | null;
}

// ---- scoreboard summary ----

/** One round of a half, from the side's point of view: won rounds carry the win
 *  type ("CTs_Win", "Terrorists_Win", "Target_Bombed", "Bomb_Defused"), lost ones "lost". */
export interface RoundOutcome {
  type: string;
  roundOrdinal: number;
  survivingPlayers: number;
}

/** Round history of one side. The wire sent firstHalf/secondHalf only (no
 *  overtime was played in the captures); overtime is passed through if present. */
export interface HalfRounds {
  firstHalf: RoundOutcome[];
  secondHalf: RoundOutcome[];
  overtime?: RoundOutcome[];
}

export interface PlayerLive {
  dbId: number | null;
  steamId: string;
  /** account name ("Jammie-") */
  name: string;
  /** HLTV nick ("Jammie") — what the kill log prints */
  nick: string;
  hp: number;
  alive: boolean;
  money: number;
  /** `score` on the wire */
  kills: number;
  deaths: number;
  assists: number;
  /** damagePrRound on the wire */
  adr: number;
  headshots: number;
  /** The wire omits the key instead of sending null: dead players never carry
   *  one, nor an alive player with nothing but a default pistol. */
  primaryWeapon: string | null;
  kevlar: boolean;
  helmet: boolean;
  defuseKit: boolean;
  equipmentValue: number;
  kast: number;
  entryKills: number;
  entryDeaths: number;
  multiKillRounds: number;
  oneOnXWins: number;
  flashAssists: number;
  trades: number;
}

export interface TeamLive {
  id: number | null;
  name: string;
  /** rounds won on the current map */
  score: number;
  /** in wire order, which changes from frame to frame — key rows by dbId */
  players: PlayerLive[];
}

export interface ScoreboardSnapshot {
  /** wire form, "de_cache" */
  mapName: string;
  /** currentRound; stays on the ended round through the freeze period that follows */
  round: number;
  /** "started" | "freezePeriod" | "ended" on the wire */
  roundState: string;
  bombPlanted: boolean;
  /** roundTimeRemainingMS: the round clock (≈115 s) while started, the bomb
   *  countdown (≈40 s) once planted, 0 while frozen or ended */
  roundTimeRemainingMS: number;
  /** true while roundTimeRemainingMS counts the bomb, not the round */
  clockIsBombTimer: boolean;
  live: boolean;
  frozen: boolean;
  /** team that started the map on CT / on T — the key to the side-keyed history */
  startingCtId: number | null;
  startingTId: number | null;
  regulationHalfLength: number | null;
  overtimeHalfLength: number | null;
  teams: { ct: TeamLive; t: TeamLive };
  /** as on the wire, keyed by the side a team is on NOW: ctMatchHistory is the
   *  match so far of the team currently on the CT side — each half holds that
   *  team's rounds on whichever side it played them, the win types tell which */
  history: { ct: HalfRounds; t: HalfRounds };
}

type Raw = Record<string, unknown>;

const isRecord = (x: unknown): x is Raw => !!x && typeof x === 'object' && !Array.isArray(x);
const num = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
const nullableNum = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const text = (x: unknown): string => (typeof x === 'string' ? x : '');

function outcomes(x: unknown): RoundOutcome[] {
  return Array.isArray(x)
    ? x.filter(isRecord).map((r) => ({ type: text(r.type), roundOrdinal: num(r.roundOrdinal), survivingPlayers: num(r.survivingPlayers) }))
    : [];
}

function halfRounds(x: unknown): HalfRounds {
  const h = isRecord(x) ? x : {};
  const out: HalfRounds = { firstHalf: outcomes(h.firstHalf), secondHalf: outcomes(h.secondHalf) };
  if (Array.isArray(h.overtime)) {
    out.overtime = outcomes(h.overtime);
  }
  return out;
}

function playerLive(p: Raw): PlayerLive {
  const adv = isRecord(p.advancedStats) ? p.advancedStats : {};
  const weapon = p.primaryWeapon;
  return {
    dbId: nullableNum(p.dbId),
    steamId: text(p.steamId),
    name: text(p.name),
    nick: text(p.nick) || text(p.name),
    hp: num(p.hp),
    alive: p.alive === true,
    money: num(p.money),
    kills: num(p.score),
    deaths: num(p.deaths),
    assists: num(p.assists),
    adr: num(p.damagePrRound),
    headshots: num(p.headshots),
    primaryWeapon: typeof weapon === 'string' && weapon ? weapon : null,
    kevlar: p.kevlar === true,
    helmet: p.helmet === true,
    defuseKit: p.hasDefusekit === true,
    equipmentValue: num(p.equipmentValue),
    kast: num(adv.kast),
    entryKills: num(adv.entryKills),
    entryDeaths: num(adv.entryDeaths),
    multiKillRounds: num(adv.multiKillRounds),
    oneOnXWins: num(adv.oneOnXWins),
    flashAssists: num(adv.flashAssists),
    trades: num(adv.trades),
  };
}

function teamLive(frame: Raw, side: 'TERRORIST' | 'CT', idKey: string, nameKey: string, scoreKey: string): TeamLive {
  const rows = Array.isArray(frame[side]) ? (frame[side] as unknown[]) : [];
  return {
    id: nullableNum(frame[idKey]),
    name: text(frame[nameKey]),
    score: num(frame[scoreKey]),
    players: rows.filter(isRecord).map(playerLive),
  };
}

/**
 * A typed view of a `scoreboard` event for the page; null for anything that is
 * not one. Every frame is a full snapshot (≈18 per second on the wire).
 */
export function summarizeScoreboard(frame: unknown): ScoreboardSnapshot | null {
  if (!isRecord(frame) || !Array.isArray(frame.TERRORIST) || !Array.isArray(frame.CT)) {
    return null;
  }
  const bombPlanted = frame.bombPlanted === true;
  const roundState = text(frame.currentRoundState);
  return {
    mapName: text(frame.mapName),
    round: num(frame.currentRound),
    roundState,
    bombPlanted,
    roundTimeRemainingMS: num(frame.roundTimeRemainingMS),
    clockIsBombTimer: bombPlanted && roundState === 'started',
    live: frame.live === true,
    frozen: frame.frozen === true,
    startingCtId: nullableNum(frame.startingCt),
    startingTId: nullableNum(frame.startingT),
    regulationHalfLength: nullableNum(frame.regulationHalfLength),
    overtimeHalfLength: nullableNum(frame.overtimeHalfLength),
    teams: {
      t: teamLive(frame, 'TERRORIST', 'tTeamId', 'terroristTeamName', 'terroristScore'),
      ct: teamLive(frame, 'CT', 'ctTeamId', 'ctTeamName', 'counterTerroristScore'),
    },
    history: { ct: halfRounds(frame.ctMatchHistory), t: halfRounds(frame.terroristMatchHistory) },
  };
}

// ---- wire shapes the shared types do not carry ----

/** One map of a `score` frame; the overtime half is on the wire but not in the shared type. */
interface FrameMap {
  map: string;
  mapOver: boolean;
  scores: { [teamId: string]: number };
  firstHalf: HalfScore | null;
  secondHalf: HalfScore | null;
  overtime?: HalfScore | null;
}

type LiveScoreFrame = ScoreFrame & { mapScores: { [ordinal: string]: FrameMap } };

// ---- helpers ----

/** "de_ancient" → "Ancient" (the wire names are lower-case and single-word). */
export function mapDisplayName(wire: string): string {
  const bare = wire.trim().replace(/^de_/i, '');
  return bare.charAt(0).toUpperCase() + bare.slice(1);
}

function sameMap(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  return x !== '' && x === b.trim().toLowerCase();
}

/** "Best of 3 (Online)" / "bo3" → 3; null for anything else. */
export function parseBestOf(format: string): number | null {
  const m = /best\s*of\s*(\d+)/i.exec(format) ?? /\bbo\s*(\d+)\b/i.exec(format);
  return m ? Number(m[1]) : null;
}

/** "13 - 7", "— - 7", or `missing` while nothing is known. */
export function mapScoreText(map: Pick<DisplayMap, 'score1' | 'score2'>, missing = '—'): string {
  const { score1, score2 } = map;
  if (score1 === null && score2 === null) {
    return missing;
  }
  return `${score1 ?? missing} - ${score2 ?? missing}`;
}

/** "13" → 13; the card prints "-" while a score is unknown. */
function staticScore(s: string): number | null {
  return /^\d+$/.test(s.trim()) ? Number(s) : null;
}

/** A number keyed by team id ("14164"); null for an unknown team or key. */
function byTeam(scores: { [teamId: string]: number } | undefined, teamId: number | null): number | null {
  if (!scores || teamId === null) {
    return null;
  }
  return nullableNum(scores[String(teamId)]);
}

/**
 * Whether a score is a final one. A regulation win needs 13 (MR12) two rounds
 * ahead; an overtime win needs 4 points past a 12:12 tie after each 3:3 — so
 * 15:12 and 17:15 mid-overtime are not final, 16:13 and 19:16 are. The same
 * arithmetic reads MR15 scores (16:14, 19:16) correctly.
 */
function decisiveScore(a: number, b: number): boolean {
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  if (hi < 13 || hi - lo < 2) {
    return false;
  }
  if (lo < 12) {
    return true;
  }
  let x = hi - 12;
  let y = lo - 12;
  while (x >= 3 && y >= 3) {
    x -= 3;
    y -= 3;
  }
  return x >= 4 || y >= 4;
}

/**
 * The page alone proving a map is complete. The card's won/lost classes are no
 * proof (an in-progress card carries them); the map stats link is — every
 * finished card of the captures has one, no in-progress card does.
 */
function staticMapOver(score1: number | null, score2: number | null, statsUrl: string): boolean {
  if (statsUrl.trim() !== '') {
    return true;
  }
  return score1 !== null && score2 !== null && decisiveScore(score1, score2);
}

type HalfParts = { halves?: string; overtime?: string };

/** "(5:7; 7:5) (4:1)" → halves "5:7;7:5" + overtime "4:1"; "(4:8; -:-)" → halves "4:8;-:-". */
function splitHalves(card: string): HalfParts {
  const [first, second, ...rest] = card.match(/\d+:\d+|-:-/g) ?? [];
  if (!first) {
    return {};
  }
  return {
    halves: second ? `${first};${second}` : first,
    ...(rest.length ? { overtime: rest.join(';') } : {}),
  };
}

function halfPoints(half: unknown, team1Id: number | null, team2Id: number | null): [number | null, number | null] {
  if (!isRecord(half) || team1Id === null || team2Id === null) {
    return [null, null];
  }
  const pointOf = (teamId: number): number | null => {
    if (half.ctTeamDbId === teamId) {
      return nullableNum(half.ctScore);
    }
    return half.tTeamDbId === teamId ? nullableNum(half.tScore) : null;
  };
  return [pointOf(team1Id), pointOf(team2Id)];
}

function halfTotal(half: unknown): number | null {
  const ct = isRecord(half) ? nullableNum(half.ctScore) : null;
  const t = isRecord(half) ? nullableNum(half.tScore) : null;
  return ct !== null && t !== null ? ct + t : null;
}

/**
 * Halves of a frame map as team1:team2. A 0:0 second half prints "-:-" until
 * the first half is complete (regulationHalfLength rounds, 12 on every capture).
 */
function frameHalves(fm: FrameMap, team1Id: number | null, team2Id: number | null, regulationHalfLength: number): HalfParts {
  const [f1, f2] = halfPoints(fm.firstHalf, team1Id, team2Id);
  if (f1 === null || f2 === null) {
    return {};
  }
  const [s1, s2] = halfPoints(fm.secondHalf, team1Id, team2Id);
  const firstTotal = halfTotal(fm.firstHalf);
  const secondNotStarted =
    (s1 === null || s2 === null) || (s1 === 0 && s2 === 0 && firstTotal !== null && firstTotal < regulationHalfLength);
  const [o1, o2] = halfPoints(fm.overtime, team1Id, team2Id);
  const otTotal = halfTotal(fm.overtime);
  return {
    halves: `${f1}:${f2};${secondNotStarted ? '-:-' : `${s1}:${s2}`}`,
    ...(o1 !== null && o2 !== null && otTotal !== null && otTotal > 0 ? { overtime: `${o1}:${o2}` } : {}),
  };
}

function winnerOf(score1: number | null, score2: number | null): 1 | 2 | null {
  if (score1 === null || score2 === null || score1 === score2) {
    return null;
  }
  return score1 > score2 ? 1 : 2;
}

/** The card names nothing yet (pre-veto): the frame's name is the only one. */
function isPlaceholder(name: string): boolean {
  const n = name.trim().toUpperCase();
  return n === '' || n === 'TBA' || n === 'TBD';
}

// ---- the merge ----

/**
 * Merge the static match page with the newest score frame.
 *
 * The static detail supplies the ordered map list; the frame overrides scores
 * and wins; a map the frame does not list keeps its static state; a map only
 * the frame knows is appended. `finished` needs decisive evidence — a majority
 * of maps won, every map of a known best-of over, or the page itself saying the
 * match is over while nothing is in progress. Silence of the stream is never
 * evidence.
 */
export function mergeMatchMaps(detail: MatchDetail, frame: ScoreFrame | null, hints: LiveHints = {}, now = Date.now()): MatchDisplayState {
  const team1Id = detail.scorebot?.team1Id ?? detail.team1.id;
  const team2Id = detail.scorebot?.team2Id ?? detail.team2.id;
  const live = frame as LiveScoreFrame | null;
  const frameMaps = new Map<number, FrameMap>();
  if (live && isRecord(live.mapScores)) {
    for (const [ordinal, fm] of Object.entries(live.mapScores)) {
      const at = Number(ordinal);
      if (Number.isFinite(at) && isRecord(fm)) {
        frameMaps.set(at, fm as FrameMap);
      }
    }
  }
  const liveMap = mapDisplayName(detail.scorebot?.liveMap ?? '');
  const scoreboardMap = mapDisplayName(hints.scoreboard?.mapName ?? '');
  const regulationHalfLength = hints.scoreboard?.regulationHalfLength ?? 12;

  const maps: DisplayMap[] = [];
  const lastOrdinal = Math.max(0, ...frameMaps.keys());
  for (let ordinal = 1; ordinal <= Math.max(detail.maps.length, lastOrdinal); ordinal++) {
    const card: MapBlock | undefined = detail.maps[ordinal - 1];
    const fm = frameMaps.get(ordinal);
    if (fm) {
      const wireName = mapDisplayName(typeof fm.map === 'string' ? fm.map : '');
      // cross-check by name: a card naming another map than the frame is the
      // older of the two (or still a pre-veto placeholder)
      const name = isPlaceholder(card?.name ?? '') || !sameMap(card?.name ?? '', wireName) ? wireName : card?.name ?? wireName;
      const score1 = byTeam(fm.scores, team1Id);
      const score2 = byTeam(fm.scores, team2Id);
      const status: MapStatus = fm.mapOver ? 'finished' : 'live';
      const parts = frameHalves(fm, team1Id, team2Id, regulationHalfLength);
      maps.push({
        ordinal,
        name,
        score1,
        score2,
        status,
        ...(parts.halves ? parts : splitHalves(card?.halves ?? '')),
        winner: status === 'finished' ? winnerOf(score1, score2) : null,
        source: 'live',
      });
      continue;
    }
    const score1 = staticScore(card?.score1 ?? '');
    const score2 = staticScore(card?.score2 ?? '');
    const over = staticMapOver(score1, score2, card?.statsUrl ?? '');
    // Evidence of having started: a point scored, the live scoreboard being on
    // that map, or — without a frame — HLTV's own scoreboard at page load. With
    // a frame, a map it does not list has not started: it lists started maps only.
    const started =
      (score1 !== null && score2 !== null && score1 + score2 > 0) ||
      sameMap(scoreboardMap, card?.name ?? '') ||
      (!live && sameMap(liveMap, card?.name ?? ''));
    const status: MapStatus = over ? 'finished' : started ? 'live' : 'pending';
    maps.push({
      ordinal,
      name: card?.name ?? '',
      score1,
      score2,
      status,
      ...splitHalves(card?.halves ?? ''),
      winner: over ? winnerOf(score1, score2) : null,
      source: 'static',
    });
  }

  // The board is the freshest word on the map it is on: it counts a round the
  // moment it is won. A score event may be late or missing — the official
  // page's own socket gets none for the match it shows (only those of other
  // matches, for its score strip) — so a map that already shows rounds never
  // shows fewer than the board counts.
  const board = hints.scoreboard;
  if (board) {
    // the board's arrays are keyed by the side a team is on now
    const sideOf = (teamId: number | null): 'ct' | 't' | null => (teamId !== null && board.teams.ct.id === teamId ? 'ct' : teamId !== null && board.teams.t.id === teamId ? 't' : null);
    const [s1, s2] = [sideOf(team1Id), sideOf(team2Id)];
    for (const m of maps) {
      if (s1 === null || s2 === null || m.status !== 'live' || !sameMap(scoreboardMap, m.name)) {
        continue;
      }
      const shown = (m.score1 ?? 0) + (m.score2 ?? 0);
      const [b1, b2] = [board.teams[s1].score, board.teams[s2].score];
      if (shown === 0 || b1 + b2 <= shown) {
        continue; // nothing played yet (a warmup board counts warmup rounds), or the board is not ahead
      }
      m.score1 = b1;
      m.score2 = b2;
      m.source = 'live';
      // halves: what each side won since the switch, straight from the board's second-half records
      const [r1, r2] = [board.history[s1].secondHalf, board.history[s2].secondHalf];
      if (r1.length === r2.length && !m.overtime && !board.history[s1].overtime?.length && !board.history[s2].overtime?.length) {
        const won = (rounds: RoundOutcome[]): number => rounds.filter((r) => r.type && r.type !== 'lost').length;
        const [h1, h2] = [won(r1), won(r2)];
        m.halves = `${b1 - h1}:${b2 - h2};${r1.length ? `${h1}:${h2}` : '-:-'}`;
      }
    }
  }

  // series score: the frame's wins by team id, else counted from the finished maps
  let wins1 = byTeam(live?.wins, team1Id);
  let wins2 = byTeam(live?.wins, team2Id);
  if (wins1 === null || wins2 === null) {
    wins1 = maps.filter((m) => m.winner === 1).length;
    wins2 = maps.filter((m) => m.winner === 2).length;
  }

  const bestOf = parseBestOf(detail.format);
  const majority = bestOf !== null ? Math.floor(bestOf / 2) + 1 : null;
  const decided = majority !== null && (wins1 >= majority || wins2 >= majority);
  const allOver = bestOf !== null && maps.length >= bestOf && maps.slice(0, bestOf).every((m) => m.status === 'finished');
  // the page says the match is over once it prints the final header and no
  // longer runs a scoreboard; a frame with a map in progress is newer than that
  const pageOver = !detail.live && detail.seriesScore.trim() !== '';
  const finished = decided || allOver || (pageOver && !maps.some((m) => m.status === 'live'));

  // the map being played wins over the next one to come (they coincide on a
  // real stream, maps are played in order)
  const playing = maps.find((m) => m.status === 'live') ?? null;
  const current = playing ?? maps.find((m) => m.status !== 'finished') ?? null;
  let phase: MatchPhase;
  if (finished) {
    phase = 'finished';
  } else if (!maps.some((m) => m.status !== 'pending')) {
    if (!detail.live && detail.startTime !== null && detail.startTime > now) {
      phase = 'upcoming';
    } else {
      // nothing started: HLTV runs a scoreboard only for a match being played
      phase = detail.live ? 'warmup' : 'unknown';
    }
  } else if (playing) {
    // a map with no round won yet is a warmup, unless the live scoreboard is
    // already past round 0 on that very map
    const scoreboardOnIt = sameMap(scoreboardMap, playing.name) && (hints.scoreboard?.round ?? 0) >= 1;
    phase = !(playing.score1 || playing.score2) && !scoreboardOnIt ? 'warmup' : 'live';
  } else {
    // every started map is over and the next one has not begun
    const onFinishedMap = !!hints.scoreboard && maps.some((m) => m.status === 'finished' && sameMap(scoreboardMap, m.name));
    phase = onFinishedMap ? 'map-finished' : 'intermission';
  }

  return {
    seriesScore1: wins1,
    seriesScore2: wins2,
    maps,
    currentMap: finished ? null : current?.ordinal ?? null,
    phase,
    updatedAt: now,
    live: live !== null,
  };
}
