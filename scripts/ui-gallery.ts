/**
 * Dev-only: build ONE gallery page through shellHtml() that contains every
 * shell component, render it with three VS Code variable sets (dark, light,
 * high-contrast dark) at five webview widths in headless Chrome, assert
 * in-page that nothing overflows horizontally and that the toolbar never
 * overlaps itself, and save full-page screenshots to
 * /tmp/hltv-audit/ui/<theme>-<width>.png.
 *
 * ALL SAMPLE CONTENT BELOW IS SYNTHETIC. Teams, players, scores, headlines and
 * comments are invented for layout only — none of it is match data.
 *
 * Offline by construction: the page is loaded from a file:// URL and every
 * non-file request is aborted (and counted). Run it through
 * scripts/ui-gallery.cjs, which bundles this file and preloads the vscode
 * stand-in (same as scripts/capture.cjs). The stand-in reports zh-cn, so the
 * shell strings render in Chinese.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium, type Browser } from 'playwright-core';
import { errorHtml, loadingHtml, shellHtml } from '../src/detail/webviewCommon';
import { t } from '../src/i18n';

const CHROME = '/home/cyril/chrome/linux-153.0.8010.47/chrome-linux64/chrome';
const OUT = '/tmp/hltv-audit/ui';
const WIDTHS = [360, 480, 768, 1024, 1440];

// Same format as DARK_VARS / LIGHT_VARS in scripts/native-preview.ts. The
// values are the ones VS Code 1.148 ships in Default Dark Modern, Default
// Light Modern and Default High Contrast (dark), so the mocks behave like the
// real variables (including the awkward ones: Light Modern's errorForeground
// and the black button background of the high-contrast theme).
const THEMES = [
  {
    name: 'dark',
    bodyClass: 'vscode-dark',
    vars: `:root{--vscode-editor-background:#1F1F1F;--vscode-foreground:#CCCCCC;--vscode-descriptionForeground:#9D9D9D;--vscode-disabledForeground:#CCCCCC80;--vscode-panel-border:#2B2B2B;--vscode-list-hoverBackground:#2A2D2E;--vscode-editorWidget-background:#202020;--vscode-input-background:#313131;--vscode-focusBorder:#0078D4;--vscode-button-background:#0078D4;--vscode-button-foreground:#FFFFFF;--vscode-textLink-foreground:#4DAAFC;--vscode-errorForeground:#F85149;--vscode-charts-green:#89D185;--vscode-charts-red:#F14C4C;--vscode-charts-yellow:#CCA700;--vscode-charts-blue:#1A85FF;--vscode-font-family:'Segoe WPC','Segoe UI',sans-serif;--vscode-editor-font-family:Consolas,'Courier New',monospace}`,
  },
  {
    name: 'light',
    bodyClass: 'vscode-light',
    vars: `:root{--vscode-editor-background:#FFFFFF;--vscode-foreground:#3B3B3B;--vscode-descriptionForeground:#3B3B3B;--vscode-disabledForeground:#61616180;--vscode-panel-border:#E5E5E5;--vscode-list-hoverBackground:#F2F2F2;--vscode-editorWidget-background:#F8F8F8;--vscode-input-background:#FFFFFF;--vscode-focusBorder:#005FB8;--vscode-button-background:#005FB8;--vscode-button-foreground:#FFFFFF;--vscode-textLink-foreground:#005FB8;--vscode-errorForeground:#F85149;--vscode-charts-green:#388A34;--vscode-charts-red:#F14C4C;--vscode-charts-yellow:#CCA700;--vscode-charts-blue:#1A85FF;--vscode-font-family:'Segoe WPC','Segoe UI',sans-serif;--vscode-editor-font-family:Consolas,'Courier New',monospace}`,
  },
  {
    name: 'hc-dark',
    bodyClass: 'vscode-high-contrast',
    vars: `:root{--vscode-editor-background:#000000;--vscode-foreground:#FFFFFF;--vscode-descriptionForeground:#FFFFFFB3;--vscode-disabledForeground:#A5A5A5;--vscode-panel-border:#6FC3DF;--vscode-list-hoverBackground:#FFFFFF1A;--vscode-editorWidget-background:#0C141F;--vscode-input-background:#000000;--vscode-focusBorder:#F38518;--vscode-button-background:#000000;--vscode-button-foreground:#FFFFFF;--vscode-textLink-foreground:#21A6FF;--vscode-errorForeground:#F48771;--vscode-charts-green:#89D185;--vscode-charts-red:#F14C4C;--vscode-charts-yellow:#CCA700;--vscode-charts-blue:#1A85FF;--vscode-font-family:'Segoe WPC','Segoe UI',sans-serif;--vscode-editor-font-family:Consolas,'Courier New',monospace}`,
  },
];

/** Long enough to wrap on a phone-sized panel and to ellipsize as a label. */
const LONG_HEADLINE =
  'Vitality edge out Falcons in a five-map thriller to reach the BLAST Bounty Fall grand final';
