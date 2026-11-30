import * as vscode from 'vscode';
import * as api from '../hltv/api';
import * as media from '../hltv/media';
import { NewsComment, NewsDetail } from '../hltv/types';
import { PanelRegistry, shellHtml, escapeHtml, panelKey, loadingHtml, errorHtml } from './webviewCommon';
import { createMediaBatchHost, mediaBatchScript, MediaBatchHost } from './mediaBatch';
import { openMatchDetail } from './matchPage';
import { openEventDetail } from './eventPage';
import { formatDateTime } from '../util/time';
import { t } from '../i18n';

const registry = new PanelRegistry();

/** Reply indent stops here: deeper answers (HLTV threads go eight levels down) keep the widest indent and name their parent. */
const MAX_COMMENT_INDENT = 6;
const COMMENT_INDENT_PX = 18;

export function openNewsDetail(url: string): void {
  const key = panelKey('news', url) ?? `news:${url}`;
  registry.getOrCreate(key, () => {
    const panel = vscode.window.createWebviewPanel('hltv.newsDetail', 'HLTV News', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      enableFindWidget: true,
      // the media proxy hands back local cache files; without whitelisting
      // the dir here VSCode refuses to serve them (broken-image placeholders)
      localResourceRoots: [vscode.Uri.file(media.mediaDir())],
    });
    const page = new NewsDetailPage(panel, url);
    void page.load();
    return panel;
  });
}

/**
 * Build the COMPLETE native-rendering page body for a news article: media
 * toggle, headline, HLTV's own stylesheet (with our chrome-removal overrides),
 * the sanitized original article markup, the comments and the interaction
 * script. Pure on purpose: the extension webview and the offline preview
 * harness share this exact code path, so what the harness screenshots is
 * byte-identical to what users see.
 *
 * themeClass is HLTV's own day/night theme ("day-theme" / "night-theme") and
 * must ALSO be set on <html> by the shell (theme vars live on :root.<theme>).
 *
 * An empty hltvCss means the stylesheet could not be fetched: the article is
 * then laid out by FALLBACK_CSS, under a dismissible notice with a Retry.
 */
export function buildNativeNewsHtml(
  title: string,
  metaLine: string,
  d: NewsDetail,
  hltvCss: string,
  themeClass: 'day-theme' | 'night-theme',
  vscodeVars = '',
): string {
  const siteCss = hltvCss.trim() ? prepareSiteCss(hltvCss) : '';
  const parts: string[] = [];
  parts.push(`<button id="mediaToggle" class="media-toggle" type="button" data-on="0" aria-pressed="false">${escapeHtml(t('news.loadMedia'))}</button>`);
  parts.push(`<h1>${escapeHtml(title)}</h1>`);
  parts.push(`<p class="meta">${metaLine}</p>`);
  parts.push(siteCss ? `<style>${siteCss}</style>` : stylesheetNotice());
  // chrome removal comes AFTER the site css: it is inlined in the body and
  // would otherwise override the shell's page-level rules (same specificity)
  parts.push(`<style>${vscodeVars}\n${PAGE_CSS}\n${siteCss ? '' : FALLBACK_CSS}</style>`);
  // `newsdsl` scope is required: HLTV scopes every embedded news widget
  // (.newsitem-match-result etc.) under `.newsdsl .…`; without this ancestor
  // the widgets fall back to stacked block layout.
  parts.push(`<div class="hltv-native ${themeClass} newsdsl${siteCss ? '' : ' no-site-css'}">${d.bodyHtml}</div>`);
  parts.push(commentsHtml(d.comments));
  parts.push(`<script>${mediaBatchScript()}</script>`);
  parts.push(`<script>${interactionScript()}</script>`);
  return parts.join('\n');
}

/**
 * The site stylesheet, ready for the webview:
 * - the webview has no hltv.org origin: url(/img/…) / url(../fonts/…) would
 *   resolve against the webview and 404, so every url is absolutized (the
 *   font files included — a font is text, not media);
 * - every image url() also goes through --hltv-img (PAGE_CSS): `none` until
 *   the user turns the media on, the url itself afterwards. A background that
 *   no rule applies is never requested, so "media off" holds for the site CSS
 *   as well. @font-face blocks are exempt from that second step.
 */
