import { LogItem } from './types';
import { t } from '../i18n';

/**
 * Formatting of the scorebot `log` stream into display lines.
 *
 * Verified on the real stream of match 2400898 (709 items): every Kill carries a
 * numeric `eventId` that grows with event time, and every Assist carries the
 * `killEventId` of exactly one recorded Kill, one event after it. Live batches
 * are one socket event each, so an assist usually arrives in a LATER batch than
 * its kill — which is why the pairing state has to outlive a single call.
 */

/** What a line is, so the page can style or place it without parsing the text. */
export type LogLineType =
  | 'kill'
  /**
   * A later batch paired an assist with a kill line that was already returned:
   * the full replacement text for the line with the same `id`. The page updates
   * that line in place instead of inserting a new one.
   */
  | 'assist-merged'
  | 'round-start'
  | 'round-end'
  | 'bomb'
  | 'match-start'
  | 'restart'
  | 'join'
  | 'quit'
  | 'suicide'
  | 'other';

/** A rendered log line plus how the webview should stamp it. */
export interface LogLine {
  text: string;
  /** normal: [clock] prefix · bomb: `*` before the clock · notime: no stamp.
   *  An `assist-merged` line is always `notime`: it is not a new event. */
  kind: 'normal' | 'bomb' | 'notime';
  /** round block index for zebra striping: bumps at each RoundStart, resets
   *  to 0 on MatchStarted (new map). Warmup lines live in block 0. */
  round?: number;
  /** Kill.eventId — the key an `assist-merged` line replaces */
  id?: number;
  type?: LogLineType;
  /** nicks as the scorebot prints them (killerNick / victimNick) */
  killer?: string;
  victim?: string;
  /** wire name, e.g. "ak47", "m4a1_silencer", "knife_karambit" */
  weapon?: string;
  /** assister nicks in arrival order */
  assists?: string[];
  /** HS headshot · WB penetrated · SB through smoke · NS no-scope · BL killer
   *  flashed · AIR killer mid-air, always in this order */
  flags?: string[];
  killerSide?: 'CT' | 'T';
  victimSide?: 'CT' | 'T';
}

/**
 * Normalize a scorebot replay (the initial full-log batch). Verified on the real
 * wire: the replay array is NEWEST-FIRST — array head is the latest event, the
 * tail the oldest one (on the 689-item capture the first PlayerJoin, the
 * founding MatchStarted right after it). The page renders newest-on-top by
 * inserting each item at the top, so a newest-first array must be flipped or
 * the oldest events land on top and the box trim eats the recent rounds.
 * Kill event IDs increase through the recorded matches, even across maps.
 * When too few kills carry IDs, use round totals or a founding MatchStarted.
 */
export function normalizeReplay(items: LogItem[]): LogItem[] {
  const killIds = items
    .filter((item) => /^kill$/i.test(keyOf(item)))
    .map((item) => idOf(valueOf(item)?.eventId))
    .filter((id): id is number => id !== null);
  const lastKill = killIds.at(-1);
  if (lastKill !== undefined && killIds[0] !== lastKill) {
    return killIds[0] > lastKill ? [...items].reverse() : items;
  }
  const roundEndTotal = (it: LogItem): number | null => {
    const v = Object.values(it)[0] as Record<string, unknown> | undefined;
    if (!v || typeof v !== 'object') {
      return null;
    }
    const ct = Number(v.counterTerroristScore ?? v.ctScore ?? NaN);
    const t = Number(v.terroristScore ?? v.tScore ?? NaN);
    return Number.isFinite(ct) && Number.isFinite(t) ? ct + t : null;
  };
  const ends = items
    .filter((it) => /roundend/i.test(keyOf(it)))
    .map(roundEndTotal)
    .filter((x): x is number => x != null);
  if (ends.length >= 2 && ends[0] > ends[ends.length - 1]) {
    return [...items].reverse();
  }
  const headIsPlay = /^(kill|assist|suicide|bombplanted|roundstart|roundend)/i.test(keyOf(items[0] ?? {}));
  const tailIsFounding = /matchstarted/i.test(keyOf(items[items.length - 1] ?? {}));
  return headIsPlay && tailIsFounding ? [...items].reverse() : items;
}

/** A kill line the formatter already returned; kept until newer ones push it out. */
interface RenderedKill {
  line: LogLine;
  /** killEventIds of the assists already on the line */
  assistedBy: Set<number>;
}

interface Assist {
  killEventId: number;
  nick: string;
}

/**
 * Kill lines kept for later assists: as many as the page keeps lines, so an
 * assist never references a line that is not on the page any more.
 */
const RETAINED_KILLS = 2000;
/**
 * Assists waiting for a kill that has not been rendered yet. The wire always
 * sends the kill first, so this only guards against reordered batches.
 */
