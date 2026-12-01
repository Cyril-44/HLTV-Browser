import { mergeMatchMaps } from '../../hltv/liveState';
import type { MatchDetail } from '../../hltv/types';
import { t, webviewStrings } from '../../i18n';
import { formatDateTime } from '../../util/time';
import { escapeHtml, shellHtml } from '../webviewCommon';
import { isSingleMap, type MapView, MISSING, scoreView, teamLabel } from './scoreView';
import { MATCH_SCRIPT, MATCH_STYLE } from './webview';

/** JSON embedded in a <script>: "<" is escaped so no data can close the tag. */
function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/** "76.9" → "76.9 %"; null → "—" (the page prints "-" where it has no data). */
function chanceText(p: number | null): string {
  return p === null ? MISSING : `${p} %`;
}

/** Inner markup of one map card; the page script creates appended cards from the same string. */
const CARD_HTML =
  '<span class="map-card-name"><span class="map-ord"></span><span class="nm"></span></span>' +
  '<span class="map-card-score"><span class="s1"></span><span class="sep"> - </span><span class="s2"></span></span>' +
  '<span class="badge" hidden></span>' +
  '<span class="map-card-sub" hidden><span class="halves"></span><span class="map-winner" hidden></span></span>';

function cardHtml(m: MapView): string {
  return `<div class="map-card ${m.cls}" data-ordinal="${m.ordinal}" data-name="${escapeHtml(m.name)}">${CARD_HTML}</div>`;
}

