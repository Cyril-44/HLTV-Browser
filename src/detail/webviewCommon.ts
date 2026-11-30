import * as vscode from 'vscode';
import { htmlLang, t } from '../i18n';

/**
 * Shared webview shell for the detail pages: design tokens, the page toolbar
 * and the component classes every page is built from. Everything is derived
 * from VS Code theme variables; no rule below hard-codes a colour (the literal
 * values inside the token block are last-resort fallbacks so the shell stays
 * usable when a variable is missing, e.g. in previews and tests).
 *
 * TOKENS — custom properties, use them instead of literals:
 *   --hltv-space-1 … -5     4 / 8 / 12 / 16 / 20px
 *   --hltv-gap              20px between two modules
 *   --hltv-card-pad         14px        --hltv-radius  6px
 *   --hltv-row-h            30px table row
 *   --hltv-font-size-title  24px  (page title)      -section 17px
 *                         -body 13.5px   -aux 12px (smallest)   -score 34px
 *   --hltv-font / --hltv-mono   UI font / editor (monospace) font
 *   --hltv-bg  --hltv-fg  --hltv-fg-muted  --hltv-fg-disabled  --hltv-border
 *   --hltv-hover            row / hover fill        --hltv-card-bg  --hltv-input-bg
 *   --hltv-link  --hltv-accent (focus ring, selected)  --hltv-btn-bg  --hltv-btn-fg
 *   --hltv-live  --hltv-win  --hltv-lost  --hltv-stale  --hltv-info
 *                          marks, borders and tints
 *   --hltv-live-text  --hltv-win-text  --hltv-lost-text  --hltv-fg-muted-strong
 *                          the same hues as TEXT, all >= 4.5:1 on page and
 *                          card backgrounds in light, dark and high contrast
 *
 * COMPONENT CONTRACT — pages are styled against this list:
 *
 *   .toolbar                shell-owned, never written by a page: one in-flow
 *                           flex row "[title] [media] [refresh] [open on HLTV]"
 *                           at the top of <body>. A page keeps emitting its
 *                           <button class="media-toggle" id="mediaToggle"> (or
 *                           logoToggle) and its first <h1> anywhere in the
 *                           body; on load the shell MOVES both into the
 *                           toolbar (id, data-on, classes, text and listeners
 *                           survive, the toggle stays the first action).
 *                           Without an <h1> the document title handed to
 *                           shellHtml() is shown as a one-line label.
 *                           Parts: .toolbar-title (-text), .toolbar-actions.
 *   .section                every titled module, with
 *     .section-title        an <h2> (17px) and
 *     .section-sub          its muted inline qualifier
 *                           <h2 class="section-title">Maps
 *                             <span class="section-sub">best of 3</span></h2>
 *   .card                   a block that needs its own surface (scoreboard
 *                           header, stat group, a table). A table placed
 *                           DIRECTLY inside goes flat and the card scrolls it.
 *   .badge                  short state label, foreground text on a tint
 *     .badge-live / -tbd / -finished / -next
 *                           variant tint plus a shaped mark (dot / dashed
 *                           ring / ring / square): never colour alone.
 *   .status-indicator       connection or data freshness — ALWAYS with a text
 *     .is-live / .is-stale / .is-offline   label:
 *                           <span class="status-indicator is-live">LIVE</span>
 *                           filled dot = live, ring = stale, cross = offline.
 *   .btn                    any button (a plain <button> looks the same);
 *     .btn-icon             the leading glyph span;
 *     .btn-primary          the single call to action (Retry);
 *     .active / aria-pressed="true"   toggled-on toggle / selected segment.
 *   .table-scroll           <div class="table-scroll"><table>…</table></div>
 *                           gives a wide table its OWN horizontal scrollbar.
 *   .map-cards > .map-card  one card per map of the series
 *     .is-live / .is-finished / .is-pending    with .map-card-name,
 *                           .map-card-score and a .badge for the state.
 *   .num                    numeric cell or value: right-aligned tabular
 *                           digits, never wrapped. Put it on the <th> of a
 *                           numeric column too, or header and value drift apart.
 *   .is-dead                subdued but >= 4.5:1 text (dead players); on a
 *                           cell or on the <tr>.
 *   .team-head              team group header of a scoreboard (a <tr> or a
 *                           block), stronger than the rows below it.
 *   .skeleton               one loading shimmer line (pulse off under
 *     .skeleton-title       prefers-reduced-motion); loadingHtml() assembles
 *     .is-short             the page inside a .loading-state (role=status).
 *   .empty-state            "nothing to show": <div class="empty-state">
 *                           <svg …/><div>text</div></div>.
 *   .error-state            a failure block, built by errorHtml(): .state-icon,
 *                           .error-state-title, .error-state-body and an
 *                           optional .error-state-actions retry button.
 *   .meta .muted .live .won .lost     inline text helpers: meta line,
 *                           de-emphasised text, live marker, won / lost score.
 *
 * Headings keep their meaning: the first <h1> is the page title (toolbar),
 * <h2> a section title, <h3> a sub-section. A bare <table> already reads as a
 * data surface (card fill, hairline rows).
 *
 * Page-specific classes kept from the first-generation pages (matchPage /
 * eventPage / newsPage): logbox, ptable, ptable-fixed (540px floor, its
 * container scrolls), p-row, p-alive, p-dead, rhist + rh-num / rh-team /
 * rh-w / rh-x (natural width, its container scrolls), media-slot, placeholder,
 * matchline, matchcard, btnrow, teamgrid, teamcell, hltv-native, score-big,
 * matchlink, comment, eco / trad (switched by body.eco), ratingPositive /
 * ratingNegative / ratingNeutral, and #roundClock / #roundHistory.
 */