const TEAMS = ['Natus Vincere', 'FaZe Clan', 'Team Spirit', 'The MongolZ', 'Vitality', 'MOUZ'];
const PLAYERS = ['november', 'oscar', 'papa', 'quebec', 'romeo'];

/** A 1600x900 picture that must shrink to the column (media max-width rule). */
const WIDE_IMAGE =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 900"><rect width="1600" height="900" fill="#888"/><text x="800" y="460" font-size="120" text-anchor="middle" fill="#fff">1600 x 900</text></svg>',
  );

function section(id: string, title: string, sub: string, body: string): string {
  return `<section class="section" id="g-${id}">
  <h2 class="section-title">${title} <span class="section-sub">${sub}</span></h2>
  ${body}
</section>`;
}

/** Static replicas of the shell toolbar (plain buttons: the adoption script must not find them). */
function toolbarReplica(title: string, buttons: string): string {
  return `<header class="toolbar" role="toolbar" aria-label="replica">
  <div class="toolbar-title"><span class="toolbar-title-text" title="${title}">${title}</span></div>
  <div class="toolbar-actions">${buttons}</div>
</header>`;
}

const btn = (text: string, cls = '', attrs = ''): string => `<button type="button" class="btn${cls ? ` ${cls}` : ''}" ${attrs}>${text}</button>`;
const refreshBtn = (): string => btn('<span class="btn-icon" aria-hidden="true">⟳</span><span>刷新</span>');
const openBtn = (): string => btn('<span class="btn-icon" aria-hidden="true">↗</span><span>在 HLTV.org 打开</span>');

