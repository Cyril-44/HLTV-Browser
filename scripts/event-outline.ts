/**
 * Dev-only: stage structure of captured HLTV event overview pages (Swiss
 * columns, brackets, groups, related events) plus a coverage check — every
 * /matches/<id> link on the page should be claimed by some stage.
 *
 *   npx esbuild scripts/event-outline.ts --bundle --platform=node --format=cjs \
 *     --outfile=scripts/.event-outline.build.cjs --external:playwright-core
 *   node scripts/.event-outline.build.cjs tests/fixtures/html/event-*.html
 *
 * Reads captures only; offline.
 */
import { readFileSync } from 'node:fs';
import * as cheerio from 'cheerio';
const clean = (s: string | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();
const dec = (s: string): string => s.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
for (const file of process.argv.slice(2)) {
  const $ = cheerio.load(readFileSync(file, 'utf8'));
  console.log(`\n################ ${file.split('/').pop()}  —  ${clean($('h1').first().text())}`);
  const fmts = $('table.formats tr').map((_, tr) => `${clean($(tr).find('.format-header').text())}: ${clean($(tr).find('.format-data').text()).slice(0, 170)}`).get();
  console.log('FORMATS:', fmts.join('\n         '));
  const anchors = $('[id]').filter((_, el) => /^(Brackets|GroupPlay|Formats|RelatedEvents|TeamsAttending|Swiss|Playoffs)$/.test($(el).attr('id') ?? '')).map((_, el) => `${$(el).attr('id')}=${clean($(el).text()).slice(0, 30)}`).get();
  console.log('ANCHORS:', anchors.join('  '));
  const heads = $('.section-header, .event-hub-section-header, [class*="section-header"]').map((_, el) => clean($(el).text()).slice(0, 50)).get().filter(Boolean);
  console.log('SECTION HEADERS (order):', [...new Set(heads)].join(' | '));

  const claim = new Map<string, string>(); // match id → stage that claims it
  const allIds = new Set<string>();
  $('a[href*="/matches/"]').each((_, a) => {
    const m = /\/matches\/(\d+)\//.exec($(a).attr('href') ?? '');
    if (m) allIds.add(m[1]);
  });

  // --- swiss ---
  $('.swiss-visual-container').each((ci, c) => {
    const cols = $(c).find('.swiss-visual-column').length;
    const mus = $(c).find('.swiss-visual-matchup').length;
    const title = clean($(c).closest('[class*="section-header"], .standard-headline').first().text()).slice(0, 40);
    console.log(`SWISS #${ci}: cols=${cols} matchups=${mus} section="${title}" containerClass="${($(c).attr('class') || '').slice(0, 60)}"`);
    $(c).find('.swiss-visual-column').each((_, col) => {
      const t = clean($(col).find('.swiss-visual-matchups-title').first().text());
      const list = $(col).find('.swiss-visual-matchup');
      const withId = list.filter((_, m) => /"matchId"/.test($(m).attr('data-match-details-popup-json') ?? '')).length;
      const teams = list.map((_, m) => $(m).find('.swiss-visual-team img').map((__, img) => ($(img).attr('title') || '?')).get().join('v')).get().slice(0, 4).join(' · ');
      console.log(`    col "${t}": ${list.length} matchups, ${withId} with matchId; e.g. ${teams}`);
      list.each((_, m) => {
        const id = /"matchId"\s*:\s*\{?"?matchId"?\s*:\s*"?(\d+)/.exec($(m).attr('data-match-details-popup-json') ?? '')?.[1];
        if (id) claim.set(id, `swiss:"${t}"`);
      });
    });
    const sample = $(c).find('.swiss-visual-matchup').first();
    console.log(`    sample matchup attrs: ${Object.entries(sample.attr() ?? {}).map(([k, v]) => `${k}=${dec(String(v)).slice(0, 150)}`).join(' || ')}`);
  });

  // --- brackets ---
  $('[data-slotted-bracket-json]').each((bi, ph) => {
    const raw = dec($(ph).attr('data-slotted-bracket-json') ?? '');
    let json: Record<string, unknown> | null = null;
    try { json = JSON.parse(raw); } catch { /* keep null */ }
    const header = clean($(ph).prevAll('.section-header, .slotted-bracket-header').first().text()).slice(0, 50);
    const rendered = $(ph).find('.match').length;
    let info = 'JSON unparsable';
    if (json) {
      const walk = (o: unknown, acc: { slots: number; withUrl: number; tbd: number; rounds: string[] }, round = ''): void => {
        if (!o || typeof o !== 'object') return;
        if (Array.isArray(o)) { o.forEach((x) => walk(x, acc, round)); return; }
        const obj = o as Record<string, unknown>;
        const rn = (obj.roundName as { name?: string } | undefined)?.name;
        for (const [k, v] of Object.entries(obj)) {
          if (/^slot/.test(k) && v && typeof v === 'object') {
            const mu = (v as { matchup?: { match?: { matchPageURL?: string; matchId?: number }; team1?: { name?: string }; team2?: { name?: string; description?: string } } }).matchup;
            if (!mu) continue;
            acc.slots++;
            const mid = String(mu.match?.matchId ?? /\/matches\/(\d+)\//.exec(mu.match?.matchPageURL ?? '')?.[1] ?? '');
            if (mu.match?.matchPageURL || mid) acc.withUrl++;
            const t1 = mu.team1?.name ?? mu.team1?.description ?? '';
            const t2 = mu.team2?.name ?? mu.team2?.description ?? '';
            if (/tbd/i.test(t1) || /tbd/i.test(t2) || !t1 || !t2) acc.tbd++;
            if (rn && !acc.rounds.includes(rn)) acc.rounds.push(rn);
            if (mid) claim.set(mid, `bracket:${json && (json as { name?: string }).name}#${bi}/${rn ?? round}`);
          } else if (v && typeof v === 'object' && !/^slot/.test(k)) {
            walk(v, acc, rn ?? round);
          }
        }
      };
      const acc = { slots: 0, withUrl: 0, tbd: 0, rounds: [] as string[] };
      walk(json, acc);
      info = `name="${(json as { name?: string }).name}" type="${String((json as { type?: string }).type).split('.').pop()}" upper="${(json as { upperTierName?: string }).upperTierName ?? ''}" lower="${(json as { lowerTierName?: string }).lowerTierName ?? ''}" slots=${acc.slots} withMatch=${acc.withUrl} tbdOrMissingTeam=${acc.tbd} rounds=[${acc.rounds.join(', ')}] keys=${Object.keys(json).slice(0, 8).join(',')}`;
    }
    console.log(`BRACKET #${bi}: header="${header}" renderedMatches=${rendered} collapsedHeader=${$(ph).find('.slotted-bracket-header.collapsed').length} ${info}`);
  });

  // --- groups (GSL / round-robin tables) ---
  const groupSel = ['.event-groups-container', '.event-group', '[class*="gsl"]', '.groups-container', '[class*="group-stage"]', '.bracket-group'];
  for (const sel of groupSel) {
    const n = $(sel).length;
    if (n) console.log(`GROUPS ${sel}: ${n} → classes sample: ${[...new Set($(sel).map((_, el) => ($(el).attr('class') || '') as string).get())].slice(0, 4).join(' | ').slice(0, 200)}`);
  }
  const related = $('.related-event a[href*="/events/"], .related-events a[href*="/events/"]').map((_, a) => `${clean($(a).text()).slice(0, 40)} <${/\/events\/(\d+)/.exec($(a).attr('href') ?? '')?.[1]}>`).get();
  console.log('RELATED EVENTS:', [...new Set(related)].join('  '));
  const unclaimed = [...allIds].filter((id) => !claim.has(id));
  console.log(`COVERAGE: distinct /matches/<id> links on page = ${allIds.size}; claimed by swiss/bracket = ${claim.size}; UNCLAIMED = ${unclaimed.length} ${unclaimed.slice(0, 12).join(',')}`);
  if (unclaimed.length) {
    for (const id of unclaimed.slice(0, 3)) {
      const a = $(`a[href*="/matches/${id}/"]`).first();
      const chain: string[] = [];
      a.parents().slice(0, 6).each((_, p) => chain.push(`${p.tagName}.${(($(p).attr('class') || '') + ' ' + ($(p).attr('id') ? '#' + $(p).attr('id') : '')).trim().replace(/\s+/g, '.').slice(0, 50)}`));
      console.log(`    #${id} "${clean(a.text()).slice(0, 40)}" ← ${chain.join(' < ')}`);
    }
  }
}