const SHELL_CSS = `
/* ---- design tokens ---- */
:root {
  --hltv-font: var(--vscode-font-family, system-ui, sans-serif);
  --hltv-mono: var(--vscode-editor-font-family, monospace);
  /* type scale */
  --hltv-font-size-title: 24px;
  --hltv-font-size-section: 17px;
  --hltv-font-size-body: 13.5px;
  --hltv-font-size-aux: 12px;
  --hltv-font-size-score: 34px;
  /* spacing scale, shape and rhythm */
  --hltv-space-1: 4px;
  --hltv-space-2: 8px;
  --hltv-space-3: 12px;
  --hltv-space-4: 16px;
  --hltv-space-5: 20px;
  --hltv-radius: 6px;
  --hltv-card-pad: 14px;
  --hltv-gap: var(--hltv-space-5);
  --hltv-row-h: 30px;
  /* colours: one theme variable each */
  --hltv-bg: var(--vscode-editor-background, #1e1e1e);
  --hltv-fg: var(--vscode-foreground, #cccccc);
  --hltv-fg-muted: var(--vscode-descriptionForeground, var(--hltv-fg));
  --hltv-fg-disabled: var(--vscode-disabledForeground, var(--hltv-fg-muted));
  --hltv-border: var(--vscode-panel-border, #3c3c3c);
  --hltv-hover: var(--vscode-list-hoverBackground, rgba(128, 128, 128, 0.15));
  --hltv-card-bg: var(--vscode-editorWidget-background, var(--hltv-bg));
  --hltv-input-bg: var(--vscode-input-background, var(--hltv-bg));
  --hltv-link: var(--vscode-textLink-foreground, #3794ff);
  --hltv-accent: var(--vscode-focusBorder, var(--hltv-link));
  --hltv-btn-bg: var(--vscode-button-background, var(--hltv-link));
  --hltv-btn-fg: var(--vscode-button-foreground, var(--hltv-bg));
  --hltv-live: var(--vscode-errorForeground, #f48771);
  --hltv-win: var(--vscode-charts-green, #89d185);
  --hltv-lost: var(--vscode-charts-red, #f14c4c);
  --hltv-stale: var(--vscode-charts-yellow, #cca700);
  --hltv-info: var(--vscode-charts-blue, #3794ff);
  /* The chart colours are tuned for fills, not text (Light Modern's
     errorForeground is 3.3:1 on white), so coloured TEXT is mixed 30% toward
     the foreground: the hue stays, the contrast clears 4.5:1. Yellow never
     gets there on a light background, so "stale" keeps foreground text and
     shows the yellow in its ring only. */
  --hltv-live-text: color-mix(in srgb, var(--hltv-live) 70%, var(--hltv-fg));
  --hltv-win-text: color-mix(in srgb, var(--hltv-win) 70%, var(--hltv-fg));
  --hltv-lost-text: color-mix(in srgb, var(--hltv-lost) 70%, var(--hltv-fg));
  /* de-emphasised text that must remain readable (dead players, TBD, empty
     states): descriptionForeground pulled 15% toward the foreground */
  --hltv-fg-muted-strong: color-mix(in srgb, var(--hltv-fg-muted) 85%, var(--hltv-fg));
}
*, *::before, *::after { box-sizing: border-box; }
body {
  font-family: var(--hltv-font);
  font-size: var(--hltv-font-size-body);
  line-height: 1.5;
  color: var(--hltv-fg);
  background: var(--hltv-bg);
  padding: 0 16px 48px;
  max-width: 1012px; /* the 980px text column plus the 16px side padding */
  margin: 0 auto;
  overflow-wrap: break-word;
}
/* Vertical rhythm: blocks carry a TOP margin only, so the gap between two
   blocks is never the sum of a bottom and a top margin. */
h1 { margin: 0 0 var(--hltv-space-2); font-size: var(--hltv-font-size-title); font-weight: 600; line-height: 1.25; }
h2 { margin: var(--hltv-gap) 0 var(--hltv-space-2); font-size: var(--hltv-font-size-section); font-weight: 600; line-height: 1.3; color: var(--hltv-fg); }
h2 .sub, h3 .sub { font-weight: 400; color: var(--hltv-fg-muted); font-size: var(--hltv-font-size-aux); }
h3 { margin: var(--hltv-space-4) 0 var(--hltv-space-1); font-size: var(--hltv-font-size-body); font-weight: 600; }
p { margin: var(--hltv-space-2) 0 0; }
a { color: var(--hltv-link); }
hr { border: 0; border-top: 1px solid var(--hltv-border); margin: var(--hltv-gap) 0 0; }
/* height: auto keeps the aspect ratio of attribute-sized images once the
   width is clamped (a bare max-width leaves a 328x900 box for a 1600x900 one) */
img, video { max-width: 100%; height: auto; }
iframe, svg { max-width: 100%; }
:focus-visible, .toolbar :focus-visible { outline: 1px solid var(--hltv-accent); outline-offset: 2px; }

/* ---- toolbar: title + page actions, one in-flow flex row ---- */
.toolbar {
  display: flex; flex-wrap: wrap; align-items: center; gap: var(--hltv-space-2);
  margin: var(--hltv-space-3) 0 var(--hltv-space-3);
  padding-bottom: var(--hltv-space-2);
  border-bottom: 1px solid var(--hltv-border);
  background: transparent;
}
/* grows to fill the row, but gives up its place to the action group on a
   narrow panel (the group then wraps onto its own right-aligned line) */
.toolbar-title { flex: 1 1 240px; min-width: 0; overflow-wrap: anywhere; }
/* fallback label (document title, when the page has no <h1>): one line */
.toolbar-title-text {
  display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: var(--hltv-font-size-title); font-weight: 600; line-height: 1.25;
}
/* the page's adopted <h1>: real content (headline, series score, live
   marker), so it wraps rather than being cut */
.toolbar-title h1 { margin: 0; font-size: var(--hltv-font-size-title); font-weight: 600; line-height: 1.25; color: var(--hltv-fg); }
.toolbar-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--hltv-space-2); margin-left: auto; max-width: 100%; }
.toolbar-actions:empty { display: none; }
.toolbar + h2, .toolbar + .section { margin-top: var(--hltv-space-2); }

/* ---- buttons ---- */
/* The ".toolbar button" selector only lifts specificity for the shell's own
   chrome: the site stylesheet inlined by the native pages must not restyle
   it through a bare "button {}" rule. */
.btn, button, .toolbar button {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  min-height: 26px; padding: 3px 10px;
  font-family: inherit; font-size: var(--hltv-font-size-aux); font-weight: inherit; line-height: 1.4;
  color: var(--hltv-fg); background: transparent;
  border: 1px solid var(--hltv-border); border-radius: var(--hltv-radius);
  cursor: pointer; user-select: none;
}
.btn:hover:not(:disabled), button:hover:not(:disabled) { background: var(--hltv-hover); }
.btn:active:not(:disabled), button:active:not(:disabled) { background: var(--hltv-hover); border-color: var(--hltv-accent); }
.btn:disabled, button:disabled { color: var(--hltv-fg-disabled); cursor: default; }
.btn.active, .btn[aria-pressed='true'], button.active, button[aria-pressed='true'] {
  background: color-mix(in srgb, var(--hltv-accent) 16%, transparent);
  border-color: var(--hltv-accent);
  color: var(--hltv-fg);
}
.btn-icon { font-size: var(--hltv-font-size-body); line-height: 1; }
.btn-primary { background: var(--hltv-btn-bg); border-color: transparent; color: var(--hltv-btn-fg); }
.btn-primary:hover:not(:disabled) { background: color-mix(in srgb, var(--hltv-btn-bg) 86%, var(--hltv-btn-fg)); }
.btn-primary:active:not(:disabled) { background: var(--hltv-btn-bg); border-color: var(--hltv-accent); }
/* high-contrast themes paint buttons in the page background and want full-
   strength outlines: the border is what shows a button or an alert (VS Code
   marks those themes on <body>) */
body.vscode-high-contrast .btn-primary, body.vscode-high-contrast-light .btn-primary { border-color: var(--hltv-border); }
body.vscode-high-contrast .error-state, body.vscode-high-contrast-light .error-state { border-color: var(--hltv-live); }

/* ---- sections and cards ---- */
.section { margin: var(--hltv-gap) 0 0; min-width: 0; }
.section > * { min-width: 0; }
.section-title { margin: 0 0 var(--hltv-space-2); font-size: var(--hltv-font-size-section); font-weight: 600; line-height: 1.3; }
.section-sub { margin-left: var(--hltv-space-2); font-size: var(--hltv-font-size-aux); font-weight: 400; color: var(--hltv-fg-muted); }
.card {
  margin: var(--hltv-space-2) 0 0; padding: var(--hltv-card-pad); min-width: 0;
  border: 1px solid var(--hltv-border); border-radius: var(--hltv-radius);
  background: var(--hltv-card-bg);
}
.card > :first-child { margin-top: 0; }
.card > :last-child { margin-bottom: 0; }
.card:has(> table) { overflow-x: auto; }
.card > table { border: 0; background: transparent; }

/* ---- badges and status ---- */
.badge {
  display: inline-flex; align-items: center; gap: 6px;
  height: 20px; padding: 0 8px; vertical-align: middle;
  font-size: var(--hltv-font-size-aux); font-weight: 600; line-height: 1; white-space: nowrap;
  color: var(--hltv-fg); background: var(--hltv-hover);
  border: 1px solid transparent; border-radius: 10px;
}
.badge::before { content: ''; flex: none; width: 8px; height: 8px; background: currentColor; }
.badge-live { background: color-mix(in srgb, var(--hltv-live) 16%, transparent); border-color: color-mix(in srgb, var(--hltv-live) 45%, transparent); }
.badge-live::before { border-radius: 50%; background: var(--hltv-live); }
.badge-next { background: color-mix(in srgb, var(--hltv-info) 16%, transparent); border-color: color-mix(in srgb, var(--hltv-info) 45%, transparent); }
.badge-next::before { background: var(--hltv-info); }
.badge-finished { background: var(--hltv-input-bg); border-color: var(--hltv-border); }
.badge-finished::before { border-radius: 50%; border: 1.5px solid currentColor; background: transparent; }
.badge-tbd { background: transparent; border: 1px dashed var(--hltv-border); color: var(--hltv-fg-muted-strong); }
.badge-tbd::before { border-radius: 50%; border: 1px dashed currentColor; background: transparent; }
.status-indicator {
  display: inline-flex; align-items: center; gap: 6px;
  font-size: var(--hltv-font-size-aux); font-weight: 600; white-space: nowrap;
  color: var(--hltv-fg);
}
.status-indicator::before { content: ''; flex: none; width: 8px; height: 8px; background: currentColor; }
.status-indicator.is-live { color: var(--hltv-live-text); }
.status-indicator.is-live::before { border-radius: 50%; background: var(--hltv-live); }
.status-indicator.is-stale::before { border-radius: 50%; border: 2px solid var(--hltv-stale); background: transparent; }
.status-indicator.is-offline { color: var(--hltv-fg-muted-strong); }
.status-indicator.is-offline::before { width: 10px; height: 10px; clip-path: polygon(0 0, 20% 0, 50% 30%, 80% 0, 100% 0, 100% 20%, 70% 50%, 100% 80%, 100% 100%, 80% 100%, 50% 70%, 20% 100%, 0 100%, 0 80%, 30% 50%, 0 20%); }

/* ---- map cards ---- */
/* auto-fit (not auto-fill): a series has 1-5 maps, the cards share the row
   instead of leaving empty tracks on the right */
.map-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: var(--hltv-space-2); margin: var(--hltv-space-2) 0 0; }
.map-card {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--hltv-space-1) var(--hltv-space-2);
  min-width: 0; padding: var(--hltv-space-2) var(--hltv-space-3);
  border: 1px solid var(--hltv-border); border-radius: var(--hltv-radius);
  background: var(--hltv-card-bg);
}
.map-card-name { font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
.map-card-score { font-family: var(--hltv-mono); font-size: var(--hltv-font-size-section); font-weight: 600; }
.map-card.is-live { border-color: var(--hltv-live); background: color-mix(in srgb, var(--hltv-live) 10%, var(--hltv-card-bg)); }
.map-card.is-pending { background: transparent; border-style: dashed; color: var(--hltv-fg-muted-strong); }

/* ---- tables ---- */
/* bare tables read as data surfaces: card fill, hairline rows, no cell grid */
table {
  width: 100%; margin: var(--hltv-space-2) 0 0;
  border-collapse: separate; border-spacing: 0;
  border: 1px solid var(--hltv-border); border-radius: var(--hltv-radius);
  background: var(--hltv-card-bg);
}
th, td {
  height: var(--hltv-row-h); padding: 0 var(--hltv-space-2);
  border-bottom: 1px solid var(--hltv-border);
  text-align: left; font-weight: 400; vertical-align: middle;
}
th { color: var(--hltv-fg-muted-strong); font-size: var(--hltv-font-size-aux); font-weight: 600; }
tbody > tr:last-child > td, tbody > tr:last-child > th { border-bottom: 0; }
tr:first-child > :first-child { border-top-left-radius: var(--hltv-radius); }
tr:first-child > :last-child { border-top-right-radius: var(--hltv-radius); }
tbody > tr:last-child > :first-child { border-bottom-left-radius: var(--hltv-radius); }
tbody > tr:last-child > :last-child { border-bottom-right-radius: var(--hltv-radius); }
tr.total td { font-weight: 600; }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.table-scroll {
  max-width: 100%; margin: var(--hltv-space-2) 0 0; overflow-x: auto;
  border: 1px solid var(--hltv-border); border-radius: var(--hltv-radius);
  background: var(--hltv-card-bg);
}
.table-scroll > table { margin: 0; border: 0; background: transparent; }
/* inside a scroll wrapper columns keep their natural width instead of being
   squeezed into the visible part */
.table-scroll th, .table-scroll td { white-space: nowrap; }
.team-head { font-weight: 600; color: var(--hltv-fg); }
.is-dead, tr.is-dead > td { color: var(--hltv-fg-muted-strong); }

/* ---- loading / empty / error ---- */
.skeleton {
  display: block; height: var(--hltv-space-3); margin: var(--hltv-space-2) 0 0;
  border-radius: var(--hltv-radius);
  background: color-mix(in srgb, var(--hltv-fg) 10%, transparent);
  animation: hltv-skeleton 1.4s ease-in-out infinite;
}
.skeleton-title { height: 22px; width: 55%; margin-top: var(--hltv-space-1); }
.skeleton.is-short { width: 72%; }
@keyframes hltv-skeleton { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }
@media (prefers-reduced-motion: reduce) { .skeleton { animation: none; } }
.loading-state { max-width: 560px; }
.empty-state {
  display: flex; flex-direction: column; align-items: center; gap: var(--hltv-space-2);
  margin: var(--hltv-space-2) 0 0; padding: 28px var(--hltv-space-4);
  border: 1px dashed var(--hltv-border); border-radius: var(--hltv-radius);
  color: var(--hltv-fg-muted-strong); text-align: center;
}
.empty-state svg, .state-icon { flex: none; }
.empty-state-title { font-weight: 600; }
.empty-state .meta { white-space: pre-wrap; }
.error-state {
  display: flex; flex-wrap: wrap; align-items: flex-start; gap: var(--hltv-space-2) var(--hltv-space-3);
  margin: var(--hltv-space-2) 0 0; padding: var(--hltv-card-pad); min-width: 0;
  border: 1px solid color-mix(in srgb, var(--hltv-live) 50%, transparent); border-radius: var(--hltv-radius);
  background: color-mix(in srgb, var(--hltv-live) 7%, var(--hltv-card-bg));
  color: var(--hltv-fg);
}
.error-state > .state-icon { color: var(--hltv-live-text); margin-top: 2px; }
.error-state-body { flex: 1 1 200px; min-width: 0; overflow-wrap: anywhere; }
.error-state-title { font-weight: 600; }
.error-state-body .meta { white-space: pre-wrap; }
.error-state-actions { flex: none; }

/* ---- text helpers ---- */
.meta { color: var(--hltv-fg-muted); font-size: var(--hltv-font-size-aux); }
.muted { color: var(--hltv-fg-muted); }
.live { color: var(--hltv-live-text); font-weight: 600; white-space: nowrap; }
.won { color: var(--hltv-win-text); }
.lost { color: var(--hltv-lost-text); }
.ratingPositive { color: var(--hltv-win-text); }
.ratingNegative { color: var(--hltv-lost-text); }
.ratingNeutral { color: var(--hltv-fg-muted-strong); }
.score-big { font-family: var(--hltv-mono); font-size: var(--hltv-font-size-score); font-weight: 600; line-height: 1; }

/* ---- page-specific building blocks (first-generation pages) ---- */
.btnrow { display: flex; flex-wrap: wrap; gap: var(--hltv-space-2); margin: var(--hltv-space-2) 0 0; align-items: center; }
.btnrow > * { min-width: 0; }
details { margin: var(--hltv-space-2) 0 0; padding: 6px 10px; border: 1px solid var(--hltv-border); border-radius: var(--hltv-radius); background: var(--hltv-card-bg); }
details > summary { cursor: pointer; user-select: none; }
details[open] > summary { margin-bottom: 6px; }
.placeholder {
  display: inline-flex; align-items: center; padding: 2px 8px; border-radius: var(--hltv-radius);
  border: 1px dashed var(--hltv-border); color: var(--hltv-fg-muted-strong); font-size: var(--hltv-font-size-aux);
}
.media-slot.filled .placeholder { display: none; }
/* Eco-adjusted toggle: body.eco swaps traditional <-> eco-adjusted columns */
body:not(.eco) .eco { display: none; }
body.eco .trad { display: none; }
blockquote { margin: var(--hltv-space-2) 0 0; padding: 2px 14px; border-left: 3px solid var(--hltv-border); color: var(--hltv-fg-muted-strong); }
.comment { padding: var(--hltv-space-2) 0; overflow-wrap: anywhere; }
.comment + .comment { border-top: 1px solid var(--hltv-border); }
.comment .head { color: var(--hltv-fg-muted); font-size: var(--hltv-font-size-aux); }
.comment .author { color: var(--hltv-fg); font-weight: 600; }
.teamgrid { display: flex; flex-wrap: wrap; gap: 6px 18px; margin: var(--hltv-space-2) 0 0; }
.teamgrid > * { min-width: 0; overflow-wrap: anywhere; }
.matchline { margin: var(--hltv-space-1) 0 0; }
.matchcard {
  margin: var(--hltv-space-2) 0 0; padding: var(--hltv-space-2) var(--hltv-space-4);
  border: 1px solid var(--hltv-border); border-radius: var(--hltv-radius);
  background: var(--hltv-card-bg);
}
/* Native HLTV rendering: content widgets keep the site's own card styles;
   only page-level chrome (html/body background) is forced to ours. */
.hltv-native { background: transparent; }
/* live game log */
.logbox {
  margin: var(--hltv-space-2) 0 0; padding: var(--hltv-space-2) 10px;
  font-family: var(--hltv-mono); font-size: var(--hltv-font-size-aux);
  white-space: pre-wrap; overflow: auto; max-height: 260px;
  border: 1px solid var(--hltv-border); border-radius: var(--hltv-radius);
  background: var(--hltv-card-bg);
}
/* zebra by ROUND block, not by line: same round = same background */
.logbox div.r1 { background: var(--hltv-hover); }
/* live scoreboard rows: zebra striping; alive players keep the foreground on
   their name, dead ones are subdued */
.ptable tbody tr:nth-child(even) td { background: var(--hltv-hover); }
.p-dead td { color: var(--hltv-fg-muted-strong); }
.p-alive td:first-child { color: var(--hltv-win-text); }
/* live scoreboard: a single table for both teams, fixed percentage columns
   keep the two blocks aligned. Eight columns need about 540px — below that
   the digits collide, so the table keeps that width and whatever direct
   container it was rendered in (matchPage: #playerTable) scrolls it */
.ptable-fixed { table-layout: fixed; min-width: 540px; }
div:has(> .ptable-fixed) { max-width: 100%; overflow-x: auto; }
.ptable-fixed td.nw { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ptable-fixed tr.team-head > td { height: auto; padding-top: var(--hltv-space-2); padding-bottom: 0; border-top: 1px solid var(--hltv-border); border-bottom: 0; color: var(--hltv-fg); }
.ptable-fixed tr.team-head:first-child > td { border-top: 0; }
/* round history: three-row table (round numbers / team / team), fixed col
   widths so every round lines up regardless of team-name lengths. Dense by
   design: natural width (the 100% table rule would stretch the round columns,
   a shrink would squeeze the letter boxes together — 30 rounds are wider than
   a narrow panel), no table surface; its container scrolls instead. */
.rhist { width: max-content; border-collapse: collapse; border: 0; background: transparent; margin: var(--hltv-space-1) 0 0; }
:has(> .rhist) { max-width: 100%; overflow-x: auto; }
.rhist th, .rhist td { height: auto; padding: 1px 2px; border: 0; font-weight: 400; text-align: center; color: inherit; }
.rhist .rh-num th, .rhist .rh-num td { font-size: var(--hltv-font-size-aux); color: var(--hltv-fg-muted); }
.rhist .rh-team { text-align: left; font-size: var(--hltv-font-size-aux); color: var(--hltv-fg-muted-strong); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 104px; }
.rhist td.rh-w { width: 18px; height: 17px; line-height: 17px; font-size: var(--hltv-font-size-aux); font-weight: 600; color: var(--hltv-fg); border: 1px solid var(--hltv-border); border-radius: 2px; }
.rhist td.rh-x { width: 18px; height: 17px; }
#roundClock { font-family: var(--hltv-mono); }
`;