function prepareSiteCss(css: string): string {
  // split keeps the @font-face blocks (odd indices) as their own items
  return css
    .split(/(@font-face\s*\{[^}]*\})/g)
    .map((part, i) =>
      part.replace(CSS_URL, (_m, quote: string, ref: string) => {
        const url = `url(${quote}${absolutize(ref)}${quote})`;
        return i % 2 ? url : `var(--hltv-img,${url})`;
      }),
    )
    .join('');
}

const CSS_URL = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;

function absolutize(ref: string): string {
  if (ref.startsWith('/')) {
    return `https://www.hltv.org${ref}`;
  }
  if (ref.startsWith('../')) {
    return `https://www.hltv.org/${ref.slice(3)}`;
  }
  return ref;
}

/**
 * Page rules on top of the shell and the site css — layout and the media
 * slots only. The article's colours are HLTV's own (day or night theme,
 * picked from the VS Code colour theme): cards, zebra rows and score chips
 * keep their backgrounds whatever the media state, nothing is stripped.
 */
const PAGE_CSS = `
html,body{background:var(--vscode-editor-background)!important;background-image:none!important}
/* the inlined site css loads after the shell styles and overrides its
   page-level rules (same specificity): re-assert the centered column. The
   site's own body rule pads its navbar and, below 500px, locks scrolling. */
html{overflow-y:auto!important}
body{min-width:0!important;margin:0 auto!important;padding-top:0!important;overflow:visible!important}
.hltv-native{min-width:0;max-width:100%}
.hltv-native .text-ellipsis,.hltv-native .newstext-con{max-width:none}
.hltv-native a{cursor:pointer}
/* wide tables get their own scrollbar from the shell's wrapper (the script
   puts it around every table); next to the site's own table chrome the
   wrapper stays invisible */
.hltv-native .table-scroll{border:0;background:transparent}

/* ---- media gate: nothing below loads while media is off ---- */
:root{--hltv-img:none}
:root:has(body.media-on){--hltv-img:initial}
/* a picture slot is zero-size, out of the flow and invisible — not display:none:
   after a geometry read and a viewport change (a resized panel) Chromium can
   lay a box that appears from display:none at a stale width of 0 */
body:not(.media-on) .media-slot[data-kind="image"]{display:block;position:absolute;width:0;height:0;margin:0;border:0;padding:0;overflow:hidden;visibility:hidden}
/* an embed is still announced while media is off: a text pill, no request */
body:not(.media-on) .media-slot[data-kind="embed"]{display:inline-flex}
/* a live-blog fragment's match line is two crests around "vs.": nothing to
   show without them */
body:not(.media-on) .hltv-native .fragment-headline-match-wrapper{display:none}

/* ---- slots: idle → loading → loaded | failed ---- */
.media-slot .slot-note{display:inline-flex;align-items:center;gap:var(--hltv-space-2);max-width:100%;padding:2px 8px;border:1px dashed var(--hltv-border);border-radius:var(--hltv-radius);font-size:var(--hltv-font-size-aux);color:var(--hltv-fg-muted-strong);background:var(--hltv-bg);white-space:nowrap}
.media-slot .slot-retry{min-height:0;margin:0;padding:0 6px;font-size:var(--hltv-font-size-aux)}
/* article pictures and embeds: from the first moment on, a 16:9 box — nothing
   below moves when the bytes arrive. A one-cell grid stacks the label and
   the picture / frame (no positioned descendants: Blink may lay those out
   with a stale width when a script measures right after the toggle). */
body.media-on .media-slot.is-box{display:grid;width:100%;max-width:100%;aspect-ratio:16/9;margin:var(--hltv-space-3) 0;border:1px dashed var(--hltv-border);border-radius:var(--hltv-radius);background:var(--hltv-hover)}
body.media-on .media-slot.is-box[data-state="loaded"]{border-color:transparent;background:none}
body.media-on .media-slot.is-box>*{grid-area:1/1;place-self:center;min-width:0;min-height:0}
body.media-on .media-slot.is-box img,
body.media-on .media-slot.is-box iframe{place-self:stretch;display:block;width:100%;height:100%;max-width:none;border:0;border-radius:var(--hltv-radius)}
body.media-on .media-slot.is-box img{object-fit:contain}
/* the picture is shown once its real ratio is known (the load handler sets it) */
body.media-on .media-slot.is-box[data-state="loading"] img{visibility:hidden}
/* inline pictures (flags, logos, crests): the slot keeps the site's sizing
   classes, the recreated img fills it */
body.media-on .media-slot[data-kind="image"]:not(.is-box){display:inline-block;max-width:100%;vertical-align:middle}
body.media-on .media-slot[data-kind="image"]:not(.is-box) img{display:inline-block;width:auto;height:auto;max-width:100%;max-height:100%;vertical-align:middle}
/* an inline slot that failed drops the picture's size and shows its retry */
body.media-on .media-slot[data-kind="image"]:not(.is-box)[data-state="failed"]{display:inline-flex;width:auto;height:auto;vertical-align:baseline}
body.media-on .media-slot[data-kind="image"]:not(.is-box)[data-state="failed"] .slot-note{padding:0;border-style:solid}

/* match widget team cell: small crest inline before the name */
.hltv-native .newsitem-match-result-team{display:flex;align-items:center;justify-content:center;gap:8px}
.hltv-native .newsitem-match-result-team-logo-con{width:26px;height:26px;flex:0 0 26px;margin:0}
.hltv-native .newsitem-match-result-team-con{padding-top:8px;padding-bottom:8px}
/* flag watermarks: the slot span carries the original classes, img fills it */
.hltv-native .newsitem-match-result-team-flag-left img,
.hltv-native .newsitem-match-result-team-flag-right img{height:100%;width:auto;max-width:none;display:block}
/* stats-table header crest: site sizes the element (16px) via this class —
   the recreated img must fill the slot span, not render at natural size */
.hltv-native .newsitem-match-stats-logo{height:16px;width:16px}
.hltv-native .newsitem-match-stats-logo img{height:100%;width:auto;max-width:none;display:inline-block;vertical-align:middle}
.hltv-native .videoCon{margin:1em 0}
.hltv-native .videoWrapper{height:auto!important;padding-bottom:0!important;min-height:0!important;background:none!important}

/* ---- refresh state: kept above the old content until the new page is ready ---- */
.refresh-state{margin:var(--hltv-space-2) 0 0}
.refresh-state .status-indicator{color:var(--hltv-fg-muted-strong)}

/* ---- comments ---- */
.comments{margin-top:var(--hltv-gap);padding-top:var(--hltv-gap);border-top:1px solid var(--hltv-border)}
.comments .comment .num{color:var(--hltv-fg-muted-strong)}
/* the thread line keeps the parent/child relation visible under the indent cap */
.comments .comment.is-reply{border-top:0;border-left:2px solid var(--hltv-border);padding-left:var(--hltv-space-2)}
.comments .comment .reply-to{color:var(--hltv-fg-muted)}
`;