const MAX_PENDING_ASSISTS = 32;

const keyOf = (item: LogItem): string => String(Object.keys(item)[0] ?? '');

function valueOf(item: LogItem): Record<string, unknown> | null {
  const v = Object.values(item)[0];
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
}

const str = (x: unknown): string => (x == null ? '' : String(x));

/** Event ids are numbers on the wire; anything else counts as "no id". */
function idOf(x: unknown): number | null {
  if (typeof x === 'number' && Number.isFinite(x)) {
    return x;
  }
  return typeof x === 'string' && /^\d+$/.test(x) ? Number(x) : null;
}

/** Wire sides are "CT" and "TERRORIST". */
function sideOf(x: unknown): 'CT' | 'T' | undefined {
  const s = str(x).toUpperCase();
  return s === 'CT' ? 'CT' : s.startsWith('TERROR') ? 'T' : undefined;
}

/** Compact tags for special kills, in a fixed order. Field names as on the wire. */
function killFlags(v: Record<string, unknown>): string[] {
  const tags: string[] = [];
  if (v.headShot) {
    tags.push('HS');
  }
  if (v.penetrated) {
    tags.push('WB');
  }
  if (v.throughSmoke) {
    tags.push('SB');
  }
  if (v.noScope) {
    tags.push('NS');
  }
  if (v.killerBlind) {
    tags.push('BL');
  }
  if (v.attackerInAir) {
    tags.push('AIR');
  }
  return tags;
}

/** `Niko + m0NESY [ak47] (HS) apEX` — rebuilt whenever an assist joins the line. */
function killText(line: LogLine): string {
  const assists = (line.assists ?? []).map((a) => ` + ${a}`).join('');
  const weapon = line.weapon ? ` [${line.weapon}]` : '';
  const flags = line.flags?.length ? ` (${line.flags.join('/')})` : '';
  return `${line.killer ?? '?'}${assists}${weapon}${flags} ${line.victim ?? '?'}`;
}

function newKillLine(v: Record<string, unknown>, assists: string[]): LogLine {
  const killer = str(v.killerNick ?? v.killer ?? v.killerName) || '?';
  const victim = str(v.victimNick ?? v.victim ?? v.victimName) || '?';
  const weapon = str(v.weapon ?? v.weaponName);
  const flags = killFlags(v);
  const killerSide = sideOf(v.killerSide);
  const victimSide = sideOf(v.victimSide);
  const id = idOf(v.eventId);
  const line: LogLine = {
    text: '',
    kind: 'normal',
    type: 'kill',
    killer,
    victim,
    ...(weapon ? { weapon } : {}),
    ...(flags.length ? { flags } : {}),
    ...(assists.length ? { assists } : {}),
    ...(killerSide ? { killerSide } : {}),
    ...(victimSide ? { victimSide } : {}),
    ...(id !== null ? { id } : {}),
  };
  line.text = killText(line);
  return line;
}

/**
 * Round-end separator line. Field names on RoundEnd vary across scorebot
 * builds (counterTerroristScore/ctScore/…, winner CT/T/CounterTerrorists/…);
 * extract defensively and degrade to a scoreless separator rather than
 * dropping the line entirely — the backlog showed RoundEnd events present
 * while no separators rendered, so nothing here may return empty.
 */
function roundEndLine(v: Record<string, unknown>, item?: LogItem): LogLine {
  const ct = v.counterTerroristScore ?? v.ctScore ?? v.counterTerroristsScore ?? v.ct ?? v.counterTerrorist;
  const tSide = v.terroristScore ?? v.tScore ?? v.terroristsScore ?? v.t;
  const winnerRaw = String(v.winner ?? v.winTeam ?? v.winnerSide ?? '').toLowerCase();
  const winnerIsCt = /ct|counter/.test(winnerRaw);
  const type = String(v.winType ?? v.type ?? v.reason ?? '').replace(/_/g, ' ');
  const ctTxt = ct != null ? String(ct) : '';
  const tTxt = tSide != null ? String(tSide) : '';
  if (ctTxt && tTxt && winnerRaw) {
    return {
      text: t('log.roundEnd', { ct: ctTxt, t: tTxt, w: winnerIsCt ? 'CT' : 'T', type }),
      kind: 'notime',
      type: 'round-end',
    };
  }
  if (winnerRaw) {
    return { text: t('log.roundEndShort', { w: winnerIsCt ? 'CT' : 'T' }), kind: 'notime', type: 'round-end' };
  }
  // nothing recognizable: still emit a separator, plus the raw shape when we
  // have it so the diagnostic log can pin the exact field names
  const raw = item ? ` ${JSON.stringify(item).slice(0, 80)}` : '';
  return { text: `${t('log.roundEndShort', { w: '?' })}${raw}`, kind: 'notime', type: 'round-end' };
}