/**
 * Runs right after the <header>. The toolbar owns two pieces of page chrome
 * that the page bodies emit themselves: the media toggle (class media-toggle,
 * ids mediaToggle / logoToggle) and the page's first <h1>. Both are MOVED
 * into it — never copied, so id, data-on, classes, text and every listener a
 * page script attached survive. Adopting through a MutationObserver means the
 * move happens in a microtask right after the parser inserts the node, i.e.
 * before the next paint: nothing flashes at its old in-body position first.
 * The script at the end of <body> (in shellHtml) runs the final sweep over
 * everything parsed and then stops the observer: content a page renders later
 * is left alone.
 */
const TOOLBAR_SCRIPT = `(function () {
  var toolbar = document.body.firstElementChild;
  var title = toolbar.querySelector('.toolbar-title');
  var actions = toolbar.querySelector('.toolbar-actions');
  function isToggle(el) {
    return el.id === 'mediaToggle' || el.id === 'logoToggle' || el.classList.contains('media-toggle');
  }
  function syncPressed(el) {
    el.setAttribute('aria-pressed', el.dataset.on === '1' ? 'true' : 'false');
  }
  function adopt(el) {
    if (!el || el.nodeType !== 1) return;
    if (isToggle(el)) {
      if (el.parentElement !== actions) actions.insertBefore(el, actions.querySelector(':scope > :not(.media-toggle)'));
      syncPressed(el);
    } else if (el.tagName === 'H1' && !title.querySelector('h1')) {
      title.textContent = '';
      title.appendChild(el);
    }
  }
  var observer = new MutationObserver(function (records) {
    for (var i = 0; i < records.length; i++) {
      var nodes = records[i].addedNodes;
      for (var j = 0; j < nodes.length; j++) adopt(nodes[j]);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  // a page flips data-on in its own click handler (target phase); this
  // bubble-phase listener runs after it and mirrors the state for assistive
  // technology
  toolbar.addEventListener('click', function (e) {
    var el = e.target;
    while (el && el !== toolbar && !isToggle(el)) el = el.parentElement;
    if (el && el !== toolbar) syncPressed(el);
  });
  // role="toolbar": left / right arrows move between its buttons
  toolbar.addEventListener('keydown', function (e) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    var buttons = toolbar.querySelectorAll('button:not(:disabled)');
    var i = Array.prototype.indexOf.call(buttons, document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    buttons[(i + (e.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length].focus();
  });
  window.__hltvShell = {
    finish: function () {
      observer.disconnect();
      var nodes = document.querySelectorAll('.media-toggle, #mediaToggle, #logoToggle, h1');
      for (var i = 0; i < nodes.length; i++) adopt(nodes[i]);
    }
  };
})();`;