/**
 * Plain layout for the article when the site stylesheet is missing: the same
 * information in the shell's typography (text, widget numbers, fragments).
 */
const FALLBACK_CSS = `
.hltv-native.no-site-css{font-size:var(--hltv-font-size-body);line-height:1.6}
.hltv-native.no-site-css p{margin:var(--hltv-space-3) 0 0}
.hltv-native.no-site-css .headertext{font-size:var(--hltv-font-size-section);font-weight:600;line-height:1.35}
.hltv-native.no-site-css .imagetext{color:var(--hltv-fg-muted);font-size:var(--hltv-font-size-aux)}
.hltv-native.no-site-css a{color:var(--hltv-link)}
.hltv-native.no-site-css .newsitem-match-result{margin:var(--hltv-space-3) 0 0;padding:var(--hltv-card-pad);border:1px solid var(--hltv-border);border-radius:var(--hltv-radius);background:var(--hltv-card-bg)}
.hltv-native.no-site-css .newsitem-match-result-top{display:flex;flex-wrap:wrap;justify-content:space-between;gap:var(--hltv-space-2);color:var(--hltv-fg-muted);font-size:var(--hltv-font-size-aux)}
.hltv-native.no-site-css .newsitem-match-result-team{display:inline-block;margin:0 var(--hltv-space-3);font-size:var(--hltv-font-size-section);font-weight:600}
.hltv-native.no-site-css .newsitem-match-result-score{display:inline-block;min-width:30px;box-sizing:border-box;padding:0 6px;text-align:center;font-weight:600;color:var(--hltv-fg);border:1px solid var(--hltv-border);border-radius:4px}
.hltv-native.no-site-css .newsitem-match-result-score.scorewon{color:var(--hltv-win-text);background:color-mix(in srgb,var(--hltv-win) 16%,transparent);border-color:color-mix(in srgb,var(--hltv-win) 45%,transparent)}
.hltv-native.no-site-css .newsitem-match-result-score.scorelost{color:var(--hltv-lost-text);background:color-mix(in srgb,var(--hltv-lost) 16%,transparent);border-color:color-mix(in srgb,var(--hltv-lost) 45%,transparent)}
.hltv-native.no-site-css .newsitem-match-result-map,.hltv-native.no-site-css .newsitem-match-result-score-con>div{display:flex;justify-content:center;gap:var(--hltv-space-4);margin-top:var(--hltv-space-2)}
.hltv-native.no-site-css .newsitem-match-result-date,.hltv-native.no-site-css .newsitem-match-result-map-score-faded{color:var(--hltv-fg-muted)}
.hltv-native.no-site-css .newsitem-match-stats{margin-top:var(--hltv-space-3)}
.hltv-native.no-site-css .fragment{margin-top:var(--hltv-gap);padding-top:var(--hltv-gap);border-top:1px solid var(--hltv-border)}
.hltv-native.no-site-css .fragment-headline{font-size:var(--hltv-font-size-section);font-weight:600}
.hltv-native.no-site-css .fragment-author-time-wrapper,.hltv-native.no-site-css .fragment-headline-match-wrapper{color:var(--hltv-fg-muted);font-size:var(--hltv-font-size-aux)}
`;