/** Site, planter and the players alive at the plant all come with the real event. */
function bombPlantedLine(v: Record<string, unknown>): LogLine {
  const site = str(v.bombSite);
  const nick = str(v.playerNick ?? v.playerName);
  const ct = v.ctPlayers;
  const terrorists = v.tPlayers;
  const text =
    site && nick && typeof ct === 'number' && typeof terrorists === 'number'
      ? t('log.bombPlantedBy', { site, p: nick, ct, t: terrorists })
      : t('log.bombPlanted');
  return { text, kind: 'bomb', type: 'bomb' };
}

/** An Assist event as far as it can be paired: null without a killEventId or an assister. */
function pairAssist(item: LogItem): Assist | null {
  const v = valueOf(item);
  const killEventId = idOf(v?.killEventId);
  const nick = str(v?.assisterNick ?? v?.assister ?? v?.playerNick ?? v?.nick ?? v?.playerName);
  return killEventId !== null && nick ? { killEventId, nick } : null;
}

/**
 * Stateful formatter: pairs assists with kills by id across batches and never
 * drops a real event (dedupe is by eventId / killEventId, never by text — the
 * old text rule swallowed 9 real kills of the 709-item capture that merely
 * repeated killer, victim and weapon).
 *
 * One instance per stream. The free `formatLogItems` below uses a shared one;
 * a page that re-renders a replay after a reconnect calls `reset()` first.
 */
export class KillLogFormatter {
  /** rendered kill lines by eventId, oldest first */
  private kills = new Map<number, RenderedKill>();
  /** assists whose kill has not been rendered yet, by killEventId */
  private pending = new Map<number, Assist>();

  /** Forget every rendered kill and pending assist (new socket, page cleared). */
  public reset(): void {
    this.kills.clear();
    this.pending.clear();
  }

  public format(items: LogItem[], startRound = 0): LogLine[] {
    // Pass 1 — index the batch before rendering anything: an assist may sit
    // before its kill in the array (the newest-first backlog), so a kill line
    // has to know its assists at the time it is created.
    const batchKills = new Set<number>();
    const batchAssists = new Map<number, Assist>();
    /** canonical assist item of the batch by killEventId (duplicates render nothing) */
    const assistItem = new Map<number, number>();
    items.forEach((item) => {
      if (!/kill/i.test(keyOf(item))) {
        return;
      }
      const id = idOf(valueOf(item)?.eventId);
      if (id !== null) {
        batchKills.add(id);
      }
    });
    items.forEach((item, index) => {
      if (!/assist/i.test(keyOf(item))) {
        return;
      }
      const assist = pairAssist(item);
      // dedupe by killEventId: an assist already carried or already on its kill line counts once
      if (!assist || batchAssists.has(assist.killEventId) || this.pending.has(assist.killEventId) || this.kills.get(assist.killEventId)?.assistedBy.has(assist.killEventId)) {
        return;
      }
      batchAssists.set(assist.killEventId, assist);
      assistItem.set(assist.killEventId, index);
    });

    const out: LogLine[] = [];
    // round block counter for zebra striping: live batches continue from the
    // previous batch's last round (startRound), reset batches start at 0.
    let round = startRound;
    const renderedNow = new Set<number>();
    const push = (line: LogLine): void => {
      // Warmup loops repeat the same "Match started" back to back — the one
      // announcement that may be collapsed. Round separators never are: each
      // one opens a block.
      const last = out[out.length - 1];
      if (last && line.type === 'match-start' && last.type === 'match-start' && last.text === line.text) {
        return;
      }
      line.round = round;
      out.push(line);
    };

    for (const [index, item] of items.entries()) {
      const key = keyOf(item);
      if (/^matchstarted$/i.test(key)) {
        round = 0; // new map: fresh block sequence
      }
      const v = valueOf(item);
      if (!key) {
        continue;
      }
      if (!v) {
        if (/roundend/i.test(key)) {
          // even a null/empty-valued RoundEnd must yield a separator
          push(roundEndLine({}, item));
          continue;
        }
        push({ text: key, kind: 'normal', type: 'other' });
        continue;
      }
      if (/^roundstart$/i.test(key) || /^restart$/i.test(key)) {
        const restart = /^restart$/i.test(key);
        round++;
        push({ text: t(restart ? 'log.restart' : 'log.roundStart'), kind: 'notime', type: restart ? 'restart' : 'round-start' });
        continue;
      }
      if (/kill/i.test(key)) {
        const id = idOf(v.eventId);
        if (id !== null && renderedNow.has(id)) {
          continue; // the same kill delivered twice in one batch
        }
        const previous = id !== null ? this.kills.get(id) : undefined;
        const assists = [...(previous?.line.assists ?? [])];
        const assistedBy = new Set(previous?.assistedBy ?? []);
        const take = (assist: Assist | undefined): void => {
          if (assist && !assistedBy.has(assist.killEventId)) {
            assistedBy.add(assist.killEventId);
            assists.push(assist.nick);
          }
        };
        // an assist that arrived before its kill (reordered batches) lands here
        if (id !== null) {
          take(this.pending.get(id));
          this.pending.delete(id);
          take(batchAssists.get(id));
        }
        const line = newKillLine(v, assists);
        push(line);
        if (id !== null) {
          renderedNow.add(id);
          this.remember(id, { line, assistedBy });
        }
        continue;
      }
      if (/assist/i.test(key)) {
        const assist = pairAssist(item);
        if (!assist) {
          push({ text: formatLogItem(item), kind: 'normal', type: 'other' }); // nothing to pair with
        } else if (assistItem.get(assist.killEventId) === index && !batchKills.has(assist.killEventId)) {
          const entry = this.kills.get(assist.killEventId);
          if (entry) {
            out.push(this.merge(entry, assist)); // its kill was rendered in an earlier batch
          } else {
            this.pending.set(assist.killEventId, assist); // carried until its kill arrives
          }
        }
        // otherwise the assist is already on the kill line of this batch, or is a duplicate of one that is
        continue;
      }
      if (/bombplanted/i.test(key)) {
        push(bombPlantedLine(v));
        continue;
      }
      if (/roundend/i.test(key)) {
        push(roundEndLine(v, item));
        continue;
      }
      const single = formatLogItem(item);
      if (single) {
        const type: LogLineType =
          key === 'PlayerJoin' ? 'join' : key === 'PlayerQuit' ? 'quit' : key === 'Suicide' ? 'suicide' : key === 'MatchStarted' ? 'match-start' : 'other';
        push({ text: single, kind: 'normal', type });
      }
    }
    this.sweepPending();
    return out;
  }