function toolbarButtons(pageUrl: string): string {
  const refresh = escapeHtml(t('page.refresh'));
  const open = escapeHtml(t('page.openHLTV'));
  return `<button id="btnRefresh" class="btn" type="button" title="${refresh}" aria-label="${refresh}"><span class="btn-icon" aria-hidden="true">⟳</span><span>${refresh}</span></button>
  <button id="btnOpenHLTV" class="btn" type="button" title="${open}" aria-label="${open}"><span class="btn-icon" aria-hidden="true">↗</span><span>${open}</span></button>`;
}

export function shellHtml(title: string, body: string, cspSource: string, pageUrl?: string, htmlClass?: string): string {
  // shown in the toolbar while the page has no <h1> of its own; the callers
  // all pass "<page> | HLTV" as the document title
  const heading = title.replace(/\s*\|\s*HLTV\s*$/i, '');
  return `<!DOCTYPE html>
<html lang="${htmlLang()}"${htmlClass ? ` class="${htmlClass}"` : ''}>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} https: data: vscode-webview-resource: vscode-file:; font-src https: data:; style-src ${cspSource} 'unsafe-inline'; script-src ${cspSource} 'unsafe-inline'; frame-src https:;">
<title>${escapeHtml(title)}</title>
<style>
${SHELL_CSS}
</style>
</head>
<body>
<header class="toolbar" role="toolbar" aria-label="${escapeHtml(t('page.actions'))}">
  <div class="toolbar-title">${heading ? `<span class="toolbar-title-text" title="${escapeHtml(title)}">${escapeHtml(heading)}</span>` : ''}</div>
  <div class="toolbar-actions">${pageUrl ? toolbarButtons(pageUrl) : ''}</div>
</header>
<script>
${TOOLBAR_SCRIPT}
</script>
${body}
<script>
// acquireVsCodeApi may only be called once per page; every consumer (this
// shell and the page scripts above) goes through the same memoized helper.
function vsApi() {
  if (!window.__vscodeApi) {
    try { window.__vscodeApi = acquireVsCodeApi(); } catch (e) {}
  }
  return window.__vscodeApi;
}
(function () {
  // final synchronous adoption sweep for everything parsed so far
  if (window.__hltvShell) window.__hltvShell.finish();
  var open = document.getElementById('btnOpenHLTV');
  var refresh = document.getElementById('btnRefresh');
  if (open) open.addEventListener('click', function () {
    var api = vsApi();
    if (api) api.postMessage({ type: 'openLink', url: 'https://www.hltv.org${pageUrl ?? ''}' });
  });
  if (refresh) refresh.addEventListener('click', function () {
    var api = vsApi();
    if (api) api.postMessage({ type: 'refreshPage' });
  });
  // retry buttons rendered by errorHtml(), now or injected later by a page:
  // delegated on the document, and disabled on first use (the refresh they
  // trigger replaces the page, a second click could only double the request)
  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('[data-action="retry"]') : null;
    if (!btn || btn.disabled) return;
    var api = vsApi();
    if (!api) return;
    btn.disabled = true;
    api.postMessage({ type: 'refreshPage' });
  });
  // ---- layout report, answered only to the extension host ----
  // Read-only measurements of the page as the real webview renders it: what
  // the acceptance run (scripts/acceptance) checks a development host with.
  function slotStates() {
    var out = {};
    var slots = document.querySelectorAll('.hltv-native .media-slot');
    for (var i = 0; i < slots.length; i++) {
      var s = slots[i].dataset.state || 'none';
      out[s] = (out[s] || 0) + 1;
    }
    return out;
  }
  function textOf(sel) {
    var el = document.querySelector(sel);
    return el ? (el.textContent || '').replace(/\\s+/g, ' ').trim() : '';
  }
  function layoutReport() {
    var doc = document.documentElement;
    var limit = window.innerWidth + 1;
    var offenders = [];
    var els = doc.querySelectorAll('body *');
    for (var i = 0; i < els.length && offenders.length < 8; i++) {
      var el = els[i];
      var r = el.getBoundingClientRect();
      // a wide table scrolls inside its own box, so do the kill log and the round strip
      if (r.width > 0 && r.right > limit && !el.closest('.table-scroll') && !el.closest('.logbox') && !el.closest('#roundHistory')) {
        offenders.push(el.tagName.toLowerCase() + '.' + String(el.className).split(' ')[0] + ' right=' + Math.round(r.right));
      }
    }
    var style = getComputedStyle(document.body);
    var imgs = document.images;
    var remote = 0;
    var proxied = 0;
    var broken = 0;
    for (var j = 0; j < imgs.length; j++) {
      if (/^https?:/i.test(imgs[j].src)) {
        // VS Code serves a proxied file from the webview's own origin; anything else is a direct remote load
        // (inside this template literal a backslash has to be written twice)
        if (/\\.vscode-(webview|cdn)\\.net\\//i.test(imgs[j].src)) proxied++;
        else remote++;
      }
      if (imgs[j].complete && imgs[j].naturalWidth === 0) broken++;
    }
    var buttons = document.querySelectorAll('.toolbar button');
    var toolbar = [];
    for (var k = 0; k < buttons.length; k++) toolbar.push(buttons[k].id || buttons[k].textContent.trim());
    return {
      title: document.title,
      heading: textOf('.toolbar-title h1'),
      loading: !!document.querySelector('.loading-state'),
      error: textOf('.error-state').slice(0, 240),
      empty: textOf('.empty-state').slice(0, 240),
      notice: textOf('.stylesheet-notice, #connNotice').slice(0, 240),
      width: window.innerWidth,
      height: window.innerHeight,
      scrollWidth: doc.scrollWidth,
      scrollHeight: doc.scrollHeight,
      offenders: offenders,
      themeClass: doc.className,
      darkScheme: window.matchMedia('(prefers-color-scheme: dark)').matches,
      font: style.fontFamily,
      fontSize: style.fontSize,
      fg: style.color,
      bg: style.backgroundColor,
      slots: slotStates(),
      images: { total: imgs.length, remote: remote, proxied: proxied, broken: broken },
      toolbar: toolbar,
      liveStatus: textOf('#liveStatus'),
      textLength: (document.body.innerText || '').length
    };
  }
  function slotsSettled(done) {
    // the last slot stopped loading (or a quarter of a minute passed): one more frame for the layout
    var until = Date.now() + 25000;
    (function poll() {
      if (Date.now() > until || !document.querySelector('.hltv-native .media-slot[data-state="loading"]')) requestAnimationFrame(done);
      else setTimeout(poll, 100);
    })();
  }
  window.addEventListener('message', function (ev) {
    var m = ev.data;
    if (!m || m.type !== '__layout') return;
    var finish = function () {
      var api = vsApi();
      if (api) api.postMessage({ type: '__layoutReport', id: m.id, report: layoutReport() });
    };
    if (m.media === 'on' || m.media === 'off') {
      var toggles = document.querySelectorAll('#mediaToggle, .media-toggle, #logoToggle');
      for (var i = 0; i < toggles.length; i++) {
        if ((m.media === 'on') !== (toggles[i].dataset.on === '1')) toggles[i].click();
      }
      slotsSettled(finish);
    } else if (m.media === 'wait') {
      slotsSettled(finish);
    } else {
      requestAnimationFrame(function () { requestAnimationFrame(finish); });
    }
  });
  // ---- the colour theme, switched in place ----
  // The HLTV theme class sits on <html> (theme variables, day-only / night-only
  // pictures) and on every native root a page gave one; the host posts
  // themeChanged whenever the VS Code colour theme changes (followColorTheme),
  // so an open page follows instead of keeping the palette it was built with.
  window.addEventListener('message', function (ev) {
    var m = ev.data;
    if (!m || m.type !== 'themeChanged') return;
    if (m.themeClass !== 'day-theme' && m.themeClass !== 'night-theme') return;
    var other = m.themeClass === 'day-theme' ? 'night-theme' : 'day-theme';
    var themed = [document.documentElement].concat(Array.prototype.slice.call(document.querySelectorAll('.day-theme, .night-theme')));
    for (var i = 0; i < themed.length; i++) {
      themed[i].classList.remove(other);
      themed[i].classList.add(m.themeClass);
    }
  });
})();
</script>
</body>
</html>`;
}