/** "Stylesheet missing": the article below is readable all the same. Retry reloads the page, the cross closes the notice. */
function stylesheetNotice(): string {
  const refresh = escapeHtml(t('page.refresh'));
  const dismiss = escapeHtml(t('news.dismiss'));
  return `<div class="error-state site-css-notice" role="status">
  <svg class="state-icon" viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" focusable="false">
    <rect x="2" y="2.5" width="12" height="11" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/>
    <path d="M2 6h12M5.5 6v7.5" fill="none" stroke="currentColor" stroke-width="1.5"/>
  </svg>
  <div class="error-state-body"><div class="error-state-title">${escapeHtml(t('news.cssUnavailable'))}</div></div>
  <div class="error-state-actions">
    <button type="button" class="btn btn-primary" data-action="retry"><span class="btn-icon" aria-hidden="true">⟳</span><span>${refresh}</span></button>
    <button type="button" class="btn" data-action="dismiss" aria-label="${dismiss}" title="${dismiss}"><span class="btn-icon" aria-hidden="true">✕</span></button>
  </div>
</div>`;
}

/**
 * The comments, indented by reply depth (capped). A reply addresses the
 * nearest earlier comment one level up — the nesting carries that relation,
 * the comment itself does not — so it is named in a "reply to" marker.
 */
function commentsHtml(comments: NewsComment[]): string {
  if (!comments.length) {
    return '';
  }
  const replyTo = t('news.replyTo', { n: '{n}' });
  const parents: string[] = []; // number of the last comment seen at each depth
  const rows = comments.map((c) => {
    const parent = c.depth > 0 ? parents[c.depth - 1] : undefined;
    parents[c.depth] = c.num;
    parents.length = c.depth + 1;
    return commentHtml(c, parent, replyTo);
  });
  return (
    `<section class="section comments"><h2 class="section-title">${escapeHtml(t('news.comments'))}` +
    ` <span class="section-sub">(${comments.length})</span></h2>${rows.join('')}</section>`
  );
}

function commentHtml(c: NewsComment, parent: string | undefined, replyTo: string): string {
  const head = [
    c.author ? `<span class="author">${escapeHtml(c.author)}</span>` : '',
    c.fan ? escapeHtml(t('news.fanOf', { p: c.fan })) : '',
    c.time ? escapeHtml(formatDateTime(c.time)) : '',
    c.plus ? `+${escapeHtml(c.plus)}` : '',
  ].filter(Boolean).join(' · ');
  const marker = parent ? ` <span class="reply-to">↳ ${escapeHtml(replyTo.replace('{n}', parent))}</span>` : '';
  return (
    `<div class="comment${c.depth ? ' is-reply' : ''}" data-depth="${c.depth}" style="margin-left:${Math.min(c.depth, MAX_COMMENT_INDENT) * COMMENT_INDENT_PX}px">` +
    `<div class="head">${c.num ? `<span class="num">#${escapeHtml(c.num)}</span> · ` : ''}${head}${marker}</div>` +
    `<div class="body">${escapeHtml(c.text)}</div></div>`
  );
}

