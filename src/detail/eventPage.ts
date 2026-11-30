import * as vscode from 'vscode';
import * as api from '../hltv/api';
import * as media from '../hltv/media';
import { EventDetail, EventStage, StageMatch } from '../hltv/types';
import { PanelRegistry, shellHtml, escapeHtml, emptyHtml, errorHtml, loadingHtml, panelKey } from './webviewCommon';
import { formatDate } from '../util/time';
import { t, webviewStrings } from '../i18n';
import { openMatchDetail } from './matchPage';
import { createMediaBatchHost, mediaBatchScript, MediaBatchHost } from './mediaBatch';

const registry = new PanelRegistry();

export function openEventDetail(url: string): void {
  const key = panelKey('events', url) ?? `event:${url}`;
  registry.getOrCreate(key, () => {
    const panel = vscode.window.createWebviewPanel('hltv.eventDetail', 'HLTV Event', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      enableFindWidget: true,
      // media proxy hands back local cache files for the bracket/swiss logos
      localResourceRoots: [vscode.Uri.file(media.mediaDir())],
    });
    const page = new EventDetailPage(panel, url);
    void page.load();
    return panel;
  });
}

/**
 * A page HLTV answered without an event — a wrong or a dead link: no name,
 * no stage, no team, nothing around it either.
 */
export function isEmptyEventPage(d: EventDetail): boolean {
  return !d.name.trim() && d.stages.length === 0 && d.stageEvents.length === 0 && d.teams.length === 0 && d.relatedEvents.length === 0 && !d.bracketHtml && !d.swissHtml;
}

class EventDetailPage {
  private mediaHost: MediaBatchHost;

  constructor(private panel: vscode.WebviewPanel, private url: string) {
    this.mediaHost = createMediaBatchHost(panel.webview);
    panel.onDidDispose(() => this.mediaHost.dispose());
    panel.webview.onDidReceiveMessage((msg: { type: string; url?: string; urls?: string[] }) => {
      if (this.mediaHost.handle(msg)) {
        return;
      }
      if (msg.type === 'openMatch' && msg.url) {
        openMatchDetail(msg.url);
      }
      if (msg.type === 'openEvent' && msg.url) {
        openEventDetail(msg.url);
      }
      if (msg.type === 'openLink' && msg.url) {
        void vscode.env.openExternal(vscode.Uri.parse(msg.url.startsWith('http') ? msg.url : 'https://www.hltv.org' + msg.url));
      }
      if (msg.type === 'refreshPage') {
        api.clearDetailCache(this.url);
        void this.load();
      }
    });
  }

  public async load(): Promise<void> {
    try {
      // the same skeleton the match and news pages show, so a page still loading can be told from one that is done
      this.panel.webview.html = shellHtml(t('web.loading'), loadingHtml(t('event.loadingPage')), this.panel.webview.cspSource, this.url);
      const d = await api.getEventDetail(this.url);
      if (isEmptyEventPage(d)) {
        // HLTV answered, but not with the event the link names: said so, not drawn as a page without content
        this.panel.title = t('page.emptyTitle');
        this.panel.webview.html = shellHtml(t('page.emptyTitle'), emptyHtml(t('page.emptyTitle'), t('event.emptyPage')), this.panel.webview.cspSource, this.url);
        return;
      }
      this.panel.title = d.name;
      // Brackets / Swiss rounds render natively only with the site's COMPLETE
      // stylesheet set. A missing layout sheet used to be cached for the rest
      // of the session while the brackets still went native (rendered broken,
      // and a Refresh of this page did not retry the sheet). An incomplete
      // set is now reported, falls back to the text views with a notice, and
      // a Refresh refetches just the missing sheet.
      const hasStages = Boolean(d.bracketHtml || d.swissHtml);
      const styles = hasStages ? await api.getSiteStylesheets(d.cssUrls).catch(() => null) : null;
      const stylesheetMissing = hasStages && !styles?.complete;
      this.render(d, stylesheetMissing ? '' : styles?.css ?? '', stylesheetMissing);
    } catch (e) {
      // the same failure block as the other pages: an alert, and a Retry that reloads this page
      this.panel.webview.html = shellHtml(t('page.loadFailed'), errorHtml(t('page.loadFailed'), String(e).split('\n')[0], { retry: true }), this.panel.webview.cspSource, this.url);
    }
  }