function galleryBody(): string {
  const parts: string[] = [];
  // exactly what newsPage.ts emits first: the toggle, then the headline
  parts.push(`<button id="mediaToggle" class="media-toggle" data-on="0">${t('news.loadMedia')}</button>`);
  parts.push(`<h1>${LONG_HEADLINE}</h1>`);
  parts.push('<p class="meta">Sample author · Nov 30 2026 18:00 <span class="status-indicator is-live">LIVE</span> <span class="status-indicator is-stale">Updated 2 min ago</span> <span class="status-indicator is-offline">Scorebot offline</span></p>');

  parts.push(
    section(
      'toolbar',
      'Toolbar variants',
      'static replicas',
      `<div class="card">
  ${toolbarReplica('Falcons sweep Aurora to stay flawless at EPL — a long document title without an h1, shown as a single line', btn('关闭媒体 12/12 · 1✗', 'active', 'aria-pressed="true"') + refreshBtn() + openBtn())}
  ${toolbarReplica('ESL Pro League Season 24', '')}
  ${toolbarReplica('Page with disabled refresh', btn('加载媒体') + btn('<span class="btn-icon" aria-hidden="true">⟳</span><span>刷新</span>', '', 'disabled') + openBtn())}
  <header class="toolbar" role="toolbar" aria-label="replica">
    <div class="toolbar-title"><h1>${TEAMS[0]} <span class="score-big">1 : 0</span> ${TEAMS[1]} <span class="live">● LIVE</span></h1></div>
    <div class="toolbar-actions">${refreshBtn() + openBtn()}</div>
  </header>
</div>`,
    ),
  );

  parts.push(
    section(
      'typo',
      'Typography',
      'title 24 · section 17 · body 13.5 · aux 12 · score 34',
      `<p>Body text at 13.5px: the quick brown fox jumps over the lazy dog. <span class="muted">Muted text (descriptionForeground)</span> and <a href="#g-typo">a link</a> inline.</p>
<p class="meta">Meta line: aux size, muted colour</p>
<h3>Sub-section heading (h3)</h3>
<p><span class="live">● LIVE</span> &nbsp; <span class="won">2 - 0</span> &nbsp; <span class="lost">1 - 2</span> &nbsp; <span class="ratingPositive">1.27</span> &nbsp; <span class="ratingNegative">0.84</span> &nbsp; <span class="ratingNeutral">1.02</span></p>
<p class="matchline"><span class="score-big">1 : 0</span> <span class="muted" id="roundClock">1:23</span></p>`,
    ),
  );

  parts.push(
    section(
      'badges',
      'Badges and status indicators',
      'state is never carried by colour alone',
      `<div class="btnrow">
  <span class="badge badge-live">LIVE</span>
  <span class="badge badge-tbd">TBD</span>
  <span class="badge badge-finished">Final</span>
  <span class="badge badge-next">Next</span>
  <span class="badge">Neutral badge</span>
</div>
<div class="btnrow">
  <span class="status-indicator is-live">LIVE</span>
  <span class="status-indicator is-stale">Stale · 2 min</span>
  <span class="status-indicator is-offline">Offline</span>
</div>`,
    ),
  );

  parts.push(
    section(
      'cards',
      'Sections and cards',
      'a table directly inside a card goes flat',
      `<div class="card">
  <div class="team-head">Natus Vincere <span class="muted">· CT side</span></div>
  <p class="meta">A card groups one self-contained block: scoreboard header, stat group or a table.</p>
  <div class="btnrow">${btn('Both', 'active', 'aria-pressed="true"') + btn('T') + btn('CT') + btn('Disabled', '', 'disabled') + btn('⟳ 重试', 'btn-primary')}</div>
</div>
<div class="card">
  <table>
    <tr><th>${t('match.thMap')}</th><th class="num">${t('match.thScore')}</th><th class="num">${t('match.thHalves')}</th></tr>
    <tr><td>Mirage</td><td class="num">13 - 8</td><td class="num">7:5; 6:3</td></tr>
    <tr><td>Nuke</td><td class="num">10 - 13</td><td class="num">4:8; 6:5</td></tr>
  </table>
</div>`,
    ),
  );

  parts.push(
    section(
      'maps',
      'Map cards',
      'one card per map of the series',
      `<div class="map-cards">
  <div class="map-card is-finished"><span class="map-card-name">Mirage</span><span class="map-card-score num">13 : 8</span><span class="badge badge-finished">Final</span></div>
  <div class="map-card is-live"><span class="map-card-name">Nuke</span><span class="map-card-score num">10 : 8</span><span class="badge badge-live">LIVE</span></div>
  <div class="map-card is-pending"><span class="map-card-name">Anubis</span><span class="map-card-score num">– : –</span><span class="badge badge-next">Next</span></div>
  <div class="map-card is-pending"><span class="map-card-name">Dust2</span><span class="map-card-score num">– : –</span><span class="badge badge-tbd">TBD</span></div>
</div>`,
    ),
  );

  const wideHead = Array.from({ length: 14 }, (_, i) => `<th>Column ${i + 1}</th>`).join('');
  const wideRows = Array.from(
    { length: 6 },
    (_, r) => `<tr>${Array.from({ length: 14 }, (_, c) => (c ? `<td class="num">${(r + 1) * (c + 2)}</td>` : `<td>Row ${r + 1}</td>`)).join('')}</tr>`,
  ).join('');
  parts.push(
    section(
      'table',
      'Tables',
      '.table-scroll owns the scrollbar of a wide table',
      `<div class="table-scroll">
  <table>
    <tr>${wideHead}</tr>
    ${wideRows}
  </table>
</div>
<table>
  <tr><th>${t('match.thOpponent')}</th><th>${t('match.thWhen')}</th><th>${t('match.thMap')}</th><th class="num">${t('match.thScore')}</th></tr>
  <tr><td>The MongolZ</td><td class="muted">2 days ago</td><td>bo3</td><td class="num won">2 - 1</td></tr>
  <tr><td class="is-dead">A very long opponent name that has to wrap inside its cell</td><td class="muted">5 days ago</td><td>bo3</td><td class="num lost">0 - 2</td></tr>
  <tr class="total"><td>Total</td><td></td><td></td><td class="num">2 - 3</td></tr>
</table>`,
    ),
  );

  const colgroup =
    '<colgroup><col style="width:19%"><col style="width:9%"><col style="width:26%"><col style="width:7%"><col style="width:7%"><col style="width:7%"><col style="width:11%"><col style="width:14%"></colgroup>';
  const teamBlock = (team: string): string => {
    const rows = PLAYERS.map(
      (p, i) =>
        `<tr class="p-row ${i < 3 ? 'p-alive' : 'p-dead'}"><td>${p}</td><td class="num">${4200 - i * 350}</td><td class="nw">ak47 ${t('match.gearKev')}</td><td class="num">${18 - i * 3}</td><td class="num">${i}</td><td class="num">${i + 2}</td><td class="num">${(96.4 - i * 7.1).toFixed(1)}</td><td class="num">${i < 3 ? t('match.alive') : t('match.dead')}</td></tr>`,
    ).join('');
    return `<tr class="team-head"><td colspan="7"><strong>${team}</strong></td><td class="num">3/5</td></tr>
<tr><th>${t('match.playerCol')}</th><th>$</th><th>${t('match.weaponCol')}</th><th>K</th><th>A</th><th>D</th><th>ADR</th><th>${t('match.stateCol')}</th></tr>
${rows}`;
  };
  // 24 rounds: wider than a narrow panel, so the strip must scroll in its <p>
  const roundCells = 'BKSTBKTSKBKTBKSBBKSTBKTS'.split('');
  const history = `<p class="meta" id="roundHistory"><table class="rhist"><colgroup><col style="width:104px">${roundCells.map(() => '<col style="width:18px">').join('')}</colgroup>
<tr class="rh-num"><th>${t('match.roundHistory')}</th>${roundCells.map((_, i) => `<td>${i + 1}</td>`).join('')}</tr>
<tr><th class="rh-team">Natus Vincere</th>${roundCells.map((w) => (/[BKT]/.test(w) ? `<td class="rh-w">${w}</td>` : '<td class="rh-x"></td>')).join('')}</tr>
<tr><th class="rh-team">FaZe Clan</th>${roundCells.map((w) => (/[BS]/.test(w) ? `<td class="rh-w">${w}</td>` : '<td class="rh-x"></td>')).join('')}</tr>
</table></p>`;
  const logLines = [
    '[1:40] —— 回合开始 ——',
    '[1:36] november + oscar [ak47] (HS) quebec',
    '[1:31] papa [awb] romeo',
    '[1:20] *炸弹已安放',
    '—— 2:0 · CT 胜（bomb_exploded）——',
  ];
  parts.push(
    section(
      'scoreboard',
      'Live scoreboard',
      'the markup matchPage.ts renders today',
      `<div id="playerTable">
  <table class="ptable ptable-fixed">${colgroup}${teamBlock(TEAMS[0])}${teamBlock(TEAMS[1])}</table>
</div>
${history}
<div class="btnrow">
  <span class="muted">${t('match.side')}</span>${btn(t('match.both'), 'side-btn active', 'data-side="both"') + btn('T', 'side-btn', 'data-side="t"') + btn('CT', 'side-btn', 'data-side="ct"')}
  <span class="muted" style="margin-left:10px">${t('match.eco')}</span><button id="ecoBtn" data-on="0">${t('match.ecoOff')}</button>
</div>
<table>
  <tr><th>${TEAMS[0]}</th><th class="trad">K-D</th><th class="eco">eK-eD</th><th>Swing</th><th class="trad">ADR</th><th class="eco">eADR</th><th class="trad">KAST</th><th class="eco">eKAST</th><th>Rating</th></tr>
  ${PLAYERS.map((p, i) => `<tr><td>${p}</td><td class="num trad">${22 - i * 4} - ${14 + i * 3}</td><td class="num eco">${19 - i * 3} - ${15 + i * 2}</td><td class="num">${i % 2 ? '-' : '+'}${2 + i}0</td><td class="num trad">${(88.4 - i * 6.3).toFixed(1)}</td><td class="num eco">${(84.1 - i * 5.2).toFixed(1)}</td><td class="num trad">${(74 - i * 3)}%</td><td class="num eco">${(71 - i * 2.4)}%</td><td class="num ${i < 2 ? 'ratingPositive' : i > 3 ? 'ratingNegative' : 'ratingNeutral'}">${(1.31 - i * 0.11).toFixed(2)}</td></tr>`).join('')}
</table>
<h3>${t('match.gameLog')}</h3>
<div class="logbox" id="logbox">${logLines.map((l, i) => `<div class="${i % 2 ? 'r1' : ''}">${l}</div>`).join('')}</div>`,
    ),
  );

  const statRow = (name: string, value: string): string => `<tr><th>${name}</th><td>${value}</td></tr>`;
  parts.push(
    section(
      'legacy',
      'Other first-generation markup',
      'event page and news page building blocks',
      `<div class="matchcard"><p class="matchline"><a href="#" class="matchlink">${TEAMS[2]} <strong>2 - 1</strong> ${TEAMS[3]}</a></p><p class="meta">Upper bracket semi-final · Best of 3 (LAN)</p></div>
<p class="matchline"><a href="#" class="matchlink">${TEAMS[4]} vs ${TEAMS[5]}</a></p>
<table>${statRow('Format', '16 teams · double elimination')}${statRow('Prize pool', '$400,000')}</table>
<div class="teamgrid">${TEAMS.map((team) => `<div class="teamcell"><span class="media-slot logo-slot" data-kind="image" data-src="https://example.invalid/logo.svg"></span> <strong>${team}</strong> <span class="muted">HLTV ${TEAMS.indexOf(team) + 1} / VRS ${TEAMS.indexOf(team) + 2}</span></div>`).join('')}<div class="teamcell"><strong>A Team Name That Is Really Quite Long And Must Wrap</strong></div></div>
<p class="matchline"><span class="placeholder">[EMBED]</span> <span class="muted">news.embed</span></p>
<blockquote>A quote from the article that runs over a couple of lines so the left rule and the muted colour can be judged.</blockquote>
<details><summary>${t('news.comments')} <span class="sub">(2)</span></summary>
  <div class="comment" style="margin-left:0"><div class="head">1 · <span class="author">sample_user</span> · Nov 30 2026 18:05 · +12</div><div>A synthetic comment that agrees with the article.</div></div>
  <div class="comment" style="margin-left:22px"><div class="head">2 · <span class="author">another_user</span> · Nov 30 2026 18:07</div><div>A synthetic reply with a long unbroken token https://example.invalid/a/very/long/url/that/keeps/going/and/going/and/going/without/spaces to prove it wraps.</div></div>
</details>`,
    ),
  );

  parts.push(
    section(
      'media',
      'Media',
      'img max-width 100%',
      `<img src="${WIDE_IMAGE}" width="1600" height="900" alt="synthetic 1600x900 picture">`,
    ),
  );

  parts.push(
    section(
      'states',
      'Loading, empty and error states',
      'loadingHtml() / errorHtml()',
      `<div class="card">${loadingHtml(t('match.loadingPage'))}</div>
<div class="empty-state">
  <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true" focusable="false"><path d="M3 13h5l2 3h4l2-3h5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M5 13V6.5A1.5 1.5 0 0 1 6.5 5h11A1.5 1.5 0 0 1 19 6.5V13" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>
  <div>No matches scheduled in this stage yet.</div>
</div>
${errorHtml(t('page.loadFailed'), 'HLTV request failed after 3 attempts: <timeout> & "no response" — the detail is escaped text')}
${errorHtml(t('page.loadFailed'), 'Scorebot connection interrupted. Showing the last frame received (2 min ago).', { retry: true })}`,
    ),
  );

  // the same toggle handler newsPage.ts installs (label + data-on + class)
  parts.push(`<script>
document.getElementById('mediaToggle').addEventListener('click', function (e) {
  var btn = e.currentTarget;
  var turnOn = btn.dataset.on !== '1';
  btn.dataset.on = turnOn ? '1' : '0';
  btn.textContent = turnOn ? '关闭媒体 3/12 · 1\\u2717' : '加载媒体';
  btn.classList.toggle('active', turnOn);
  document.body.classList.toggle('media-on', turnOn);
});
document.getElementById('ecoBtn')?.addEventListener('click', (e) => {
  const btn = e.currentTarget;
  const on = btn.dataset.on === '1';
  btn.dataset.on = on ? '0' : '1';
  btn.textContent = on ? '关闭' : '开启';
  btn.classList.toggle('active', !on);
  document.body.classList.toggle('eco', !on);
});
</script>`);
  return parts.join('\n');
}