/**
 * Body for a first load: a few shimmer lines plus the message as `.meta`
 * text, to be handed to shellHtml() instead of the bare "Loading…" line.
 */
export function loadingHtml(message: string): string {
  return `<div class="loading-state" role="status">
  <span class="skeleton skeleton-title" aria-hidden="true"></span>
  <span class="skeleton" aria-hidden="true"></span>
  <span class="skeleton is-short" aria-hidden="true"></span>
  <span class="skeleton" aria-hidden="true"></span>
  <p class="meta">${escapeHtml(message)}</p>
</div>`;
}

/** Inline SVG icon: a ring with an exclamation mark, drawn from primitives. */
function alertIcon(): string {
  return `<svg class="state-icon" viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" focusable="false">
    <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/>
    <path d="M8 4.6v4.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
    <circle cx="8" cy="11.5" r="0.9" fill="currentColor"/>
  </svg>`;
}

/**
 * A failure block: icon, title, detail and — with `retry` — a button that
 * asks the host to reload the page (message `refreshPage`, the same one the
 * toolbar's refresh sends). Strings are escaped; pass raw text.
 */
export function errorHtml(title: string, detail: string, opts?: { retry?: boolean }): string {
  const refresh = escapeHtml(t('page.refresh'));
  return `<div class="error-state" role="alert">
  ${alertIcon()}
  <div class="error-state-body">
    <div class="error-state-title">${escapeHtml(title)}</div>
    ${detail ? `<p class="meta">${escapeHtml(detail)}</p>` : ''}
  </div>
  ${opts?.retry ? `<div class="error-state-actions"><button type="button" class="btn btn-primary" data-action="retry"><span class="btn-icon" aria-hidden="true">⟳</span><span>${refresh}</span></button></div>` : ''}
</div>`;
}