/** Strings the page script needs; `{n}` / `{p}` placeholders are filled at runtime. */
function pageStrings(): Record<string, string> {
  return {
    loadMedia: t('news.loadMedia'),
    hideMedia: t('news.hideMedia'),
    image: t('news.image'),
    embed: t('news.embed', { p: '{p}' }),
    mediaFailed: t('news.mediaFailed'),
    mediaFailedCount: t('news.mediaFailedCount', { n: '{n}' }),
    retry: t('news.retryMedia'),
    refreshing: t('news.refreshing'),
    refreshError: errorHtml(t('page.loadFailed'), '', { retry: true }),
  };
}

/**
 * Webview-side behavior: link routing, the media toggle and its slot state
 * machine, the refresh state and the theme switch. No timer anywhere: every
 * step is driven by a message or an event.
 *
 * A slot goes `loading` when the toggle asks for its url, `loaded` only in
 * the <img> load event (an embed's, in its iframe's) and `failed` in the
 * error event or when the host reports the url as failed. A failed slot
 * carries a retry control that asks for that url alone, past the cache's
 * failure memory.
 */
function interactionScript(): string {
  return `
var STR = ${JSON.stringify(pageStrings())};
function post(msg) {
  var api = (typeof vsApi === 'function') ? vsApi() : null;
  if (api) api.postMessage(msg);
}
window.addEventListener('message', function (ev) {
  var m = ev.data || {};
  if (m.type === 'themeChanged' && (m.themeClass === 'day-theme' || m.themeClass === 'night-theme')) {
    // the HLTV theme class lives on <html> (theme vars, day-only / night-only
    // pictures) and on the article root
    var other = m.themeClass === 'day-theme' ? 'night-theme' : 'day-theme';
    [document.documentElement, document.querySelector('.hltv-native')].forEach(function (el) {
      if (!el) return;
      el.classList.remove(other);
      el.classList.add(m.themeClass);
    });
  }
  if (m.type === 'refreshFailed') {
    stopRefresh(String(m.message || ''));
  }
});

// ---- links: in-page anchors scroll, the others are routed by the host ----
document.addEventListener('click', function (e) {
  var a = e.target && e.target.closest ? e.target.closest('a.natlink') : null;
  if (!a) return;
  var href = a.getAttribute('href') || '';
  if (!href) return;
  e.preventDefault();
  var target = href.split('#')[1] ? document.getElementById(href.split('#')[1]) : null;
  if (target) {
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  var absolute = href.charAt(0) === '/' ? 'https://www.hltv.org' + href : href;
  var msg = /^https:\\/\\/www\\.hltv\\.org\\/matches\\//.test(absolute) ? { type: 'openMatch', url: href }
    : /^https:\\/\\/www\\.hltv\\.org\\/events\\//.test(absolute) ? { type: 'openEvent', url: href }
    : /^https:\\/\\/www\\.hltv\\.org\\/news\\//.test(absolute) ? { type: 'openNews', url: href }
    : { type: 'inlineLink', url: absolute };
  post(msg);
});

// ---- media slots ----
// wide tables scroll inside the column instead of widening the page
Array.prototype.forEach.call(document.querySelectorAll('.hltv-native table'), function (table) {
  var wrap = document.createElement('div');
  wrap.className = 'table-scroll';
  table.parentNode.insertBefore(wrap, table);
  wrap.appendChild(table);
});

var slots = Array.prototype.slice.call(document.querySelectorAll('.hltv-native .media-slot'));
slots.forEach(function (slot) {
  // article pictures and embeds get a box; flags, logos and crests stay inline
  var box = slot.dataset.kind === 'embed' || !!slot.closest('.image-con');
  if (box) slot.classList.add('is-box');
  slot.dataset.state = 'idle';
  if (slot.dataset.kind !== 'embed' && !box) return; // inline pictures carry no label
  var label = document.createElement('span');
  label.className = 'slot-label';
  slot.dataset.label = slot.dataset.kind === 'embed' ? STR.embed.replace('{p}', slot.dataset.provider || '?') : STR.image;
  label.textContent = slot.dataset.label;
  var note = document.createElement('span');
  note.className = 'slot-note';
  note.appendChild(label);
  slot.appendChild(note);
});

var requested = {}; // every url asked for since the media was turned on
var done = {}; // url → true once every slot showing it is loaded or failed
var failed = {}; // url → the failure the host reported ('unsupported' is never retried)
var awaiting = {}; // urls of the current batch the host has not answered yet
var generation = 0; // bumped by every batch: the outcome of an older one is ignored
var inFlight = false;
function count(o) {
  return Object.keys(o).length;
}
function slotsFor(url) {
  return slots.filter(function (s) { return s.dataset.src === url; });
}
function setState(url, state) {
  slotsFor(url).forEach(function (slot) { slot.dataset.state = state; });
}
function updateLabel() {
  var btn = document.getElementById('mediaToggle');
  if (!btn || btn.dataset.on !== '1') return;
  var text = STR.hideMedia;
  var total = count(requested);
  if (total && count(done) < total) {
    text += ' ' + count(done) + '/' + total;
  }
  if (count(failed)) {
    text += ' · ' + STR.mediaFailedCount.replace('{n}', count(failed));
  }
  btn.textContent = text;
}
function addRetry(url, slot) {
  if (failed[url] === 'unsupported') return; // not an hltv url: asking again cannot help
  var note = slot.querySelector('.slot-note');
  if (!note) {
    note = document.createElement('span');
    note.className = 'slot-note';
    slot.appendChild(note);
  }
  if (note.querySelector('.slot-retry')) return;
  var retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'btn slot-retry';
  retry.textContent = slot.classList.contains('is-box') ? STR.retry : '⟳';
  retry.title = STR.mediaFailed + ' — ' + STR.retry;
  retry.setAttribute('aria-label', retry.title);
  retry.disabled = inFlight;
  note.appendChild(retry);
}
/** Final state of a url: every slot showing it, the progress label, the retry controls. */
function finish(url, state, reason) {
  if (done[url]) return;
  done[url] = true;
  if (state === 'failed') failed[url] = reason || 'invalid';
  setState(url, state);
  if (state === 'failed') {
    slotsFor(url).forEach(function (slot) {
      var label = slot.querySelector('.slot-label');
      if (label) label.textContent = STR.mediaFailed;
      addRetry(url, slot);
    });
  }
  updateLabel();
}
function showImage(url, uri) {
  slotsFor(url).forEach(function (slot) {
    if (slot.querySelector('img')) return;
    var img = document.createElement('img');
    img.alt = slot.dataset.alt || '';
    img.decoding = 'async';
    img.addEventListener('load', function () {
      // the box takes the picture's real ratio: what was reserved is what is shown
      if (slot.classList.contains('is-box')) slot.style.aspectRatio = img.naturalWidth + ' / ' + img.naturalHeight;
      finish(url, 'loaded');
    });
    img.addEventListener('error', function () {
      // the webview refused to render a proxied image — almost always CSP or
      // a localResourceRoots miss; the host logs where the user can find it
      post({ type: 'imgError', url: url, src: String(uri).slice(0, 140) });
      img.remove(); // no broken-image glyph under the retry control
      finish(url, 'failed', 'invalid');
    });
    img.src = uri;
    slot.appendChild(img);
  });
}
window.hltvMedia.onResult = function (r) {
  delete awaiting[r.url];
  if (r.ok) {
    showImage(r.url, r.uri);
  } else {
    finish(r.url, 'failed', r.reason);
  }
};
/** Asks the host for urls; a url the batch never answers (no host, cancelled) ends as failed. */
function request(urls, bypassFailureCache) {
  var mine = ++generation;
  awaiting = {};
  urls.forEach(function (url) {
    requested[url] = true;
    awaiting[url] = true;
    delete done[url];
    delete failed[url];
    slotsFor(url).forEach(function (slot) {
      // a retry starts from scratch: no broken img, no stale control
      Array.prototype.forEach.call(slot.querySelectorAll('img, .slot-retry'), function (el) { el.remove(); });
      var label = slot.querySelector('.slot-label');
      if (label) label.textContent = slot.dataset.label;
      slot.dataset.state = 'loading';
    });
  });
  inFlight = true;
  updateLabel();
  window.hltvMedia.load(urls, { bypassFailureCache: bypassFailureCache }).then(function (res) {
    if (mine !== generation) return; // superseded by a newer batch of this page
    inFlight = false;
    slots.forEach(function (slot) {
      if (slot.dataset.state === 'failed') addRetry(slot.dataset.src, slot);
      var retry = slot.querySelector('.slot-retry');
      if (retry) retry.disabled = false;
    });
    // the batch closed: what it never answered has no answer coming. A url it
    // answered is left alone — its img may still be decoding and settles on
    // its own load / error event.
    if (!res.cancelled) {
      Object.keys(awaiting).forEach(function (url) { finish(url, 'failed', 'invalid'); });
    }
    awaiting = {};
  });
}
function mediaOn() {
  document.body.classList.add('media-on');
  // embeds load in place (CSP lets https frames through); each reports its own load
  slots.forEach(function (slot) {
    if (slot.dataset.kind !== 'embed' || slot.querySelector('iframe')) return;
    slot.dataset.state = 'loading';
    var frame = document.createElement('iframe');
    frame.src = slot.dataset.src;
    frame.allow = 'autoplay; encrypted-media';
    frame.title = slot.dataset.label;
    frame.addEventListener('load', function () { slot.dataset.state = 'loaded'; });
    slot.appendChild(frame);
  });
  var wanted = {};
  slots.forEach(function (slot) {
    if (slot.dataset.kind === 'image' && slot.dataset.state !== 'loaded') wanted[slot.dataset.src] = true;
  });
  request(Object.keys(wanted), false);
}
function mediaOff() {
  generation++;
  window.hltvMedia.cancel();
  inFlight = false;
  requested = {};
  done = {};
  failed = {};
  awaiting = {};
  slots.forEach(function (slot) {
    Array.prototype.forEach.call(slot.querySelectorAll('img, iframe'), function (el) { el.remove(); });
    slot.removeAttribute('style');
    slot.dataset.state = 'idle';
  });
  document.body.classList.remove('media-on');
}
document.getElementById('mediaToggle').addEventListener('click', function (e) {
  var btn = e.currentTarget;
  var turnOn = btn.dataset.on !== '1';
  btn.dataset.on = turnOn ? '1' : '0';
  btn.classList.toggle('active', turnOn);
  if (turnOn) {
    mediaOn();
  } else {
    mediaOff();
    btn.textContent = STR.loadMedia;
  }
});

// ---- refresh: the page stays on screen until the new one is ready ----
var refreshing = false;
var refreshBar = null;
function startRefresh() {
  if (refreshing) return;
  refreshing = true;
  var btn = document.getElementById('btnRefresh');
  if (btn) btn.disabled = true;
  refreshBar = document.createElement('div');
  refreshBar.className = 'refresh-state';
  refreshBar.setAttribute('role', 'status');
  var indicator = document.createElement('span');
  indicator.className = 'status-indicator';
  indicator.textContent = STR.refreshing;
  refreshBar.appendChild(indicator);
  // the status sits right above the content that is being replaced
  var anchor = document.querySelector('.hltv-native, .error-state');
  if (anchor) {
    document.body.insertBefore(refreshBar, anchor);
  } else {
    var toolbar = document.querySelector('.toolbar');
    document.body.insertBefore(refreshBar, toolbar ? toolbar.nextSibling : null);
  }
}
function stopRefresh(message) {
  refreshing = false;
  var btn = document.getElementById('btnRefresh');
  if (btn) btn.disabled = false;
  var bar = refreshBar;
  refreshBar = null;
  if (!bar) return;
  if (!message) {
    bar.remove();
    return;
  }
  // the failure replaces the status above the article that is still shown
  var box = document.createElement('div');
  box.innerHTML = STR.refreshError;
  var detail = box.querySelector('.error-state-body');
  var text = document.createElement('p');
  text.className = 'meta';
  text.textContent = message;
  detail.appendChild(text);
  document.body.replaceChild(box.firstElementChild, bar);
}
document.addEventListener('click', function (e) {
  var el = e.target;
  if (!el || !el.closest) return;
  // the toolbar's refresh and every retry button reload the page
  if (el.closest('#btnRefresh, [data-action="retry"]')) startRefresh();
  var dismiss = el.closest('[data-action="dismiss"]');
  if (dismiss) {
    var notice = dismiss.closest('.site-css-notice');
    if (notice) notice.remove();
  }
  // a failed slot asks for its own url again, past the cache's failure memory
  var retry = el.closest('.slot-retry');
  if (retry && !retry.disabled) request([retry.closest('.media-slot').dataset.src], true);
});
`;
}