  private remember(id: number, entry: RenderedKill): void {
    this.kills.delete(id);
    this.kills.set(id, entry);
    if (this.kills.size > RETAINED_KILLS) {
      this.kills.delete(this.kills.keys().next().value as number);
    }
  }

  /** The revised line for a kill an earlier batch already returned. */
  private merge(entry: RenderedKill, assist: Assist): LogLine {
    if (!entry.assistedBy.has(assist.killEventId)) {
      entry.assistedBy.add(assist.killEventId);
      entry.line.assists = [...(entry.line.assists ?? []), assist.nick];
      entry.line.text = killText(entry.line);
    }
    return { ...entry.line, kind: 'notime', type: 'assist-merged' };
  }

  /**
   * Bound of the carry: an assist is dropped once its kill is older than
   * everything still remembered (it can no longer land on a visible line),
   * and never more than a handful is kept.
   */
  private sweepPending(): void {
    const oldest = this.kills.keys().next().value;
    if (oldest !== undefined) {
      for (const id of [...this.pending.keys()]) {
        if (id < oldest) {
          this.pending.delete(id);
        }
      }
    }
    while (this.pending.size > MAX_PENDING_ASSISTS) {
      this.pending.delete(Math.min(...this.pending.keys()));
    }
  }
}

const shared = new KillLogFormatter();

/**
 * Format one log batch as display lines (stateful across calls: assists of a
 * later batch are paired with the kill lines returned earlier).
 */
export function formatLogItems(items: LogItem[], startRound = 0): LogLine[] {
  return shared.format(items, startRound);
}

export function formatLogItem(item: LogItem): string {
  const [key, value] = Object.entries(item)[0] ?? [];
  if (!key || !value || typeof value !== 'object') {
    return key ? String(key) : '';
  }
  const v = value as Record<string, unknown>;
  const nick = (x: unknown): string => String(x ?? '');
  switch (key) {
    case 'PlayerJoin':
      return t('log.join', { p: nick(v.playerNick) });
    case 'PlayerQuit':
      return t('log.quit', { p: nick(v.playerNick) });
    case 'MatchStarted':
      return t('log.matchStart', { map: nick(v.map).replace(/^de_/, '') });
    case 'RoundEnd':
      return roundEndLine(v, item).text;
    case 'Restart':
      return t('log.restart');
    case 'Suicide':
      return t('log.suicide', { p: nick(v.playerNick), w: nick(v.weapon) });
    case 'BombPlanted':
      return bombPlantedLine(v).text;
    case 'BombDefused':
      return t('log.bombDefused');
    default: {
      if (/kill/i.test(key)) {
        return newKillLine(v, []).text;
      }
      if (/assist/i.test(key)) {
        return t('log.assist', { a: nick(v.assisterNick ?? v.assister) });
      }
      return `${key} ${JSON.stringify(v).slice(0, 140)}`;
    }
  }
}
