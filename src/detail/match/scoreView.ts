import { type DisplayMap, type MatchDisplayState, type MatchPhase, parseBestOf } from '../../hltv/liveState';
import type { MatchDetail } from '../../hltv/types';
import { t } from '../../i18n';

type Badge = { text: string; cls: string };

export interface MapView {
  ordinal: number;
  /** "TBD" for a pre-veto placeholder */
  name: string;
  s1: string;
  s2: string;
  /** neither score known: "s1 - s2" collapses to the lone "—" */
  blank: boolean;
  winner: 1 | 2 | null;
  /** .map-card state class */
  cls: 'is-finished' | 'is-live' | 'is-pending';
  badge: Badge | null;
  /** halves and overtime as printed under the score, '' without */
  halves: string;
  /** "✓ El macaron" on a finished map, '' otherwise */
  won: string;
}

interface ScoreView {
  series: string;
  phase: Badge;
  /** the map being played, else the next one to come; null before / after the series */
  current: { map: string; name: string; s1: string; s2: string; badge: Badge } | null;
  maps: MapView[];
}

export const MISSING = '—';

/** A team name as the page prints it: an empty name (a TBD slot) reads "TBD". */
export function teamLabel(name: string): string {
  return name.trim() || t('match.teamTbd');
}

function isPlaceholder(name: string): boolean {
  const n = name.trim().toUpperCase();
  return n === '' || n === 'TBA' || n === 'TBD';
}

/** A BO1 has no series to count: HLTV prints the map score where a series shows its maps won. */
export function isSingleMap(d: MatchDetail): boolean {
  const bestOf = parseBestOf(d.format);
  return bestOf === 1 || (bestOf === null && d.maps.length === 1);
}

function phaseBadge(phase: MatchPhase): Badge {
  switch (phase) {
    case 'live':
      return { text: t('match.phase.live'), cls: 'badge-live' };
    case 'finished':
      return { text: t('match.phase.finished'), cls: 'badge-finished' };
    case 'map-finished':
      return { text: t('match.phase.mapFinished'), cls: 'badge-finished' };
    case 'warmup':
      return { text: t('match.phase.warmup'), cls: 'badge-next' };
    case 'intermission':
      return { text: t('match.phase.intermission'), cls: 'badge-next' };
    default:
      // "unknown" is a page without any started map and without a live
      // scoreboard: nothing says the match began, so it reads as not started
      return { text: t('match.phase.upcoming'), cls: 'badge-next' };
  }
}

function mapBadge(m: DisplayMap, state: MatchDisplayState): Badge | null {
  if (m.status === 'finished') {
    return { text: t('match.badge.final'), cls: 'badge-finished' };
  }
  if (m.status === 'live') {
    return { text: t('match.phase.live'), cls: 'badge-live' };
  }
  if (isPlaceholder(m.name)) {
    return { text: t('match.badge.tbd'), cls: 'badge-tbd' };
  }
  // a known map that was not played: still to come, or skipped by a series that is over
  return state.phase === 'finished' ? { text: t('match.badge.notPlayed'), cls: 'badge-tbd' } : { text: t('match.badge.next'), cls: 'badge-next' };
}

function cardName(m: DisplayMap): string {
  return isPlaceholder(m.name) ? t('match.teamTbd') : m.name;
}

function halvesText(m: DisplayMap): string {
  const parts: string[] = [];
  if (m.halves) {
    parts.push(m.halves.replace(/;/g, ' · '));
  }
  if (m.overtime) {
    parts.push(t('match.overtime', { score: m.overtime }));
  }
  return parts.join(' · ');
}

function scoreText(score1: number | null, score2: number | null, separator: string): string {
  // the format of liveState's mapScoreText: a lone "—" while nothing is known
  return score1 === null && score2 === null ? MISSING : `${score1 ?? MISSING} ${separator} ${score2 ?? MISSING}`;
}

export function scoreView(d: MatchDetail, state: MatchDisplayState): ScoreView {
  const team1 = teamLabel(d.team1.name);
  const team2 = teamLabel(d.team2.name);
  const maps: MapView[] = state.maps.map((m) => {
    const winner = m.winner;
    return {
      ordinal: m.ordinal,
      name: cardName(m),
      s1: m.score1 === null ? MISSING : String(m.score1),
      s2: m.score2 === null ? MISSING : String(m.score2),
      /** both scores unknown: the card prints the lone "—" (mapScoreText) */
      blank: m.score1 === null && m.score2 === null,
      winner,
      cls: m.status === 'finished' ? 'is-finished' : m.status === 'live' ? 'is-live' : 'is-pending',
      badge: mapBadge(m, state),
      halves: halvesText(m),
      won: winner === 1 ? `✓ ${team1}` : winner === 2 ? `✓ ${team2}` : '',
    };
  });
  const started = state.phase !== 'upcoming' && state.phase !== 'unknown';
  const current = started && state.currentMap !== null ? (state.maps.find((m) => m.ordinal === state.currentMap) ?? null) : null;
  const single = isSingleMap(d) && state.maps.length === 1;
  // before anything is played the series has no score: "0 : 0" would read as a result
  const unplayed = state.maps.every((m) => m.status === 'pending');
  return {
    // a BO1 shows its map score, as HLTV's header does; every other series its maps won
    series: unplayed ? `${MISSING} : ${MISSING}` : single ? scoreText(state.maps[0].score1, state.maps[0].score2, ':') : `${state.seriesScore1} : ${state.seriesScore2}`,
    phase: phaseBadge(state.phase),
    current:
      current ?
        {
          map: `${t('match.mapOf', { n: current.ordinal })} · ${cardName(current)}`,
          name: cardName(current),
          s1: current.score1 === null ? MISSING : String(current.score1),
          s2: current.score2 === null ? MISSING : String(current.score2),
          // the current map is live or next; the phase badge is only the type-level fallback
          badge: mapBadge(current, state) ?? phaseBadge(state.phase),
        }
      : null,
    maps,
  };
}