function themeClassFor(kind: vscode.ColorThemeKind): 'day-theme' | 'night-theme' {
  return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight ? 'day-theme' : 'night-theme';
}

class NewsDetailPage {
  private readonly media: MediaBatchHost;
  /** A complete page (article, or its plain-layout variant) is on screen: a reload must not clear it. */
  private rendered = false;

  constructor(private panel: vscode.WebviewPanel, private url: string) {
    this.media = createMediaBatchHost(panel.webview);
    // a colour theme change is applied in place by the page script
    const themeSubscription = vscode.window.onDidChangeActiveColorTheme((theme) => {
      this.post({ type: 'themeChanged', themeClass: themeClassFor(theme.kind) });
    });
    panel.onDidDispose(() => {
      themeSubscription.dispose();
      this.media.dispose();
    });
    panel.webview.onDidReceiveMessage((msg: { type: string; url?: string; src?: string }) => {
      if (this.media.handle(msg)) {
        return;
      }
      if (msg.type === 'openLink' && msg.url) {
        void vscode.env.openExternal(vscode.Uri.parse(msg.url.startsWith('http') ? msg.url : 'https://www.hltv.org' + msg.url));
      }
      if (msg.type === 'openMatch' && msg.url) {
        openMatchDetail(msg.url);
      }
      if (msg.type === 'openEvent' && msg.url) {
        openEventDetail(msg.url);
      }
      if (msg.type === 'openNews' && msg.url) {
        openNewsDetail(msg.url);
      }
      if (msg.type === 'refreshPage') {
        api.clearDetailCache(this.url);
        void this.load();
      }
      if (msg.type === 'imgError' && msg.url) {
        // webview refused to render a proxied image — almost always CSP or a
        // localResourceRoots miss; log where the user can find it
        console.log(`[hltv] image failed to render: ${msg.url.slice(0, 80)} → ${msg.src ?? ''}`);
      }
      if (msg.type === 'inlineLink' && msg.url) {
        if (/^\/matches\//.test(msg.url)) {
          openMatchDetail(msg.url);
        } else if (/^\/events\//.test(msg.url)) {
          openEventDetail(msg.url);
        } else if (/^\/news\//.test(msg.url)) {
          openNewsDetail(msg.url);
        } else {
          void vscode.env.openExternal(vscode.Uri.parse(msg.url.startsWith('http') ? msg.url : 'https://www.hltv.org' + msg.url));
        }
      }
    });
  }