interface Probe {
  scrollWidth: number;
  innerWidth: number;
  /** elements sticking out of the viewport without a clipping ancestor */
  offenders: string[];
  toolbarOverlap: boolean;
  toolbarButtonsInView: boolean;
  titleClipped: boolean;
  titleLines: number;
  /** replicas: every button inside the viewport, label ellipsized but not overflowing */
  replicaIssues: string[];
  /** the 1600x900 sample picture no longer has its natural aspect ratio */
  mediaDistorted: boolean;
}

function probePage(): Probe {
  const de = document.documentElement;
  const clip = (el: Element): boolean => {
    for (let e = el.parentElement; e; e = e.parentElement) {
      const o = getComputedStyle(e).overflowX;
      if (o === 'auto' || o === 'scroll' || o === 'hidden') return true;
    }
    return false;
  };
  const offenders: string[] = [];
  if (de.scrollWidth > window.innerWidth) {
    for (const el of Array.from(document.body.querySelectorAll('*'))) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.right > window.innerWidth + 1 && !clip(el)) {
        offenders.push(`${el.tagName.toLowerCase()}.${String(el.className).split(' ').join('.')}`);
        if (offenders.length >= 8) break;
      }
    }
  }
  const rect = (el: Element): DOMRect => el.getBoundingClientRect();
  const toolbar = document.querySelector('body > .toolbar')!;
  const title = toolbar.querySelector('.toolbar-title')!;
  const actions = toolbar.querySelector('.toolbar-actions')!;
  const T = rect(title);
  const A = rect(actions);
  const toolbarOverlap = !(A.width === 0 || A.left >= T.right - 0.5 || T.left >= A.right - 0.5 || A.top >= T.bottom - 0.5 || T.top >= A.bottom - 0.5);
  const inView = (el: Element): boolean => {
    const r = rect(el);
    return r.left >= -0.5 && r.right <= window.innerWidth + 0.5;
  };
  const toolbarButtonsInView = Array.from(toolbar.querySelectorAll('button')).every(inView);
  const titleClipped = title.scrollWidth > title.clientWidth + 1;
  const titleLines = Math.round(T.height / parseFloat(getComputedStyle(title.querySelector('h1') ?? title).lineHeight));
  const replicaIssues: string[] = [];
  document.querySelectorAll('#g-toolbar .toolbar').forEach((replica, i) => {
    replica.querySelectorAll('button').forEach((b) => {
      if (!inView(b)) replicaIssues.push(`replica ${i + 1}: button out of view`);
    });
    const label = replica.querySelector('.toolbar-title-text');
    if (label && label.scrollWidth > label.clientWidth + 1 && getComputedStyle(label).textOverflow !== 'ellipsis') {
      replicaIssues.push(`replica ${i + 1}: label overflows without ellipsis`);
    }
    const t = rect(replica.querySelector('.toolbar-title')!);
    const a = rect(replica.querySelector('.toolbar-actions')!);
    if (a.width > 0 && !(a.left >= t.right - 0.5 || t.left >= a.right - 0.5 || a.top >= t.bottom - 0.5 || t.top >= a.bottom - 0.5)) {
      replicaIssues.push(`replica ${i + 1}: title overlaps actions`);
    }
  });
  // an image clamped by max-width must keep its ratio: without height:auto the
  // box keeps the height attribute (328x900 for the 1600x900 sample)
  const img = document.querySelector('#g-media img') as HTMLImageElement | null;
  const box = img ? rect(img) : null;
  const mediaDistorted = Boolean(img && img.naturalWidth && box && Math.abs(box.width / box.height - img.naturalWidth / img.naturalHeight) > 0.02);
  return {
    scrollWidth: de.scrollWidth,
    innerWidth: window.innerWidth,
    offenders,
    toolbarOverlap,
    toolbarButtonsInView,
    titleClipped,
    titleLines,
    replicaIssues,
    mediaDistorted,
  };
}

