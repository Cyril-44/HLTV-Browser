// Browser-side script and styles for the match detail page.
export const MATCH_SCRIPT = String.raw`
// ---- helpers ----
function esc(s) { const d = document.createElement('div'); d.textContent = s ?? ''; return d.innerHTML; }
function byId(id) { return document.getElementById(id); }
function setText(el, text) { if (el && el.textContent !== text) el.textContent = text; }
function show(el, on) { if (el && el.hidden === on) el.hidden = !on; }
function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, function (m, k) { return k in values ? String(values[k]) : m; });
}
function norm(wire) { return String(wire || '').trim().toLowerCase().replace(/^de_/, ''); }
function sameMap(a, b) { const x = norm(a); return x !== '' && x === norm(b); }
function clockOf(ms) { return new Date(ms).toTimeString().slice(0, 8); }
function post(msg) { const api = typeof vsApi === 'function' ? vsApi() : null; if (api) api.postMessage(msg); }

// ---- player stats: all three side variants are embedded in the page data, so
// switching is a pure client-side filter ----
function statTables(mapId, side) {
  const tables = (statsData[mapId] || []).filter(function (t) { return t.side === side; });
  if (!tables.length) return '<p class="meta">' + esc(STR.noSideData) + '</p>';
  return tables.map(function (t) {
    let h = '<table><thead><tr><th>' + esc(t.team) + '</th><th class="trad num">K-D</th><th class="eco num">eK-eD</th><th class="num">Swing</th><th class="trad num">ADR</th><th class="eco num">eADR</th><th class="trad num">KAST</th><th class="eco num">eKAST</th><th class="num">Rating</th></tr></thead><tbody>';
    for (const r of t.rows) {
      h += '<tr><td>' + esc(r.nick) + '</td>'
        + td(r.kd, 'trad') + td(r.ekd, 'eco') + td(r.swing, '')
        + td(r.adr, 'trad') + td(r.eadr, 'eco')
        + td(r.kast, 'trad') + td(r.ekast, 'eco')
        + '<td class="num ' + ratingClass(r.rating) + '">' + esc(r.rating) + '</td></tr>';
    }
    return h + '</tbody></table>';
  }).join('');
}
function td(v, cls) { return '<td class="num ' + cls + '">' + esc(v || '-') + '</td>'; }
function ratingClass(v) { const n = parseFloat(v); if (isNaN(n)) return ''; return n >= 1.05 ? 'ratingPositive' : n <= 0.95 ? 'ratingNegative' : 'ratingNeutral'; }
function renderStats() {
  const area = byId('statsArea');
  if (!area) return;
  const activeMap = document.querySelector('.map-btn.active')?.dataset.map || 'all';
  const activeSide = document.querySelector('.side-btn.active')?.dataset.side || 'both';
  area.innerHTML = statTables(activeMap, activeSide);
}
function segmented(selector, onPick) {
  const buttons = Array.prototype.slice.call(document.querySelectorAll(selector));
  buttons.forEach(function (b) {
    b.addEventListener('click', function () {
      buttons.forEach(function (x) {
        const on = x === b;
        x.classList.toggle('active', on);
        x.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      onPick(b);
    });
  });
}
segmented('.map-btn', renderStats);
segmented('.side-btn', renderStats);
byId('ecoBtn')?.addEventListener('click', function (e) {
  const btn = e.currentTarget;
  const on = btn.dataset.on === '1';
  btn.dataset.on = on ? '0' : '1';
  btn.textContent = on ? STR.ecoOff : STR.ecoOn;
  btn.classList.toggle('active', !on);
  btn.setAttribute('aria-pressed', on ? 'false' : 'true');
  document.body.classList.toggle('eco', !on);
});
// veto simulation (which team starts) and map stats (win / pick / ban) tabs
function tabPanels(tabSelector, panelSelector, key) {
  segmented(tabSelector, function (b) {
    document.querySelectorAll(panelSelector).forEach(function (pnl) { pnl.hidden = pnl.dataset[key] !== b.dataset[key]; });
  });
}
tabPanels('.sim-tab', '.sim-alt', 'alt');
tabPanels('.ms-tab', '.ms-panel', 'metric');

// ---- the merged score: series, phase, current map block, map cards ----
// Every score message carries the same state the host merged; the page only
// applies it. Cards are keyed by data-ordinal, built once, updated in place.
let view = DATA.view;
const cards = new Map();
function wrapCard(el) {
  return { el: el, ord: el.querySelector('.map-ord'), nm: el.querySelector('.nm'), s1: el.querySelector('.s1'), sep: el.querySelector('.sep'), s2: el.querySelector('.s2'),
    badge: el.querySelector('.badge'), sub: el.querySelector('.map-card-sub'), halves: el.querySelector('.halves'), winner: el.querySelector('.map-winner') };
}
function updateCard(vm) {
  let c = cards.get(vm.ordinal);
  if (!c) {
    const el = document.createElement('div');
    el.innerHTML = CARD_HTML;
    byId('mapCards').appendChild(el);
    cards.set(vm.ordinal, c = wrapCard(el));
  }
  c.el.className = 'map-card ' + vm.cls;
  c.el.dataset.ordinal = String(vm.ordinal);
  if (c.el.dataset.name !== vm.name) c.el.dataset.name = vm.name;
  setText(c.ord, vm.ordinal);
  setText(c.nm, vm.name);
  // "13 - 7", "13 - —", or the lone "—" while nothing is known
  setText(c.s1, vm.blank ? MISSING : vm.s1);
  setText(c.sep, vm.blank ? '' : ' - ');
  setText(c.s2, vm.blank ? '' : vm.s2);
  c.s1.className = 's1' + (vm.winner === 1 ? ' won' : '');
  c.s2.className = 's2' + (vm.winner === 2 ? ' won' : '');
  if (vm.badge) {
    c.badge.className = 'badge ' + vm.badge.cls;
    setText(c.badge, vm.badge.text);
    show(c.badge, true);
  } else {
    show(c.badge, false);
  }
  setText(c.halves, vm.halves);
  setText(c.winner, vm.won);
  show(c.winner, vm.won !== '');
  show(c.sub, vm.halves !== '' || vm.won !== '');
}
function applyScore(m) {
  view = m.view;
  setText(byId('seriesScore'), view.series);
  const phase = byId('phaseBadge');
  phase.className = 'badge ' + view.phase.cls;
  setText(phase, view.phase.text);
  const cur = view.current;
  show(byId('currentMap'), !!cur);
  if (cur) {
    setText(byId('cmMap'), cur.map);
    setText(byId('cmScore'), cur.s1 + ' : ' + cur.s2);
    const b = byId('cmBadge');
    b.className = 'badge ' + cur.badge.cls;
    setText(b, cur.badge.text);
    show(b, true);
    setText(byId('cmRound'), roundText(cur.name));
  }
  view.maps.forEach(updateCard);
  Array.from(cards.keys()).forEach(function (ordinal) {
    if (!view.maps.some(function (vm) { return vm.ordinal === ordinal; })) { cards.get(ordinal).el.remove(); cards.delete(ordinal); }
  });
}

// ---- round / bomb countdown ----
// Base value + timestamp, ticked locally. A scoreboard frame is authoritative:
// roundTimeRemainingMS is the round clock while the round runs, the bomb
// countdown once clockIsBombTimer, and 0 (nothing to count) while the round is
// frozen or over. The log flags in prependLog are the fallback of a stream
// that carries no scoreboard frames.
let clock = null; // { ms, at }
// The round-clock text at the moment of the plant — BombPlanted lines are
// stamped with THIS (the round time when the bomb went down), not the
// subsequent 40s bomb countdown.
let plantClockText = null;
function setClock(ms) { clock = { ms: ms, at: Date.now() }; renderClock(); }
function clearClock() { clock = null; renderClock(); }
function clockText() {
  if (!clock) return '';
  const ms = Math.max(0, clock.ms - (Date.now() - clock.at));
  const sec = Math.ceil(ms / 1000);
  // rounds last at most 1:55 — no minute padding
  return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
}
function renderClock() { setText(byId('roundClock'), clock ? clockText() : ''); }
setInterval(renderClock, 250);

// ---- live scoreboard ----
// Scoreboard frames arrive ≈18 times per second and each one is a full
// snapshot. The newest is rendered once per animation frame; rows are keyed by
// dbId (the wire order changes from frame to frame), reordered only when the
// order really changes, rebuilt only when the player set changes, and a cell
// is touched only when its value did.
// Column order is priority order: the weapon and its gear come right after the
// player, so they stay in view in a narrow panel. The columns flagged 'opt'
// are dropped there (the table gets the class 'sb-compact'); 'adv' ones only
// show on request ("details").
const COLS = [
  { k: 'name' }, { k: 'weapon' }, { k: 'gear' }, { k: 'k', h: 'K' }, { k: 'a', h: 'A' }, { k: 'd', h: 'D' }, { k: 'adr', h: 'ADR' },
  { k: 'money', h: '$' }, { k: 'state' }, { k: 'hp', h: 'HP', opt: 1 }, { k: 'hs', h: 'HS%', opt: 1 }, { k: 'eq', opt: 1 },
  { k: 'kast', h: 'KAST', adv: 1 }, { k: 'ek', adv: 1 }, { k: 'ed', adv: 1 }, { k: 'multi', adv: 1 }, { k: 'x', adv: 1 }, { k: 'flash', adv: 1 }, { k: 'trades', adv: 1 },
];
const COL_LABEL = { name: 'playerCol', weapon: 'colWeapon', gear: 'colGear', eq: 'colValue', state: 'stateCol', ek: 'colEntryK', ed: 'colEntryD', multi: 'colMulti', x: 'colOneOnX', flash: 'colFlash', trades: 'colTrades' };
const COMPACT_BELOW = 640; // px of table host width
let board = null; // newest scoreboard snapshot
let sb = null; // { table, blocks: [team1, team2] }
let showAdv = false;
let compact = false;
function colClass(c) { return (c.k === 'name' ? '' : 'num ') + (c.adv ? 'sb-adv' : '') + (c.opt ? ' sb-opt' : ''); }
// the team header spans the stat columns up to the alive count and the score
function applyLayout() {
  if (!sb) return;
  const visible = COLS.filter(function (c) { return !c.adv && !(compact && c.opt); }).length;
  for (const b of sb.blocks) b.team.colSpan = Math.max(1, visible - 2);
}
function syncLayout(width) {
  const narrow = width < COMPACT_BELOW;
  if (sb) sb.table.classList.toggle('sb-compact', narrow);
  if (narrow === compact) return;
  compact = narrow;
  applyLayout();
}
function newTeamBlock(table) {
  const tbody = document.createElement('tbody');
  tbody.innerHTML = '<tr class="team-head"><th colspan="10" class="sb-team"><span class="sb-team-name"></span> <span class="side-badge"></span></th>' +
    '<th colspan="1" class="num sb-alive"></th><th colspan="1" class="num sb-score"></th></tr>';
  table.appendChild(tbody);
  return { tbody: tbody, team: tbody.querySelector('.sb-team'), teamName: tbody.querySelector('.sb-team-name'), side: tbody.querySelector('.side-badge'), alive: tbody.querySelector('.sb-alive'),
    score: tbody.querySelector('.sb-score'), ids: [], rows: new Map() };
}
function ensureTable() {
  if (sb) return sb;
  const table = document.createElement('table');
  table.className = 'ptable sb-table' + (showAdv ? ' show-adv' : '');
  table.innerHTML = '<thead><tr>' + COLS.map(function (c) {
    return '<th class="' + colClass(c) + '" data-col="' + c.k + '">' + esc(c.h || STR[COL_LABEL[c.k]]) + '</th>';
  }).join('') + '</tr></thead>';
  sb = { table: table, blocks: [newTeamBlock(table), newTeamBlock(table)] };
  const host = byId('playerTable');
  host.appendChild(table);
  // the panel may already be narrow when the table is built
  const width = host.clientWidth;
  syncLayout(width === undefined || width === null ? Infinity : width);
  applyLayout();
  show(byId('sbHint'), false);
  return sb;
}
function newRow(pid) {
  const tr = document.createElement('tr');
  tr.className = 'p-row';
  if (pid !== null) tr.dataset.pid = String(pid);
  for (const c of COLS) {
    const cell = document.createElement('td');
    cell.dataset.col = c.k;
    cell.className = c.k === 'name' ? 'sb-player' : 'num' + (c.adv ? ' sb-adv' : '') + (c.opt ? ' sb-opt' : '');
    tr.appendChild(cell);
  }
  return { tr: tr, cells: tr.children, vals: COLS.map(function () { return null; }), full: null, dead: null };
}
function keyOf(p) { return p.dbId === null ? 'steam:' + p.steamId + ':' + p.nick : 'id:' + p.dbId; }
// one string per column; the weapon is the wire name as it is, nothing when the wire sends none
function playerValues(p) {
  const gear = [];
  if (p.kevlar) gear.push(STR.gearKev);
  if (p.helmet) gear.push(STR.gearHelm);
  if (p.defuseKit) gear.push(STR.gearKit);
  // keyed by column: COLS is the one place that decides the order
  const v = {
    name: p.nick || p.name || MISSING,
    weapon: p.primaryWeapon || '',
    gear: gear.join(' '),
    k: String(p.kills), a: String(p.assists), d: String(p.deaths),
    adr: p.adr.toFixed(1),
    money: String(p.money),
    state: p.alive ? STR.alive : STR.dead,
    hp: p.alive ? String(p.hp) : MISSING,
    hs: p.kills > 0 ? Math.round((p.headshots * 100) / p.kills) + '%' : MISSING,
    eq: String(p.equipmentValue),
    kast: String(p.kast), ek: String(p.entryKills), ed: String(p.entryDeaths), multi: String(p.multiKillRounds), x: String(p.oneOnXWins), flash: String(p.flashAssists), trades: String(p.trades),
  };
  return COLS.map(function (c) { return v[c.k]; });
}
function updateTeam(block, team, fallbackName, isTeam1) {
  const ids = team.players.map(keyOf);
  const rows = block.rows;
  const structural = ids.length !== rows.size || ids.some(function (k) { return !rows.has(k); });
  if (structural) {
    rows.forEach(function (row, k) { if (ids.indexOf(k) < 0) { row.tr.remove(); rows.delete(k); } });
    ids.forEach(function (k) { if (!rows.has(k)) rows.set(k, newRow(k.indexOf('id:') === 0 ? Number(k.slice(3)) : null)); });
  }
  if (structural || ids.some(function (k, i) { return block.ids[i] !== k; })) {
    // the wire order moved: the same rows go back in the new order
    ids.forEach(function (k) { block.tbody.appendChild(rows.get(k).tr); });
    block.ids = ids;
  }
  team.players.forEach(function (p, i) {
    const row = rows.get(ids[i]);
    const vals = playerValues(p);
    for (let c = 0; c < vals.length; c++) {
      if (row.vals[c] !== vals[c]) { row.vals[c] = vals[c]; row.cells[c].textContent = vals[c]; }
    }
    if (row.dead !== !p.alive) {
      row.dead = !p.alive;
      row.tr.classList.toggle('p-alive', p.alive);
      row.tr.classList.toggle('p-dead', !p.alive);
      row.tr.classList.toggle('is-dead', !p.alive);
    }
    const full = p.name && p.name !== p.nick ? p.name : '';
    if (row.full !== full) { row.full = full; if (full) row.cells[0].title = full; else row.cells[0].removeAttribute('title'); }
  });
  // team header: name, the side it plays this half, players alive, and the round
  // score — the very number the map cards show for this map
  setText(block.teamName, team.name || fallbackName);
  const isCt = team === board.teams.ct;
  setText(block.side, isCt ? 'CT' : 'T');
  block.side.className = 'side-badge ' + (isCt ? 'side-ct' : 'side-t');
  setText(block.alive, fill(STR.aliveOf, { alive: team.players.filter(function (p) { return p.alive; }).length, n: team.players.length }));
  const cur = view.current;
  const merged = cur && sameMap(board.mapName, cur.name) ? (isTeam1 ? cur.s1 : cur.s2) : MISSING;
  setText(block.score, merged !== MISSING ? merged : String(team.score));
}
// Round number, state and clock of the round line.
// currentRound stays on the ended round through the freeze that follows it
// (measured: round 8 "ended" → "freezePeriod" still 8 → round 9 "started"), so
// the freeze is announced as the round about to begin.
function roundNo(b) { return b.roundState === 'freezePeriod' ? b.round + 1 : b.round; }
function stateLabel(b) {
  if (b.roundState === 'started') return STR.roundLive;
  if (b.roundState === 'freezePeriod') return STR.roundFreeze;
  return b.roundState ? (b.roundState === 'ended' ? STR.roundOver : b.roundState) : '';
}
function roundLabel(b) {
  const n = roundNo(b);
  return (n > 0 ? fill(STR.roundOf, { n: n }) + ' · ' : '') + stateLabel(b);
}
// the current-map block shows the round the scoreboard is on, when it is that map
function roundText(mapName) { return board && sameMap(board.mapName, mapName) ? roundLabel(board) : view.phase.text; }
function applyRoundLine(b) {
  const n = roundNo(b);
  setText(byId('rlRound'), n > 0 ? fill(STR.roundOf, { n: n }) : '');
  setText(byId('rlState'), stateLabel(b));
  show(byId('rlBomb'), !!b.bombPlanted);
  show(byId('rlPaused'), !!b.frozen);
}

// ---- round history: one row per TEAM ----
// The wire keys the histories by the side a team is on NOW: ctMatchHistory is
// the match so far of the team currently on the CT side, every half holding
// that team's rounds on whichever side it played them (the win types tell:
// "Terrorists_Win" in a firstHalf is a round won as T). Measured on three real
// boards: before the switch the two readings agree, after it the old
// "by the side of that half" reading swapped the first half between the teams.
// startingCtId only says which side a team started on, for the tooltips;
// overtime keeps the second half's sides.
let histSig = '';
function roundLetter(type) {
  const s = String(type || '').toLowerCase();
  if (!s || s === 'lost') return '';
  if (s.indexOf('defuse') >= 0 || s.indexOf('saved') >= 0) return 'S';
  if (s.indexOf('bomb') >= 0) return 'B'; // Target_Bombed (checked after defuse)
  if (s.indexOf('time') >= 0 || s.indexOf('expire') >= 0) return 'T';
  return 'K'; // elimination win
}
function renderHistory(b) {
  const el = byId('roundHistory');
  if (!el) return;
  const h = b.history;
  const ct = b.teams.ct;
  const tt = b.teams.t;
  const mappable = b.startingCtId !== null;
  // per team: the three arrays it played through, and its side in each
  const forTeam = function (team) {
    if (!mappable) return null;
    const startedCt = team.id === b.startingCtId;
    const own = team.id === ct.id ? h.ct : h.t;
    return [own.firstHalf, own.secondHalf, own.overtime || [], startedCt ? ['CT', 'T', 'T'] : ['T', 'CT', 'CT']];
  };
  const first = ct.id === DATA.team1.id ? ct : tt.id === DATA.team1.id ? tt : ct;
  const teams = [first, first === ct ? tt : ct];
  const per = teams.map(forTeam);
  const sig = JSON.stringify([b.startingCtId, teams.map(function (x) { return x.name; }), per.map(function (x) { return x ? x.slice(0, 3) : [h.ct, h.t]; })]);
  if (sig === histSig) return;
  histSig = sig;
  if (!per[0]) return; // no starting side: the letters could not be attributed to a team
  const cuts = per.map(function (x) { return [x[0].length, x[0].length + x[1].length]; });
  const n = Math.max(per[0][0].length + per[0][1].length + per[0][2].length, per[1][0].length + per[1][1].length + per[1][2].length);
  const isCut = function (i) { return cuts.some(function (c) { return c.indexOf(i) >= 0; }); };
  let html = '<table class="rhist"><colgroup><col style="width:104px">';
  for (let i = 0; i < n; i++) { if (isCut(i)) html += '<col style="width:6px">'; html += '<col style="width:18px">'; }
  html += '</colgroup><tr class="rh-num"><th>' + esc(STR.roundLabel) + '</th>';
  for (let i = 0; i < n; i++) { if (isCut(i)) html += '<td class="rh-gap"></td>'; html += '<td>' + (i + 1) + '</td>'; }
  html += '</tr>';
    // the side a team played in round i: its own first half, then the second, then overtime
    const sideAt = function (x, i) { return i < x[0].length ? x[3][0] : i < x[0].length + x[1].length ? x[3][1] : x[3][2]; };
    teams.forEach(function (team, ti) {
      const x = per[ti];
      const rounds = [].concat(x[0], x[1], x[2]);
      html += '<tr><th class="rh-team" title="' + esc(team.name) + '">' + esc(team.name) + '</th>';
      rounds.forEach(function (r, i) {
        if (isCut(i)) html += '<td class="rh-gap"></td>';
        const won = !!r.type && r.type !== 'lost';
        const tip = won
          ? fill(STR.roundWonTip, { n: i + 1, team: team.name, side: sideAt(x, i), type: r.type.replace(/_/g, ' '), k: r.survivingPlayers })
          : fill(STR.roundLostTip, { n: i + 1, team: team.name, side: sideAt(x, i), k: r.survivingPlayers });
      html += won ? '<td class="rh-w" title="' + esc(tip) + '">' + roundLetter(r.type) + '</td>'
        : '<td class="rh-x"' + (r.type ? ' title="' + esc(tip) + '"' : '') + '></td>';
    });
    html += '</tr>';
  });
  el.innerHTML = html + '</table>';
}

function applyClock(b) {
  if (b.roundState === 'started') {
    if (b.bombPlanted && clock && !plantClockText && clock.ms - (Date.now() - clock.at) > 40000) {
      plantClockText = clockText(); // the round clock just before the plant
    }
    setClock(b.clockIsBombTimer ? Math.min(b.roundTimeRemainingMS, 40000) : b.roundTimeRemainingMS);
  } else {
    plantClockText = null;
    clearClock();
  }
}
function renderBoard(b) {
  board = b;
  const t = ensureTable();
  const ct = b.teams.ct;
  const tt = b.teams.t;
  // team 1 keeps the first block all match long, whatever side it plays
  const first = ct.id === DATA.team1.id ? ct : tt.id === DATA.team1.id ? tt : ct;
  updateTeam(t.blocks[0], first, DATA.team1.name, true);
  updateTeam(t.blocks[1], first === ct ? tt : ct, DATA.team2.name, false);
  applyRoundLine(b);
  renderHistory(b);
  if (view.current) setText(byId('cmRound'), roundText(view.current.name));
}
// newest frame per animation frame; the timer is the safety net of a panel
// that is hidden and therefore not animating
let pendingBoard = null;
let rafId = 0;
let timerId = 0;
function flushBoard() {
  cancelAnimationFrame(rafId);
  clearTimeout(timerId);
  rafId = 0;
  timerId = 0;
  const b = pendingBoard;
  pendingBoard = null;
  if (b) renderBoard(b);
}
let boardMap = ''; // the map the per-map state below belongs to
function onBoard(m) {
  const b = m.board;
  if (!b || !b.teams) return;
  if (norm(b.mapName) !== boardMap) {
    // another map: nothing of the previous one may leak into this one
    boardMap = norm(b.mapName);
    histSig = '';
    const el = byId('roundHistory');
    if (el) el.innerHTML = '';
    plantClockText = null;
    clearClock();
  }
  applyClock(b); // in arrival order: a log line is stamped with the clock of its moment
  pendingBoard = b;
  if (!rafId) rafId = requestAnimationFrame(flushBoard);
  if (!timerId) timerId = setTimeout(flushBoard, 120);
}
byId('sbDetails')?.addEventListener('click', function (e) {
  const btn = e.currentTarget;
  showAdv = btn.getAttribute('aria-pressed') !== 'true';
  btn.setAttribute('aria-pressed', showAdv ? 'true' : 'false');
  btn.classList.toggle('active', showAdv);
  if (sb) sb.table.classList.toggle('show-adv', showAdv);
});
// the panel gets resized (dragged to the side bar, the window narrows): follow
if (typeof ResizeObserver === 'function' && byId('playerTable')) {
  new ResizeObserver(function (entries) { syncLayout(entries[0].contentRect.width); }).observe(byId('playerTable'));
}

// ---- game log: newest on top, zebra by round block ----
const LOG_CLASS = { kill: 'kill', 'assist-merged': 'kill', suicide: 'suicide', bomb: 'bomb', 'round-start': 'sep', 'round-end': 'sep', 'match-start': 'sep', restart: 'sep', join: 'sys', quit: 'sys' };
// killer + assists + weapon + flag tags + victim, from the line's own fields
function fillKill(el, l) {
  while (el.childNodes.length > 1) el.removeChild(el.lastChild); // the first span is the time stamp
  const add = function (cls, text) { const s = document.createElement('span'); s.className = cls; s.textContent = text; el.appendChild(s); return s; };
  add('log-k', l.killer || '?');
  (l.assists || []).forEach(function (a) { add('log-a', ' + ' + a); });
  if (l.weapon) add('log-w', ' [' + l.weapon + ']');
  if (l.flags && l.flags.length) {
    const f = add('log-f', ' (');
    l.flags.forEach(function (flag, i) {
      if (i) f.appendChild(document.createTextNode('/'));
      const tag = document.createElement('i');
      tag.textContent = flag;
      f.appendChild(tag);
    });
    f.appendChild(document.createTextNode(')'));
  }
  el.appendChild(document.createTextNode(' '));
  add('log-v', l.victim || '?');
}
// "[1:11] " before a line, "*[1:18] " before the bomb line, "*" without a clock
function logPrefix(l, reset, stampAtPlant) {
  if (l.kind === 'notime') return '';
  let stamp = '';
  if (!reset) stamp = l.kind === 'bomb' ? (stampAtPlant || plantClockText || clockText()) : clockText();
  if (l.kind === 'bomb') return stamp ? '*[' + stamp + '] ' : '*';
  return stamp ? '[' + stamp + '] ' : '';
}
function logLineEl(l, prefix) {
  const el = document.createElement('div');
  const kind = LOG_CLASS[l.type] || '';
  el.className = 'log-line' + (kind ? ' log-' + kind : '') + (l.type === 'kill' && l.killerSide ? ' log-' + l.killerSide.toLowerCase() : '') + ((l.round || 0) % 2 ? ' r1' : '');
  if (l.id != null) el.dataset.id = String(l.id);
  if (l.type === 'kill') {
    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = prefix;
    el.appendChild(time);
    fillKill(el, l);
  } else {
    el.textContent = prefix + l.text;
  }
  return el;
}
function prependLog(m) {
  const box = byId('logbox');
  if (!box || !m.lines) return;
  const reset = !!m.reset;
  if (reset) box.replaceChildren();
  // Freeze the round time BEFORE switching to the bomb countdown so the
  // BombPlanted line carries the round time at the plant.
  let stampAtPlant = null;
  if (m.bombPlanted && clock && clock.ms - (Date.now() - clock.at) > 40000) stampAtPlant = clockText();
  const frag = document.createDocumentFragment();
  for (const l of m.lines) {
    if (l.type === 'assist-merged' && l.id != null) {
      // a later batch paired an assist with a kill already on screen: update that line in place
      const el = box.querySelector('[data-id="' + l.id + '"]');
      if (el) fillKill(el, l);
      continue;
    }
    frag.prepend(logLineEl(l, logPrefix(l, reset, stampAtPlant)));
  }
  // The formatter emits events in chronological order. Prepending each line
  // reverses the batch, then prepending the batch puts it above older events.
  if (frag.firstChild) box.prepend(frag);
  while (box.children.length > 2000) box.removeChild(box.lastChild);
  if (!reset) {
    if (m.bombPlanted) {
      if (stampAtPlant) plantClockText = stampAtPlant;
      setClock(clock ? Math.min(clock.ms, 40000) : 40000);
    }
    if (m.roundStarted) {
      plantClockText = null;
      setClock(115000); // fresh round: 1:55
    }
    if (m.roundEnded) {
      plantClockText = null;
      clearClock();
    }
  }
}

// ---- connection state of the live stream ----
let noticeTimer = 0;
function applyStatus(m) {
  const ind = byId('liveStatus');
  if (!ind) return;
  let cls = 'status-indicator';
  let text;
  switch (m.state) {
    case 'live': cls += ' is-live'; text = STR.connLive; break;
    case 'stale': cls += ' is-stale'; text = fill(STR.connStale, { time: m.updatedAt ? clockOf(m.updatedAt) : MISSING }); break;
    case 'disconnected': cls += ' is-offline'; text = STR.connOffline; break;
    case 'reconnecting': text = fill(STR.connReconnecting, { n: m.retries }); break;
    default: text = STR.connConnecting;
  }
  ind.className = cls;
  setText(ind, text);
  clearTimeout(noticeTimer);
  const notice = byId('connNotice');
  if (m.state === 'live') {
    show(notice, false);
  } else if (m.state === 'connecting') {
    // the first connection usually takes a moment: no warning unless it lasts
    show(notice, false);
    noticeTimer = setTimeout(function () { show(notice, true); }, 2500);
  } else {
    show(notice, true);
  }
}
byId('reconnectBtn')?.addEventListener('click', function () { post({ type: 'reconnectLive' }); });

// ---- messages from the extension host ----
window.addEventListener('message', function (ev) {
  const m = ev.data;
  if (!m || typeof m.type !== 'string') return;
  // a message of a previous page load (its session was closed) is not for this page
  if (m.generation !== undefined && m.generation !== DATA.gen) return;
  if (m.type === 'score' && m.view) applyScore(m);
  if (m.type === 'scoreboard') onBoard(m);
  if (m.type === 'log') prependLog(m);
  if (m.type === 'status') applyStatus(m);
  if (m.type === 'refreshing') {
    const btn = byId('btnRefresh');
    if (btn) btn.disabled = true;
    document.body.classList.add('is-refreshing');
    const ind = byId('liveStatus');
    if (ind) { ind.className = 'status-indicator'; setText(ind, STR.refreshing); }
  }
});
document.querySelectorAll('.matchlink').forEach(function (a) {
  a.addEventListener('click', function (e) { e.preventDefault(); post({ type: 'openMatch', url: a.dataset.url }); });
});

// ---- init ----
document.querySelectorAll('#mapCards .map-card').forEach(function (el) { cards.set(Number(el.dataset.ordinal), wrapCard(el)); });
applyScore({ view: DATA.view });
renderStats();
// the shell script that defines vsApi() is the last one of the page: announce
// the page once the document is complete
if (document.readyState === 'complete') post({ type: 'ready' });
else window.addEventListener('load', function () { post({ type: 'ready' }); });
`;