  private render(d: EventDetail, hltvCss: string, stylesheetMissing: boolean): void {
    this.panel.webview.html = buildEventHtml(d, hltvCss, this.panel.webview.cspSource, this.url, undefined, stylesheetMissing);
  }
}

/** "Stylesheet missing": the stages below are the text views; Retry reloads the page (and with it the missing sheet). */
function stylesheetNotice(): string {
  const refresh = escapeHtml(t('page.refresh'));
  return `<div class="error-state site-css-notice" role="status">
  <svg class="state-icon" viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" focusable="false">
    <rect x="2" y="2.5" width="12" height="11" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/>
    <path d="M2 6h12M5.5 6v7.5" fill="none" stroke="currentColor" stroke-width="1.5"/>
  </svg>
  <div class="error-state-body"><div class="error-state-title">${escapeHtml(t('event.cssUnavailable'))}</div></div>
  <div class="error-state-actions">
    <button type="button" class="btn btn-primary" data-action="retry"><span class="btn-icon" aria-hidden="true">⟳</span><span>${refresh}</span></button>
  </div>
</div>`;
}

/** Pure page builder shared by the webview and the offline preview. */
export function buildEventHtml(d: EventDetail, hltvCss: string, cspSource: string, url: string, forcedTheme?: string, stylesheetMissing = false): string {
    const themeKind = vscode.window.activeColorTheme?.kind;
    const themeClass: 'day-theme' | 'night-theme' =
      themeKind === vscode.ColorThemeKind.Light || themeKind === vscode.ColorThemeKind.HighContrastLight
        ? 'day-theme'
        : 'night-theme';
    const parts: string[] = [];
    if (stylesheetMissing) {
      parts.push(stylesheetNotice());
    }
    parts.push(`<h1>${escapeHtml(d.name)}</h1>`);
    parts.push(
      `<p class="meta">${[
        d.dateStart ? formatDate(d.dateStart) : '',
        d.dateEnd ? `— ${formatDate(d.dateEnd)}` : '',
        d.prize,
        d.teamsCount ? escapeHtml(t('event.teamsCount', { n: d.teamsCount })) : '',
        d.location,
      ]
        .map((s) => (s ? escapeHtml(String(s)) : ''))
        .filter(Boolean)
        .join(' · ')}</p>`,
    );

    if (d.formats.length) {
      parts.push(`<h2>${t('event.formats')}</h2><table>`);
      for (const f of d.formats) {
        parts.push(`<tr><th>${escapeHtml(f.name)}</th><td>${escapeHtml(f.value.replace(/\n/g, ' '))}</td></tr>`);
      }
      parts.push('</table>');
    }

    const stages = d.stages ?? [];
    // native brackets need the site's WHOLE stylesheet set: a missing layout
    // sheet must mean the text views, whatever else `hltvCss` holds
    const native = Boolean(hltvCss && !stylesheetMissing && (stages.some((stage) => stage.html) || d.bracketHtml || d.swissHtml));
    if (stages.length) {
      parts.push(`<style>${STAGE_CSS}</style>`);
      if (d.stageEvents.length) {
        parts.push(`<section class="event-stage-events"><h2>${escapeHtml(t('event.stages'))}</h2><div class="event-stage-event-list">`);
        for (const event of d.stageEvents) {
          const label = event.label || event.name;
          const date = event.dateStart === null ? '' : formatDate(event.dateStart);
          const item = `<span class="event-stage-event-label">${escapeHtml(label)}</span><strong>${escapeHtml(event.name)}</strong>${date ? `<span class="event-stage-event-date">${escapeHtml(date)}</span>` : ''}`;
          parts.push(
            event.active
              ? `<div class="event-stage-event is-active" aria-current="page">${item}<span class="badge badge-next">${escapeHtml(t('event.currentStage'))}</span></div>`
              : `<a class="event-stage-event eventlink" href="#" data-url="${escapeHtml(event.url)}">${item}</a>`,
          );
        }
        parts.push('</div></section>');
      }
      if (native) {
        // Stage HTML stays in source order: BLAST groups, playoffs and Swiss
        // rounds need their page-defined grouping and ordering kept intact.
        const css = hltvCss
          .replace(/url\((['"]?)\/([^'")]+)\1\)/g, 'url($1https://www.hltv.org/$2$1)')
          .replace(/url\((['"]?)\.\.\/([^'")]+)\1\)/g, 'url($1https://www.hltv.org/$2$1)');
        parts.push('<style>' + css + '</style>');
        parts.push(
          `<style>
html,body{background:var(--vscode-editor-background)!important;background-image:none!important}
body{max-width:1028px!important;margin:0 auto!important;overflow-x:hidden}
.hltv-native{overflow-x:auto}
body:not(.logos-on) .hltv-native img{display:none}
.hltv-native .media-slot.filled{display:inline-block}
.hltv-native .media-slot.filled img{display:inline-block;max-width:100%;height:auto;vertical-align:middle}
.hltv-native a{cursor:pointer}
.hltv-native .bracket-match{cursor:pointer}
/* bracket slot logos: the site sizes the CONTAINER (16px flex box) and
   lets the img fill it via max-100%; our slot span must bridge the two —
   fill the container box, img fills the span with object-fit */
.hltv-native .slot-team-image-container .media-slot{height:100%;width:100%}
.hltv-native .slot-team-image-container .media-slot img{height:100%;width:100%;object-fit:contain;display:block}
.hltv-native .swiss-visual-team .media-slot{display:flex;align-items:center;justify-content:center;width:100%;height:100%;max-width:100%;max-height:100%}
.hltv-native .swiss-visual-team .media-slot img{display:block;width:auto;height:auto;max-width:100%;max-height:100%;object-fit:contain}
.teamgrid .media-slot.logo-slot img{height:20px;width:auto;vertical-align:middle}
.teamgrid .media-slot.logo-slot{display:inline-block;vertical-align:middle}</style>`,
        );
      }
      parts.push(`<div class="event-stages${native ? ' hltv-native' : ''} ${themeClass}">${stages.map((stage, index) => renderStage(stage, index, native)).join('')}</div>`);
    } else {
      if (native) {
        // Compatibility for event details generated by older parser versions.
        const css = hltvCss
          .replace(/url\((['"]?)\/([^'")]+)\1\)/g, 'url($1https://www.hltv.org/$2$1)')
          .replace(/url\((['"]?)\.\.\/([^'")]+)\1\)/g, 'url($1https://www.hltv.org/$2$1)');
        parts.push(`<style>${css}</style>`);
        parts.push(`<div class="hltv-native ${themeClass}">${d.bracketHtml}${d.swissHtml}</div><hr/>`);
      } else {
        // fallback: text cards (no native markup or stylesheet available)
        if (d.brackets.length) {
          for (const section of d.brackets) {
            parts.push(`<h2>${escapeHtml(section.title)}</h2>`);
            for (const round of section.rounds) {
              parts.push(`<h3 class="meta">${escapeHtml(round.name)}</h3>`);
              for (const mu of round.matchups) {
                const hasScore = mu.score1 !== null && mu.score2 !== null;
                const body = hasScore
                  ? `${escapeHtml(mu.team1)} <strong>${mu.score1} - ${mu.score2}</strong> ${escapeHtml(mu.team2)}`
                  : `${escapeHtml(mu.team1)} vs ${escapeHtml(mu.team2)}`;
                const link = mu.matchUrl ? `<a href="#" class="matchlink" data-url="${escapeHtml(mu.matchUrl)}">${body}</a>` : body;
                parts.push(`<p class="matchline">${link}</p>`);
              }
            }
          }
        }
        if (d.swiss.length) {
          parts.push(`<h2>${t('event.swiss')}</h2>`);
          for (const col of d.swiss) {
            if (!col.matchups.length) {
              continue;
            }
            parts.push(`<h3 class="meta">${escapeHtml(col.title || '')} (${col.matchups.length})</h3>`);
            for (const mu of col.matchups) {
              parts.push(`<p class="matchline">${escapeHtml(mu)}</p>`);
            }
          }
        }
      }
    }

    if (d.teams.length) {
      if (d.teams.some((team) => team.logo)) {
        parts.push(`<button id="logoToggle" class="media-toggle" data-on="0">${t('event.loadLogos')}</button>`);
      }
      parts.push(`<h2>${t('event.teams')} <span class="sub">${t('event.teamsSub')}</span></h2><div class="teamgrid">`);
      for (const team of d.teams) {
        const ranks = [team.worldRank ? `HLTV ${team.worldRank}` : '', team.vrsRank ? `VRS ${team.vrsRank}` : ''].filter(Boolean).join(' / ');
        const logoUrl = team.logo ? (team.logo.startsWith('/') ? `https://www.hltv.org${team.logo}` : team.logo) : '';
        parts.push(
          `<div class="teamcell">${logoUrl ? `<span class="media-slot logo-slot" data-kind="image" data-src="${escapeHtml(logoUrl)}"></span> ` : ''}<strong>${escapeHtml(team.name)}</strong>${ranks ? ` <span class="muted">${escapeHtml(ranks)}</span>` : ''}</div>`,
        );
      }
      parts.push('</div>');
    }

    if (d.relatedEvents.length) {
      parts.push(`<h2>${t('event.related')}</h2>`);
      for (const re of d.relatedEvents) {
        parts.push(`<p class="matchline"><a href="#" class="eventlink" data-url="${escapeHtml(re.url)}">${escapeHtml(re.name)}</a></p>`);
      }
    }

    const script = `
const STR = ${JSON.stringify(webviewStrings())};
let logoLoadAttempted = false;
window.hltvMedia.onResult = function (result) {
  if (!result.ok || !document.body.classList.contains('logos-on')) return;
  document.querySelectorAll('.media-slot[data-kind="image"]').forEach(slot => {
    if (slot.dataset.src !== result.url || slot.querySelector('img')) return;
    const img = document.createElement('img');
    img.alt = slot.getAttribute('title') || '';
    img.decoding = 'async';
    img.src = result.uri;
    slot.appendChild(img);
  });
};
document.querySelectorAll('.matchlink').forEach(a => a.addEventListener('click', e => {
  e.preventDefault(); vsApi().postMessage({ type: 'openMatch', url: a.dataset.url });
}));
document.querySelectorAll('.stage-match-link').forEach(a => a.addEventListener('click', e => {
  e.preventDefault(); vsApi().postMessage({ type: 'openMatch', url: a.dataset.url });
}));
document.querySelectorAll('.eventlink').forEach(a => a.addEventListener('click', e => {
  e.preventDefault(); vsApi().postMessage({ type: 'openEvent', url: a.dataset.url });
}));
// rendered bracket / swiss blocks: click opens the match page in-editor;
// hover shows the teams (and scores when present) so slots read fine even
// with logos off. Names are taken PER TEAM CONTAINER (.team / .swiss-visual-
// team): bracket logos come in day/night pairs sharing one title, so a flat
// [title] scan would read the same team twice ("VITALITY vs VITALITY").
document.querySelectorAll('.bracket-match').forEach(m => {
  const containers = m.querySelectorAll('.team, .swiss-visual-team');
  const names = [...containers]
    .map((c) => (c.querySelector('.team-name')?.textContent.trim() || c.querySelector('[title]')?.getAttribute('title') || '').trim())
    .filter(Boolean);
  if (names.length >= 2) {
    const results = [...m.querySelectorAll('.result')].map(r => r.textContent.trim());
    if (results.length >= 2) {
      m.title = names[0] + ' ' + (results[0] ?? '') + ' - ' + (results[1] ?? '') + ' ' + names[1];
    } else {
      m.title = names[0] + ' vs ' + names[1];
    }
  }
  m.addEventListener('click', e => {
    e.preventDefault();
    if (m.dataset.url) vsApi().postMessage({ type: 'openMatch', url: m.dataset.url });
  });
});
// native bracket/swiss links: match pages open in-editor, everything else external
document.querySelectorAll('.natlink').forEach(a => a.addEventListener('click', e => {
  e.preventDefault();
  const href = a.getAttribute('href') || '';
  if (!href || href.charAt(0) === '#') return;
  if (/^\\/matches\\//.test(href)) { vsApi().postMessage({ type: 'openMatch', url: href }); return; }
  if (/^\\/events\\//.test(href)) { vsApi().postMessage({ type: 'openEvent', url: href }); return; }
  const target = href.charAt(0) === '/' ? 'https://www.hltv.org' + href : href;
  vsApi().postMessage({ type: 'openLink', url: target });
}));
// one toggle loads/clears ALL logos (bracket, swiss, team grid) through the
// host media proxy — direct loads are Cloudflare-challenged
document.getElementById('logoToggle')?.addEventListener('click', (e) => {
  const btn = e.currentTarget;
  const turnOn = btn.dataset.on !== '1';
  btn.dataset.on = turnOn ? '1' : '0';
  btn.textContent = turnOn ? STR.hideLogos : STR.loadLogos;
  btn.title = '';
  btn.classList.toggle('active', turnOn);
  document.body.classList.toggle('logos-on', turnOn);
  if (!turnOn) {
    window.hltvMedia.cancel();
    document.querySelectorAll('.media-slot').forEach(slot => {
      slot.classList.remove('filled');
      slot.querySelectorAll('img').forEach(el => el.remove());
    });
    return;
  }
  const urls = [];
  document.querySelectorAll('.media-slot[data-kind="image"]').forEach(slot => {
    slot.classList.add('filled');
    urls.push(slot.dataset.src);
  });
  const bypassFailureCache = logoLoadAttempted;
  logoLoadAttempted = true;
  window.hltvMedia.load(urls, { bypassFailureCache }).then(result => {
    if (!result.cancelled && result.fail) {
      const button = document.getElementById('logoToggle');
      if (button && button.dataset.on === '1') {
        button.textContent = STR.hideLogos + ' · ' + STR.logosFailed.replace('{n}', String(result.fail));
        button.title = STR.logoRetry;
      }
    }
  });
});`;

    return shellHtml(
      `${d.name} | HLTV`,
      parts.join('') + `<script>${mediaBatchScript()}</script><script>${script}</script>`,
      cspSource,
      url,
      native ? (forcedTheme ?? themeClass) : undefined,
    );
}

const STAGE_CSS = `
.event-stages{display:grid;gap:var(--hltv-gap)}
.event-stage{min-width:0;padding:var(--hltv-card-pad);border:1px solid var(--hltv-border);border-radius:var(--hltv-radius);background:var(--hltv-card-bg)}
.event-stage-header{display:flex;align-items:flex-start;justify-content:space-between;gap:var(--hltv-space-3);margin-bottom:var(--hltv-space-3)}
.event-stage-heading{min-width:0;margin:0}
.event-stage-section{display:block;color:var(--hltv-fg-muted);font-size:var(--hltv-font-size-aux);font-weight:400}
.event-stage-counts{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:var(--hltv-space-2);color:var(--hltv-fg-muted);font-size:var(--hltv-font-size-aux)}
.event-stage-note{margin:0 0 var(--hltv-space-3);color:var(--hltv-fg-muted-strong)}
.event-stage-events{margin:var(--hltv-gap) 0}
.event-stage-event-list{display:flex;flex-wrap:wrap;gap:var(--hltv-space-2)}
.event-stage-event{display:flex;flex:1 1 220px;min-width:0;align-items:center;gap:var(--hltv-space-2);padding:var(--hltv-space-2) var(--hltv-space-3);border:1px solid var(--hltv-border);border-radius:var(--hltv-radius);color:var(--hltv-fg);text-decoration:none;background:var(--hltv-card-bg)}
.event-stage-event:hover{background:var(--hltv-hover)}
.event-stage-event strong{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.event-stage-event-label,.event-stage-event-date{color:var(--hltv-fg-muted);font-size:var(--hltv-font-size-aux);white-space:nowrap}
.event-stage-event-date{margin-left:auto}
.event-stage-event.is-active{border-color:var(--hltv-accent)}
.stage-details{margin-top:var(--hltv-space-3);border-top:1px solid var(--hltv-border);padding-top:var(--hltv-space-2)}
.stage-details summary{cursor:pointer;color:var(--hltv-link)}
.stage-details .table-scroll{margin-top:var(--hltv-space-2)}
.stage-match-list{display:grid;gap:var(--hltv-space-1);margin:var(--hltv-space-2) 0 0;padding-left:var(--hltv-space-4)}
.stage-match-list a{color:var(--hltv-link)}
@media(max-width:480px){.event-stage{padding:var(--hltv-space-2)}.event-stage-header{display:block}.event-stage-counts{justify-content:flex-start;margin-top:var(--hltv-space-1)}}
`;

function renderStage(stage: EventStage, index: number, native: boolean): string {
  const section = stage.section && stage.section !== stage.title ? `<span class="event-stage-section">${escapeHtml(stage.section)}</span>` : '';
  const counts = `<span>${escapeHtml(t('event.stageSlots', { n: stage.totals.matches }))}</span><span>${escapeHtml(t('event.stageMatchPages', { n: stage.totals.withId }))}</span>`;
  const note = stage.simulated ? `<p class="event-stage-note">${escapeHtml(t('event.simulatedStage'))}</p>` : '';
  const content = native && stage.html ? stage.html : renderStageFallback(stage);
  const details = stage.kind === 'swiss' ? renderSwissDetails(stage) : '';
  return `<section class="event-stage" data-stage-index="${index}" data-stage-kind="${stage.kind}" data-stage-title="${escapeHtml(stage.title)}">
  <header class="event-stage-header">
    <h2 class="event-stage-heading">${section}${escapeHtml(stage.title)}</h2>
    <div class="event-stage-counts">${counts}</div>
  </header>
  ${note}${content}${details}
</section>`;
}

function renderStageFallback(stage: EventStage): string {
  if (stage.kind === 'bracket') {
    return (stage.rounds ?? [])
      .map((round) => {
        const matches = round.slots.filter((match) => match.id !== null || match.status !== 'tbd');
        if (!matches.length) return '';
        return `<h3>${escapeHtml(round.name)}</h3>${matches.map(renderStageMatch).join('')}`;
      })
      .join('');
  }
  return (stage.columns ?? [])
    .map((column) => {
      const matches = column.matches.filter((match) => match.id !== null || match.status !== 'tbd');
      if (!matches.length) return '';
      return `<h3>${escapeHtml(column.title)}</h3>${matches.map(renderStageMatch).join('')}`;
    })
    .join('');
}

function renderStageMatch(match: StageMatch): string {
  const score = match.score1 !== null && match.score2 !== null ? ` <strong>${match.score1} - ${match.score2}</strong>` : '';
  const label = `${escapeHtml(match.team1)} vs ${escapeHtml(match.team2)}${score}`;
  return match.url
    ? `<p class="matchline"><a class="matchlink" href="#" data-url="${escapeHtml(match.url)}">${label}</a></p>`
    : `<p class="matchline">${label}</p>`;
}

/** Swiss team records and every uniquely identified match stay available outside HLTV's hidden Detailed view. */
function renderSwissDetails(stage: EventStage): string {
  const teams = stage.teams ?? [];
  const matches = stage.matches.filter((match) => match.id !== null && match.url);
  if (!teams.length && !matches.length) return '';
  const standings = teams.length
    ? `<div class="table-scroll"><table><thead><tr><th>${escapeHtml(t('event.team'))}</th><th>${escapeHtml(t('event.vrsRank'))}</th><th class="num">${escapeHtml(t('event.matchesPlayed'))}</th><th>${escapeHtml(t('event.rounds'))}</th><th>${escapeHtml(t('event.record'))}</th></tr></thead><tbody>${teams
        .map(
          (team) =>
            `<tr><th>${escapeHtml(team.team)}</th><td>${escapeHtml(team.vrsRank ?? '—')}</td><td class="num">${team.matches ?? '—'}</td><td>${team.roundsWon ?? '—'} - ${team.roundsLost ?? '—'}</td><td>${escapeHtml(team.record || '—')}</td></tr>`,
        )
        .join('')}</tbody></table></div>`
    : '';
  const matchList = matches.length
    ? `<details class="stage-details"><summary>${escapeHtml(t('event.matchLinks', { n: matches.length }))}</summary><ul class="stage-match-list">${matches
        .map((match) => {
          const score = match.score1 !== null && match.score2 !== null ? ` · ${match.score1} - ${match.score2}` : '';
          return `<li><a class="stage-match-link" href="#" data-url="${escapeHtml(match.url!)}">${escapeHtml(match.team1)} vs ${escapeHtml(match.team2)}${score}</a></li>`;
        })
        .join('')}</ul></details>`
    : '';
  const teamDetails = standings
    ? `<details class="stage-details"><summary>${escapeHtml(t('event.standings', { n: teams.length }))}</summary>${standings}</details>`
    : '';
  return `<div class="event-stage-details">${teamDetails}${matchList}</div>`;
}