export function renderMatchPage(d: MatchDetail, gen: number, cspSource: string, url: string): { title: string; html: string } {
  const view = scoreView(d, mergeMatchMaps(d, null, {}, Date.now()));
  const team1 = teamLabel(d.team1.name);
  const team2 = teamLabel(d.team2.name);
  const p: string[] = [];

  p.push('<div class="match-page">');
  // adopted by the shell into the toolbar title; it carries no score, so it can never disagree with one
  p.push(`<h1>${escapeHtml(team1)} vs ${escapeHtml(team2)}</h1>`);

  // ---- header block: event · stage · format · start time + phase badge, then the teams and the series ----
  const meta = [d.event.name, d.stage, d.format, d.startTime ? formatDateTime(d.startTime) : ''].filter(Boolean);
  p.push(
    `<div class="match-meta"><span class="meta">${meta.map(escapeHtml).join(' · ')}</span>` +
      `<span id="phaseBadge" class="badge ${view.phase.cls}">${escapeHtml(view.phase.text)}</span></div>`,
  );
  const caption = isSingleMap(d) ? t('match.seriesMapScore') : t('match.seriesMaps');
  p.push(
    `<div class="series"><div class="series-team t1">${escapeHtml(team1)}</div>` +
      `<div class="series-mid"><span id="seriesScore" class="score-big">${escapeHtml(view.series)}</span><span class="series-cap">${escapeHtml(caption)}</span></div>` +
      `<div class="series-team t2">${escapeHtml(team2)}</div></div>`,
  );

  // ---- current map block: filled by the page script from the same score state ----
  p.push(
    '<div class="card current-map" id="currentMap" hidden><div class="cm-top"><span class="cm-map" id="cmMap"></span>' +
      '<span class="badge" id="cmBadge" hidden></span></div>' +
      '<div class="cm-body"><span id="cmScore" class="score-big"></span><span class="meta" id="cmRound"></span></div></div>',
  );

  // ---- map cards: built once, keyed by data-ordinal, updated in place ----
  p.push(`<section class="section"><h2 class="section-title">${escapeHtml(t('match.maps'))}</h2><div class="map-cards" id="mapCards">`);
  for (const m of view.maps) {
    p.push(cardHtml(m));
  }
  p.push('</div></section>');

  // ---- live scoreboard + game log (only while HLTV runs a scoreboard) ----
  if (d.live) {
    const legend = ['log.tagHs', 'log.tagWb', 'log.tagSb', 'log.tagNs', 'log.tagBl', 'log.tagAir', 'log.tagAssist'].map((k) => escapeHtml(t(k))).join(' · ');
    p.push(
      `<section class="section" id="liveSection"><h2 class="section-title">${escapeHtml(t('match.liveSection'))} ` +
        `<span class="status-indicator" id="liveStatus" aria-live="polite">${escapeHtml(t('match.conn.connecting'))}</span></h2>` +
        `<p class="conn-notice" id="connNotice" hidden><span id="connNoticeText">${escapeHtml(t('match.conn.notice'))}</span>` +
        `<button type="button" class="btn btn-primary" id="reconnectBtn">${escapeHtml(t('match.conn.retry'))}</button></p>` +
        `<div class="round-line"><span id="rlRound"></span><span id="rlState"></span>` +
        `<span class="badge" id="rlBomb" hidden>${escapeHtml(t('log.bombPlanted'))}</span>` +
        `<span class="badge" id="rlPaused" hidden>${escapeHtml(t('match.paused'))}</span><span id="roundClock"></span></div>` +
        '<div id="roundHistory"></div>' +
        `<div class="btnrow sb-tools"><span class="muted sb-hint" id="sbHint">${escapeHtml(t('card.waitingData'))}</span>` +
        `<button type="button" class="btn" id="sbDetails" aria-pressed="false">${escapeHtml(t('match.details'))}</button></div>` +
        '<div id="playerTable" class="table-scroll scroll-x"></div>' +
        `<h3>${escapeHtml(t('match.gameLog'))}</h3><p class="meta log-legend">${legend}</p><div class="logbox" id="logbox"></div></section>`,
    );
  }

  // ---- the real veto ----
  if (d.vetoes.length) {
    p.push(
      `<section class="section"><h2 class="section-title">${escapeHtml(t('match.veto'))}</h2><ol class="veto-list">` +
        d.vetoes.map((v) => `<li>${escapeHtml(v.replace(/^\d+\.\s*/, ''))}</li>`).join('') +
        '</ol></section>',
    );
  }

  // ---- veto simulation (sponsored), community poll, map stats ----
  const sim = d.vetoSimulation;
  if (sim && (sim.alternatives.length || sim.mapChances.length)) {
    p.push(
      `<section class="section"><h2 class="section-title">${escapeHtml(t('match.vetoSimulation'))} ` +
        `<span class="section-sub">${escapeHtml(t('match.simSub'))}</span></h2>`,
    );
    if (sim.alternatives.length) {
      p.push('<div class="btnrow" role="group">');
      sim.alternatives.forEach((alt, i) => {
        const chance = sim.startChance[alt.team - 1];
        const label = chance === null ? (alt.team === 2 ? team2 : team1) : t('match.starts', { team: alt.team === 2 ? team2 : team1, p: chance });
        p.push(
          `<button type="button" class="btn sim-tab${i === 0 ? ' active' : ''}" data-alt="${i}" aria-pressed="${i === 0}">${escapeHtml(label)}</button>`,
        );
      });
      p.push('</div><div class="card">');
      sim.alternatives.forEach((alt, i) => {
        p.push(`<div class="sim-alt" data-alt="${i}"${i === 0 ? '' : ' hidden'}><ol class="sim-steps">`);
        for (const step of alt.steps) {
          p.push(
            `<li><span>${escapeHtml(step.text.replace(/^\d+\.\s*/, ''))}</span>` +
              `<span class="num sim-chance${step.chance === null ? ' muted' : ''}">${escapeHtml(chanceText(step.chance))}</span></li>`,
          );
        }
        p.push(`</ol><p class="meta">${escapeHtml(alt.mapsLine)}</p></div>`);
      });
      p.push('</div>');
    }
    if (sim.mapChances.length) {
      p.push(`<h3>${escapeHtml(t('match.mapChances'))}</h3><div class="chance-list">`);
      for (const mc of sim.mapChances) {
        const width = mc.chance === null ? '' : ` style="width:${Math.max(0, Math.min(100, mc.chance))}%"`;
        p.push(
          `<div class="chance-row"><span class="chance-map">${escapeHtml(mc.map)}</span>` +
            `<span class="chance-bar" aria-hidden="true"><i${width}></i></span>` +
            `<span class="num${mc.chance === null ? ' muted' : ''}">${escapeHtml(chanceText(mc.chance))}</span></div>`,
        );
      }
      p.push('</div>');
    }
    p.push('</section>');
  }
  const poll = d.pickAWinner;
  if (poll) {
    // the two shares of one bar, proportional to each other; both null → an empty bar
    const pollTeam1 = poll.team1.trim() || team1;
    const pollTeam2 = poll.team2.trim() || team2;
    const known = poll.pct1 !== null || poll.pct2 !== null;
    const sum = (poll.pct1 ?? 0) + (poll.pct2 ?? 0);
    const width = (x: number | null): number => (sum > 0 ? ((x ?? 0) / sum) * 100 : 0);
    const label = `${t('match.pollLabel', { team: pollTeam1, p: chanceText(poll.pct1) })}, ${t('match.pollLabel', { team: pollTeam2, p: chanceText(poll.pct2) })}`;
    p.push(
      `<section class="section"><h2 class="section-title">${escapeHtml(t('match.pickAWinner'))} <span class="section-sub">${escapeHtml(t('match.pollSub'))}</span></h2>` +
        `<div class="poll"${known ? ` role="img" aria-label="${escapeHtml(label)}"` : ''}>` +
        `<div class="poll-row"><span>${escapeHtml(pollTeam1)}</span><span class="num">${escapeHtml(chanceText(poll.pct1))}</span></div>` +
        `<div class="poll-bar" aria-hidden="true"><i class="t1" style="width:${width(poll.pct1)}%"></i><i class="t2" style="width:${width(poll.pct2)}%"></i></div>` +
        `<div class="poll-row"><span>${escapeHtml(pollTeam2)}</span><span class="num">${escapeHtml(chanceText(poll.pct2))}</span></div></div></section>`,
    );
  }
  const statTabs = d.mapStats ?? [];
  if (statTabs.length) {
    const metricKey = { win: 'match.metricWin', pick: 'match.metricPick', ban: 'match.metricBan' } as const;
    const sampleKey = { win: 'match.sampleMaps', pick: 'match.samplePossibilities', ban: 'match.samplePossibilities' } as const;
    const statTeam1 = statTabs[0].team1.trim() || team1;
    const statTeam2 = statTabs[0].team2.trim() || team2;
    p.push(
      `<section class="section"><h2 class="section-title">${escapeHtml(t('match.mapStats'))} <span class="section-sub">${escapeHtml(t('match.mapStatsSub'))}</span></h2>` +
        '<div class="btnrow" role="group">',
    );
    statTabs.forEach((tab, i) => {
      p.push(
        `<button type="button" class="btn ms-tab${i === 0 ? ' active' : ''}" data-metric="${tab.metric}" aria-pressed="${i === 0}">${escapeHtml(t(metricKey[tab.metric]))}</button>`,
      );
    });
    p.push('</div>');
    statTabs.forEach((tab, i) => {
      p.push(
        `<div class="table-scroll ms-panel" data-metric="${tab.metric}"${i === 0 ? '' : ' hidden'}><table><thead>` +
          `<tr><th>${escapeHtml(t('match.thMap'))}</th><th class="num" colspan="2">${escapeHtml(statTeam1)}</th><th class="num" colspan="2">${escapeHtml(statTeam2)}</th></tr>` +
          `<tr><th></th><th class="num">${escapeHtml(t(metricKey[tab.metric]))}</th><th class="num">${escapeHtml(t(sampleKey[tab.metric]))}</th>` +
          `<th class="num">${escapeHtml(t(metricKey[tab.metric]))}</th><th class="num">${escapeHtml(t(sampleKey[tab.metric]))}</th></tr></thead><tbody>`,
      );
      for (const row of tab.rows) {
        p.push(
          `<tr><td>${escapeHtml(row.map)}</td>` +
            `<td class="num${row.team1.pct === null ? ' muted' : ''}">${escapeHtml(chanceText(row.team1.pct))}</td><td class="num muted">${row.team1.sample ?? MISSING}</td>` +
            `<td class="num${row.team2.pct === null ? ' muted' : ''}">${escapeHtml(chanceText(row.team2.pct))}</td><td class="num muted">${row.team2.sample ?? MISSING}</td></tr>`,
        );
      }
      p.push('</tbody></table></div>');
    });
    p.push('</section>');
  }

  // ---- stats with filters ----
  if (Object.keys(d.stats).length) {
    p.push(
      `<section class="section"><h2 class="section-title">${escapeHtml(t('match.playerStats'))} ` +
        `<span class="section-sub">${escapeHtml(t('match.statsSub'))}</span></h2>`,
    );
    p.push('<div class="btnrow">');
    p.push(`<span class="muted">${escapeHtml(t('match.side'))}</span>`);
    p.push(`<button type="button" data-side="both" class="btn active side-btn" aria-pressed="true">${escapeHtml(t('match.both'))}</button>`);
    p.push('<button type="button" data-side="t" class="btn side-btn" aria-pressed="false">T</button>');
    p.push('<button type="button" data-side="ct" class="btn side-btn" aria-pressed="false">CT</button>');
    p.push(`<span class="muted stats-eco">${escapeHtml(t('match.eco'))}</span>`);
    p.push(`<button type="button" id="ecoBtn" class="btn" data-on="0" aria-pressed="false">${escapeHtml(t('match.ecoOff'))}</button>`);
    p.push('</div>');
    if (d.statMaps.length > 1) {
      p.push(`<div class="btnrow"><span class="muted">${escapeHtml(t('match.mapLabel'))}</span>`);
      for (const m of d.statMaps) {
        p.push(
          `<button type="button" class="btn map-btn${m.id === 'all' ? ' active' : ''}" data-map="${escapeHtml(m.id)}" aria-pressed="${m.id === 'all'}">${escapeHtml(m.name)}</button>`,
        );
      }
      p.push('</div>');
    }
    p.push('<div id="statsArea" class="table-scroll scroll-x"></div></section>');
  }

  // ---- lineups ----
  if (d.lineups.length) {
    p.push(`<section class="section"><h2 class="section-title">${escapeHtml(t('match.lineups'))}</h2><div class="lineups">`);
    for (const lu of d.lineups) {
      p.push(
        `<div class="lineup"><div class="team-head">${escapeHtml(lu.team)}</div><ul>` +
          lu.players.map((pl) => `<li>${escapeHtml(pl.nick)} <span class="muted">(${escapeHtml(pl.fullName)})</span></li>`).join('') +
          '</ul></div>',
      );
    }
    p.push('</div></section>');
  }

  // ---- recent matches of each side ----
  if (d.pastMatches.length) {
    p.push(`<section class="section"><h2 class="section-title">${escapeHtml(t('match.past'))}</h2>`);
    for (const side of d.pastMatches) {
      p.push(
        `<h3 class="sub-team">${escapeHtml(side.team)}</h3><div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('match.thOpponent'))}</th>` +
          `<th>${escapeHtml(t('match.thWhen'))}</th><th>${escapeHtml(t('match.thMap'))}</th><th class="num">${escapeHtml(t('match.thScore'))}</th></tr></thead><tbody>`,
      );
      for (const m of side.matches) {
        const scoreClass = m.won === true ? 'won' : m.won === false ? 'lost' : '';
        const name = m.url ? `<a href="#" class="matchlink" data-url="${escapeHtml(m.url)}">${escapeHtml(m.opponent)}</a>` : escapeHtml(m.opponent);
        p.push(`<tr><td>${name}</td><td class="muted">${escapeHtml(m.timeAgo)}</td><td>${escapeHtml(m.format)}</td><td class="num ${scoreClass}">${escapeHtml(m.score)}</td></tr>`);
      }
      p.push('</tbody></table></div>');
    }
    p.push('</section>');
  }

  // ---- head to head ----
  if (d.headToHead) {
    const h2h = d.headToHeadSummary ?? { wins1: 0, overtimes: 0, wins2: 0 };
    p.push(`<section class="section"><h2 class="section-title">${escapeHtml(t('match.headToHead'))}</h2>`);
    if (!d.headToHead.length) {
      // never met: the banner would only count zeros
      p.push(`<p class="meta">${escapeHtml(t('match.h2hNone'))}</p>`);
    } else {
      p.push(
        `<div class="h2h-sum"><span class="h2h-side"><strong>${escapeHtml(team1)}</strong> <span class="num">${h2h.wins1} ${escapeHtml(t('match.h2hWins'))}</span></span>` +
          `<span class="h2h-ot">${h2h.overtimes} ${escapeHtml(t('match.h2hOvertimes'))}</span>` +
          `<span class="h2h-side"><span class="num">${h2h.wins2} ${escapeHtml(t('match.h2hWins'))}</span> <strong>${escapeHtml(team2)}</strong></span></div>`,
      );
      // the listing prints one score per map ("10 - 13"); the winner's number is the one marked on the page
      const split = (score: string): [string, string] | null => {
        const m = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(score);
        return m ? [m[1], m[2]] : null;
      };
      p.push(
        `<div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('match.thDate'))}</th><th>${escapeHtml(t('match.thEvent'))}</th>` +
          `<th>${escapeHtml(t('match.thMap'))}</th><th class="num">${escapeHtml(team1)}</th><th class="num">${escapeHtml(team2)}</th></tr></thead><tbody>`,
      );
      for (const row of d.headToHead) {
        const parts = split(row.score);
        const cell = (n: string, side: 1 | 2): string => (row.winner === side ? `<b class="won">${escapeHtml(n)}</b>` : escapeHtml(n));
        const event = row.url ? `<a href="#" class="matchlink" data-url="${escapeHtml(row.url)}">${escapeHtml(row.event)}</a>` : escapeHtml(row.event);
        p.push(
          `<tr><td class="muted">${escapeHtml(row.date)}</td><td>${event}</td><td>${escapeHtml(row.mapOrFormat)}</td>` +
            `<td class="num">${parts ? cell(parts[0], 1) : escapeHtml(row.score)}</td><td class="num">${parts ? cell(parts[1], 2) : ''}</td></tr>`,
        );
      }
      p.push('</tbody></table></div>');
    }
    p.push('</section>');
  }
  p.push('</div>');

  const str = {
    ...webviewStrings(),
    roundOf: t('match.roundOf'),
    roundLive: t('match.round.live'),
    roundFreeze: t('match.round.freeze'),
    roundOver: t('match.round.over'),
    paused: t('match.paused'),
    colWeapon: t('match.weaponCol'),
    colGear: t('match.col.gear'),
    colValue: t('match.col.value'),
    colEntryK: t('match.col.entryK'),
    colEntryD: t('match.col.entryD'),
    colMulti: t('match.col.multiKill'),
    colOneOnX: t('match.col.oneOnX'),
    colFlash: t('match.col.flash'),
    colTrades: t('match.col.trades'),
    aliveOf: t('match.aliveOf'),
    roundLabel: t('match.roundHistory'),
    roundWonTip: t('match.roundWonTip'),
    roundLostTip: t('match.roundLostTip'),
    connLive: t('match.conn.live'),
    connConnecting: t('match.conn.connecting'),
    connReconnecting: t('match.conn.reconnecting'),
    connStale: t('match.conn.stale'),
    connOffline: t('match.conn.offline'),
    refreshing: t('match.refreshing'),
  };
  const data = { gen, team1: { id: d.team1.id, name: team1 }, team2: { id: d.team2.id, name: team2 }, view };
  const script = [
    `const STR = ${jsonForScript(str)};`,
    `const DATA = ${jsonForScript(data)};`,
    `const CARD_HTML = ${jsonForScript(CARD_HTML)};`,
    `const MISSING = ${jsonForScript(MISSING)};`,
    `const statsData = ${jsonForScript(d.stats)};`,
    MATCH_SCRIPT,
  ].join('\n');
  const title = `${team1} vs ${team2}`;
  const html = shellHtml(
    `${title} | HLTV`,
    p.join('') + `<style>${MATCH_STYLE}</style><script>${script}</script>`,
    cspSource,
    url,
  );
  return { title, html };
}