export const MATCH_STYLE = String.raw`
.match-page [hidden] { display: none !important; }
.is-refreshing .match-page { opacity: 0.55; transition: opacity 0.2s; }
.match-meta { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--hltv-space-1) var(--hltv-space-3); }
.series { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr); align-items: center; gap: var(--hltv-space-3); margin-top: var(--hltv-space-3); }
.series-team { font-size: var(--hltv-font-size-section); font-weight: 600; line-height: 1.25; min-width: 0; overflow-wrap: break-word; }
.series-team.t1 { text-align: right; }
.series-mid { text-align: center; }
.series-cap { display: block; margin-top: 2px; font-size: var(--hltv-font-size-aux); color: var(--hltv-fg-muted); white-space: nowrap; }
/* a phone-width panel: smaller type keeps a team name on one line next to the score */
@media (max-width: 420px) {
  .series { gap: var(--hltv-space-2); }
  .series-team { font-size: 15px; }
  .series-mid .score-big { font-size: 26px; }
}
.current-map { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--hltv-space-2) var(--hltv-space-4); }
.cm-top { display: flex; flex-wrap: wrap; align-items: center; gap: var(--hltv-space-2); min-width: 0; }
.cm-map { font-weight: 600; }
.cm-body { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--hltv-space-1) var(--hltv-space-3); }
.cm-body .meta { margin: 0; }
/* one or two maps of a series: cards do not stretch across the whole width */
.map-card { max-width: 420px; }
/* scroll cue: a soft shadow at an edge only while the table really continues there
   (the cover layers scroll with the content, the shadows stay with the box) */
.scroll-x {
  background:
    linear-gradient(to right, var(--hltv-card-bg) 60%, color-mix(in srgb, var(--hltv-card-bg) 100%, transparent)) left center / 24px 100% no-repeat local,
    linear-gradient(to left, var(--hltv-card-bg) 60%, color-mix(in srgb, var(--hltv-card-bg) 100%, transparent)) right center / 24px 100% no-repeat local,
    radial-gradient(farthest-side at 0 50%, color-mix(in srgb, var(--hltv-fg) 28%, transparent), transparent) left center / 12px 100% no-repeat scroll,
    radial-gradient(farthest-side at 100% 50%, color-mix(in srgb, var(--hltv-fg) 28%, transparent), transparent) right center / 12px 100% no-repeat scroll,
    var(--hltv-card-bg);
}
.map-ord { margin-right: var(--hltv-space-1); color: var(--hltv-fg-muted); font-weight: 400; font-variant-numeric: tabular-nums; }
.map-card-score .s1.won, .map-card-score .s2.won { font-weight: 700; color: var(--hltv-win-text); }
.map-card-sub { flex-basis: 100%; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px var(--hltv-space-2); font-size: var(--hltv-font-size-aux); color: var(--hltv-fg-muted); }
.map-winner { color: var(--hltv-win-text); font-weight: 600; }
.conn-notice { display: flex; flex-wrap: wrap; align-items: center; gap: var(--hltv-space-2); margin: var(--hltv-space-2) 0 0; padding: var(--hltv-space-2) var(--hltv-space-3); border: 1px solid var(--hltv-border); border-radius: var(--hltv-radius); background: var(--hltv-card-bg); }
.conn-notice > span { flex: 1 1 200px; min-width: 0; }
.round-line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--hltv-space-1) var(--hltv-space-2); margin-top: var(--hltv-space-2); }
#rlRound { font-weight: 600; }
#roundClock { margin-left: auto; font-size: var(--hltv-font-size-section); font-weight: 600; }
.sb-hint { flex: 1 1 auto; min-width: 0; }
#playerTable { margin-top: var(--hltv-space-2); }
.sb-table th, .sb-table td { white-space: nowrap; }
/* the player column stays visible while a narrow panel scrolls the table sideways
   (an opaque base, the zebra tint on top) */
.sb-table td:first-child, .sb-table thead th:first-child {
  position: sticky; left: 0; z-index: 1;
  background: var(--hltv-card-bg);
}
.sb-table tbody tr:nth-child(even) td:first-child { background: linear-gradient(var(--hltv-hover), var(--hltv-hover)) var(--hltv-card-bg); }
.sb-table td.sb-player { max-width: 180px; overflow: hidden; text-overflow: ellipsis; }
.sb-table td[data-col="weapon"] { font-weight: 600; }
.sb-table .sb-adv { display: none; }
.sb-table.show-adv .sb-adv { display: table-cell; }
/* a narrow panel: the secondary columns go, the weapon and its gear stay in view */
.sb-table.sb-compact .sb-opt { display: none; }
.sb-table tr.team-head > th { height: auto; padding-top: var(--hltv-space-2); padding-bottom: 0; border-top: 1px solid var(--hltv-border); border-bottom: 0; color: var(--hltv-fg); font-size: var(--hltv-font-size-body); }
.sb-table tbody:first-of-type tr.team-head > th { border-top: 0; }
.sb-table .sb-team-name { font-weight: 600; }
.sb-table .sb-alive { color: var(--hltv-fg-muted-strong); }
.sb-table .sb-score { font-family: var(--hltv-mono); font-size: var(--hltv-font-size-section); font-weight: 600; color: var(--hltv-fg); }
.side-badge { display: inline-block; padding: 0 6px; border: 1px solid var(--hltv-border); border-radius: 3px; font-size: var(--hltv-font-size-aux); font-weight: 600; line-height: 16px; vertical-align: middle; white-space: nowrap; }
.side-ct { border-color: var(--hltv-info); }
.side-t { border-color: var(--hltv-live); }
.rhist .rh-gap { width: 6px; padding: 0; }
.log-line { padding: 0 3px; border-left: 2px solid transparent; }
.log-line.log-kill.log-ct { border-left-color: var(--hltv-info); }
.log-line.log-kill.log-t { border-left-color: var(--hltv-live); }
.log-time { color: var(--hltv-fg-muted); }
.log-k { font-weight: 600; }
.log-a, .log-w { color: var(--hltv-fg-muted-strong); }
.log-f i { font-style: normal; font-weight: 600; color: var(--hltv-live-text); }
.log-sep { font-weight: 600; color: var(--hltv-fg-muted-strong); }
.log-bomb { font-weight: 600; }
.log-suicide, .log-sys { color: var(--hltv-fg-muted-strong); }
.log-legend { margin: 0; }
.veto-list { margin: var(--hltv-space-2) 0 0; padding-left: 22px; }
.veto-list li { padding: 2px 0; }
.sim-steps { margin: 0; padding: 0; list-style: none; }
.sim-steps li { display: flex; justify-content: space-between; gap: var(--hltv-space-3); padding: 3px 0; }
.sim-steps li > span:first-child { min-width: 0; }
.sim-chance { flex: none; }
.sim-alt .meta { margin-top: var(--hltv-space-2); }
.chance-list { margin-top: var(--hltv-space-1); }
.chance-row { display: grid; grid-template-columns: minmax(56px, auto) minmax(40px, 1fr) auto; align-items: center; gap: var(--hltv-space-3); padding: 3px 0; }
.chance-map { min-width: 0; }
.chance-bar { display: block; height: 6px; border-radius: 3px; background: color-mix(in srgb, var(--hltv-fg) 12%, transparent); overflow: hidden; }
.chance-bar i { display: block; height: 100%; background: var(--hltv-info); }
.poll { margin-top: var(--hltv-space-2); }
.poll-row { display: flex; justify-content: space-between; gap: var(--hltv-space-3); }
.poll-bar { display: flex; height: 8px; margin: var(--hltv-space-1) 0; border-radius: 4px; overflow: hidden; background: color-mix(in srgb, var(--hltv-fg) 12%, transparent); }
.poll-bar i { display: block; height: 100%; }
.poll-bar .t1 { background: var(--hltv-info); }
.poll-bar .t2 { background: var(--hltv-live); }
.ms-panel { margin-top: var(--hltv-space-2); }
.stats-eco { margin-left: var(--hltv-space-3); }
.lineups { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: var(--hltv-space-3); margin-top: var(--hltv-space-2); }
.lineup ul { margin: var(--hltv-space-1) 0 0; padding-left: 18px; }
.lineup li { overflow-wrap: anywhere; }
.sub-team { margin-top: var(--hltv-space-3); }
.h2h-sum { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--hltv-space-2) var(--hltv-space-3); margin-top: var(--hltv-space-2); }
.h2h-side { min-width: 0; overflow-wrap: anywhere; }
.h2h-ot { color: var(--hltv-fg-muted); flex: none; }
`;