/** Inline SVG icon: a ring with an "i", drawn from primitives. */
function infoIcon(): string {
  return `<svg class="state-icon" viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" focusable="false">
    <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/>
    <path d="M8 7.2v4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
    <circle cx="8" cy="4.6" r="0.9" fill="currentColor"/>
  </svg>`;
}

/**
 * An empty state: icon, title and a detail line — for a page HLTV answered
 * without the match / event / article its link names (a wrong or a dead
 * link), where "TBD vs TBD" or a bare heading would read as content.
 * Strings are escaped; pass raw text.
 */
export function emptyHtml(title: string, detail: string): string {
  return `<div class="empty-state" role="status">
  ${infoIcon()}
  <div class="empty-state-title">${escapeHtml(title)}</div>
  ${detail ? `<p class="meta">${escapeHtml(detail)}</p>` : ''}
</div>`;
}

/**
 * Normalize a detail-page key to the numeric id: HLTV serves the same match /
 * event / news under multiple slugs, and full-URL keys would open duplicate
 * panels for what is visually the same page.
 */
export function panelKey(kind: string, url: string): string | null {
  const m = new RegExp(`/${kind}/(\\d+)`).exec(url);
  return m ? `${kind}:${m[1]}` : null;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Panel bookkeeping: one panel per key, reused when re-opened. Every panel follows the colour theme. */
export class PanelRegistry {
  private panels = new Map<string, vscode.WebviewPanel>();

  public getOrCreate(
    key: string,
    create: () => vscode.WebviewPanel,
  ): { panel: vscode.WebviewPanel; existed: boolean } {
    const existing = this.panels.get(key);
    if (existing) {
      existing.reveal();
      lastPanel = existing;
      return { panel: existing, existed: true };
    }
    const panel = create();
    this.panels.set(key, panel);
    openPanels.add(panel);
    lastPanel = panel;
    followColorTheme(panel);
    panel.onDidDispose(() => {
      this.panels.delete(key);
      openPanels.delete(panel);
      if (lastPanel === panel) {
        lastPanel = null;
      }
    });
    return { panel, existed: false };
  }
}

/** Every detail panel that is open, over the three page kinds (each has its own PanelRegistry). */
const openPanels = new Set<vscode.WebviewPanel>();

/** The detail panel opened or revealed last, while it is open: where a
 *  development-time request (the layout report) is sent. */
let lastPanel: vscode.WebviewPanel | null = null;

export function lastOpenedPanel(): vscode.WebviewPanel | null {
  return lastPanel;
}

/** Closes every open detail page; answers how many. A page closed this way
 *  is built afresh when it is opened again — with the theme of that moment. */
export function closeAllPanels(): number {
  const panels = [...openPanels];
  for (const panel of panels) {
    panel.dispose();
  }
  return panels.length;
}

/** The HLTV theme class of a VS Code colour theme kind. */
export function themeClassFor(kind: vscode.ColorThemeKind): 'day-theme' | 'night-theme' {
  return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight ? 'day-theme' : 'night-theme';
}

/**
 * Tells the page whenever the colour theme changes; the shell's script swaps
 * the page's theme class in place, so an open page does not stay in the
 * palette it was built with until it is reopened.
 */
function followColorTheme(panel: vscode.WebviewPanel): void {
  const subscription = vscode.window.onDidChangeActiveColorTheme((theme) => {
    void Promise.resolve(panel.webview.postMessage({ type: 'themeChanged', themeClass: themeClassFor(theme.kind) })).catch(() => undefined);
  });
  panel.onDidDispose(() => subscription.dispose());
}