  /** Posts to the webview; a panel that closed meanwhile rejects — nothing is left to tell. */
  private post(msg: unknown): void {
    void Promise.resolve(this.panel.webview.postMessage(msg)).catch(() => undefined);
  }

  public async load(): Promise<void> {
    // first load: skeleton. A refresh keeps the page on screen (showing its
    // own "refreshing" status) until the new one is ready.
    if (!this.rendered) {
      this.panel.webview.html = shellHtml(t('web.loading'), loadingHtml(t('news.loadingPage')), this.panel.webview.cspSource, this.url);
    }
    try {
      const d = await api.getNewsDetail(this.url);
      if (!d.bodyHtml) {
        // the page did not deliver the article markup (challenged, or the
        // layout changed): say so instead of degrading into an empty column
        throw new Error(t('news.nativeUnavailable'));
      }
      this.panel.title = d.title.slice(0, 40);
      // without the stylesheet the article is still readable (plain layout
      // plus a notice), so a failed download is no page failure
      const css = await api.getSiteCss(d.cssUrls).catch(() => '');
      const themeClass = themeClassFor(vscode.window.activeColorTheme.kind);
      const metaLine = [d.author, d.date ? formatDateTime(d.date) : ''].filter(Boolean).map(escapeHtml).join(' · ');
      this.panel.webview.html = shellHtml(
        `${d.title} | HLTV`,
        buildNativeNewsHtml(d.title, metaLine, d, css, themeClass),
        this.panel.webview.cspSource,
        this.url,
        themeClass, // HLTV theme vars live on :root.<theme> — must be on <html>
      );
      this.rendered = true;
    } catch (e) {
      const message = String(e).split('\n')[0];
      if (this.rendered) {
        // a failed refresh: what is on screen stays, the page drops its status
        this.post({ type: 'refreshFailed', message });
        return;
      }
      this.panel.webview.html = shellHtml(
        t('page.loadFailed'),
        errorHtml(t('page.loadFailed'), message, { retry: true }),
        this.panel.webview.cspSource,
        this.url,
      );
    }
  }
}