/** WCAG contrast of each listed element's text against its composited background. */
function contrastReport(): { selector: string; ratio: number; fg: string; bg: string }[] {
  const parse = (c: string): { r: number; g: number; b: number; a: number } | null => {
    const m = /^rgba?\(([^)]+)\)$/.exec(c);
    if (m) {
      const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
      return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
    }
    const s = /^color\(srgb ([^)]+)\)$/.exec(c);
    if (s) {
      const p = s[1].split(/[ /]+/).filter(Boolean).map(Number);
      return { r: p[0] * 255, g: p[1] * 255, b: p[2] * 255, a: p.length > 3 ? p[3] : 1 };
    }
    return null;
  };
  const bgOf = (el: Element): { r: number; g: number; b: number } => {
    const layers: { r: number; g: number; b: number; a: number }[] = [];
    for (let e: Element | null = el; e; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor);
      if (c && c.a > 0) {
        layers.push(c);
        if (c.a >= 1) break;
      }
    }
    let base = { r: 255, g: 255, b: 255 };
    for (let i = layers.length - 1; i >= 0; i--) {
      const c = layers[i];
      base = { r: c.r * c.a + base.r * (1 - c.a), g: c.g * c.a + base.g * (1 - c.a), b: c.b * c.a + base.b * (1 - c.a) };
    }
    return base;
  };
  const lum = (c: { r: number; g: number; b: number }): number => {
    const f = (v: number): number => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  };
  const selectors = [
    '#g-typo p',
    '#g-typo .meta',
    '#g-typo .muted',
    '#g-typo .live',
    '#g-typo .won',
    '#g-typo .lost',
    '#g-badges .badge-live',
    '#g-badges .badge-tbd',
    '#g-badges .badge-next',
    '#g-badges .badge-finished',
    '#g-badges .is-live',
    '#g-badges .is-stale',
    '#g-badges .is-offline',
    '#g-cards .btn',
    '#g-cards .btn.active',
    '#g-cards .btn-primary',
    '#g-table th',
    '#g-table .is-dead',
    '#g-scoreboard th',
    '#g-scoreboard .p-dead td',
    '#g-scoreboard .p-alive td:first-child',
    '#g-scoreboard .rhist .rh-team',
    '#g-scoreboard .logbox',
    '#g-states .empty-state',
    '#g-states .error-state-title',
    '#g-states .error-state .meta',
    '.toolbar .btn',
  ];
  return selectors
    .map((selector) => {
      const el = document.querySelector(selector);
      if (!el) return { selector, ratio: -1, fg: '', bg: '' };
      const fgRaw = parse(getComputedStyle(el).color)!;
      const bg = bgOf(el);
      const fg = { r: fgRaw.r * fgRaw.a + bg.r * (1 - fgRaw.a), g: fgRaw.g * fgRaw.a + bg.g * (1 - fgRaw.a), b: fgRaw.b * fgRaw.a + bg.b * (1 - fgRaw.a) };
      const l1 = lum(fg);
      const l2 = lum(bg);
      const hex = (c: { r: number; g: number; b: number }): string =>
        [c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
      return { selector, ratio: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05), fg: hex(fg), bg: hex(bg) };
    })
    .filter((row) => row.ratio > 0);
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  mkdirSync(path.join(OUT, 'crops'), { recursive: true });
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hltv-ui-gallery-'));
  const browser: Browser = await chromium.launch({ headless: true, executablePath: CHROME, args: ['--no-sandbox'] });
  let failures = 0;
  const fail = (msg: string): void => {
    failures++;
    console.log(`  FAIL ${msg}`);
  };
  let network = 0;
  try {
    for (const theme of THEMES) {
      const html = shellHtml(`${LONG_HEADLINE} | HLTV`, galleryBody(), 'file:', '/matches/000000/synthetic-vs-synthetic')
        .replace('<body>', `<body class="${theme.bodyClass}">`)
        .replace('</head>', `<style>${theme.vars}</style>\n</head>`);
      const file = path.join(dir, `${theme.name}.html`);
      writeFileSync(file, html);
      console.log(`\n== ${theme.name}  (${file})`);
      for (const width of WIDTHS) {
        const context = await browser.newContext({ viewport: { width, height: 900 } });
        const page = await context.newPage();
        page.setDefaultTimeout(8000);
        const aborted: string[] = [];
        await page.route('**/*', (route) => {
          const url = route.request().url();
          if (url.startsWith('file:')) return route.continue();
          aborted.push(url);
          return route.abort();
        });
        await page.goto(`file://${file}`, { waitUntil: 'load' });
        await page.evaluate(() => document.fonts.ready);
        network += aborted.length;
        try {
          // 1. geometry of the untouched page. Checked before any pointer step:
          // a broken layout is what this script exists to report.
          const probe = await page.evaluate(probePage);
          const ok = probe.scrollWidth <= probe.innerWidth;
          console.log(
            `  ${String(width).padStart(4)}px  scrollWidth ${probe.scrollWidth} / innerWidth ${probe.innerWidth} ${ok ? 'ok' : 'OVERFLOW'}  ` +
              `toolbar: title ${probe.titleLines} line(s), overlap=${probe.toolbarOverlap}, buttonsInView=${probe.toolbarButtonsInView}, titleClipped=${probe.titleClipped}`,
          );
          if (!ok) fail(`${theme.name} ${width}: page scrolls horizontally (${probe.scrollWidth} > ${probe.innerWidth}) ${probe.offenders.join(' ')}`);
          if (probe.toolbarOverlap) fail(`${theme.name} ${width}: toolbar title overlaps its actions`);
          if (!probe.toolbarButtonsInView) fail(`${theme.name} ${width}: a toolbar button leaves the viewport`);
          if (probe.titleClipped) fail(`${theme.name} ${width}: toolbar title is clipped`);
          if (probe.replicaIssues.length) fail(`${theme.name} ${width}: ${probe.replicaIssues.join('; ')}`);
          if (probe.mediaDistorted) fail(`${theme.name} ${width}: the sample picture is stretched (width clamped, height attribute kept)`);

          // 2. adoption: the toggle newsPage.ts placed in the body is now the
          //    first button of the action group, the h1 is the toolbar title
          const adopted = await page.evaluate(() => {
            const toggle = document.getElementById('mediaToggle');
            const actions = document.querySelector('body > .toolbar .toolbar-actions');
            const h1 = document.querySelector('body > .toolbar .toolbar-title h1');
            return {
              inActions: toggle?.parentElement === actions,
              first: actions?.firstElementChild === toggle,
              pressed: toggle?.getAttribute('aria-pressed'),
              titleIsH1: Boolean(h1),
              fallbackGone: !document.querySelector('body > .toolbar .toolbar-title-text'),
            };
          });
          if (!adopted.inActions || !adopted.first) fail(`${theme.name} ${width}: media toggle not adopted as the first action`);
          if (adopted.pressed !== 'false') fail(`${theme.name} ${width}: aria-pressed not mirrored at adoption (${adopted.pressed})`);
          if (!adopted.titleIsH1 || !adopted.fallbackGone) fail(`${theme.name} ${width}: h1 not adopted as the toolbar title`);

          // pointer steps aim at coordinates on purpose (no actionability waits):
          // a covered control is a finding, not a 30s timeout
          const pointAt = async (selector: string): Promise<void> => {
            const { x, y } = await page.evaluate((sel) => {
              const r = (document.querySelector(sel) as HTMLElement).getBoundingClientRect();
              return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
            }, selector);
            await page.mouse.move(x, y);
          };
          const click = async (selector: string): Promise<void> => {
            await pointAt(selector);
            await page.mouse.down();
            await page.mouse.up();
            await page.mouse.move(0, 0);
          };
          const topCrop = async (): Promise<{ x: number; y: number; width: number; height: number }> => ({
            x: 0,
            y: 0,
            width,
            height: Math.min(560, await page.evaluate(() => document.documentElement.scrollHeight)),
          });

          // 3. keyboard: the toggle is the first tab stop, arrows move along the toolbar
          await page.keyboard.press('Tab');
          const focus = await page.evaluate(() => ({
            id: (document.activeElement as HTMLElement | null)?.id,
            visible: document.activeElement?.matches(':focus-visible'),
          }));
          await page.screenshot({ path: path.join(OUT, 'crops', `${theme.name}-${width}-focus.png`), clip: await topCrop() });
          await page.keyboard.press('ArrowRight');
          const arrowNext = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.id);
          await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
          if (focus.id !== 'mediaToggle' || !focus.visible) fail(`${theme.name} ${width}: first Tab stop is ${focus.id} (focus-visible=${focus.visible})`);
          if (arrowNext !== 'btnRefresh') fail(`${theme.name} ${width}: ArrowRight moved focus to ${arrowNext}`);

          // 4. pointer states: hover on refresh, pressed on "open on HLTV" (the
          //    release clicks it — a no-op, there is no acquireVsCodeApi here)
          await pointAt('#btnRefresh');
          await page.screenshot({ path: path.join(OUT, 'crops', `${theme.name}-${width}-hover.png`), clip: await topCrop() });
          await page.mouse.move(0, 0);
          await pointAt('#btnOpenHLTV');
          await page.mouse.down();
          await page.screenshot({ path: path.join(OUT, 'crops', `${theme.name}-${width}-pressed.png`), clip: await topCrop() });
          await page.mouse.up();
          await page.mouse.move(0, 0);

          // 5. the adopted toggle still reaches the handler the page attached
          await click('#mediaToggle');
          const toggled = await page.evaluate(() => {
            const toggle = document.getElementById('mediaToggle');
            return { on: toggle?.dataset.on, text: toggle?.textContent, pressed: toggle?.getAttribute('aria-pressed'), active: toggle?.classList.contains('active'), bodyOn: document.body.classList.contains('media-on') };
          });
          const probeOn = await page.evaluate(probePage);
          console.log(`         on-state: overlap=${probeOn.toolbarOverlap}, buttonsInView=${probeOn.toolbarButtonsInView}, scrollWidth ${probeOn.scrollWidth}`);
          await page.screenshot({ path: path.join(OUT, 'crops', `${theme.name}-${width}-top-on.png`), clip: await topCrop() });
          if (probeOn.toolbarOverlap || !probeOn.toolbarButtonsInView || probeOn.scrollWidth > probeOn.innerWidth) fail(`${theme.name} ${width}: toolbar breaks once the toggle shows its progress label`);
          if (toggled.on !== '1' || toggled.pressed !== 'true' || !toggled.active || !toggled.bodyOn) fail(`${theme.name} ${width}: adopted toggle click did not reach the page handler ${JSON.stringify(toggled)}`);
          await click('#mediaToggle');
          await page.evaluate(() => window.scrollTo(0, 0));
          if (aborted.length) fail(`${theme.name} ${width}: blocked network requests ${aborted.join(' ')}`);

          // 6. screenshots: every section, then the full page
          for (const id of await page.evaluate(() => Array.from(document.querySelectorAll('section.section')).map((s) => s.id))) {
            await page.locator(`#${id}`).screenshot({ path: path.join(OUT, 'crops', `${theme.name}-${width}-${id}.png`) });
          }
          await page.evaluate(() => window.scrollTo(0, 0));
          await page.screenshot({ path: path.join(OUT, `${theme.name}-${width}.png`), fullPage: true });
        } catch (e) {
          fail(`${theme.name} ${width}: ${String(e).split('\n')[0]}`);
          await page.screenshot({ path: path.join(OUT, `${theme.name}-${width}-ERROR.png`), fullPage: true }).catch(() => undefined);
        }
        await context.close();
      }
      // contrast does not depend on the width: one render per theme
      const context = await browser.newContext({ viewport: { width: 1024, height: 900 } });
      const page = await context.newPage();
      await page.route('**/*', (route) => (route.request().url().startsWith('file:') ? route.continue() : route.abort()));
      await page.goto(`file://${file}`, { waitUntil: 'load' });
      const rows = await page.evaluate(contrastReport);
      console.log('  contrast (text vs composited background):');
      for (const row of rows) {
        console.log(`    ${row.ratio.toFixed(2).padStart(5)}:1  ${row.fg} on ${row.bg}  ${row.selector}`);
        if (row.ratio < 4.5) fail(`${theme.name}: ${row.selector} contrast ${row.ratio.toFixed(2)}:1 < 4.5:1`);
      }
      await context.close();
      // skeleton: animated by default, a static shape under prefers-reduced-motion
      const skeletonAnimation = async (reducedMotion: 'no-preference' | 'reduce'): Promise<string> => {
        const c = await browser.newContext({ viewport: { width: 1024, height: 900 }, reducedMotion });
        const p = await c.newPage();
        await p.goto(`file://${file}`, { waitUntil: 'load' });
        const name = await p.evaluate(() => getComputedStyle(document.querySelector('.skeleton')!).animationName);
        await c.close();
        return name;
      };
      const animated = await skeletonAnimation('no-preference');
      const reduced = await skeletonAnimation('reduce');
      console.log(`  skeleton animation-name: default=${animated}, prefers-reduced-motion=${reduced}`);
      if (animated !== 'hltv-skeleton' || reduced !== 'none') fail(`${theme.name}: skeleton motion (default=${animated}, reduced=${reduced})`);
    }
  } finally {
    await browser.close();
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\nnon-file network requests attempted: ${network}`);
  console.log(failures ? `UI GALLERY: ${failures} failure(s)` : 'UI GALLERY: all checks passed');
  process.exit(failures ? 1 : 0);
}

void main().catch((e) => {
  console.error(String(e));
  process.exit(1);
});
