/**
 * Dev-only: run the PRODUCTION parsers over the captured fixtures, compare
 * what they recognise against what the source page actually contains, and
 * list follow-up capture targets (live matches, events, news, results).
 *
 *   npx esbuild scripts/discover.ts --bundle --platform=node --format=cjs \
 *     --outfile=scripts/.discover.build.cjs --external:playwright-core
 *   node scripts/.discover.build.cjs [name ...]        (default: every capture)
 *
 * Pure and offline: reads tests/fixtures/html/*.html only.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import * as cheerio from 'cheerio';
import { parseMatchesPage } from '../src/hltv/parse/matches';
import { parseResultsPage } from '../src/hltv/parse/results';
import { parseEventsPage } from '../src/hltv/parse/events';
import { parseNewsList } from '../src/hltv/parse/news';

const DIR = path.resolve(process.cwd(), 'tests', 'fixtures', 'html');

function read(name: string): string | null {
  const file = path.join(DIR, `${name}.html`);
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

const line = (s = ''): void => console.log(s);

/** Everything on the page that identifies a match, by any of the known markers. */
function sourceMatchIds($: cheerio.CheerioAPI): { byAttr: Map<string, string>; byLink: Map<string, string> } {
  const byAttr = new Map<string, string>();
  const byLink = new Map<string, string>();
  for (const el of $('[data-match-id]')) {
    const v = $(el).attr('data-match-id') ?? '';
    if (/^\d+$/.test(v) && !byAttr.has(v)) {
      byAttr.set(v, ($(el).attr('class') || el.tagName).split(/\s+/)[0]);
    }
  }
  for (const a of $('a[href*="/matches/"]')) {
    const m = /\/matches\/(\d+)\//.exec($(a).attr('href') ?? '');
    if (m && !byLink.has(m[1])) {
      byLink.set(m[1], ($(a).attr('class') || '').split(/\s+/)[0]);
    }
  }
  return { byAttr, byLink };
}

function reportMatches(name: string): void {
  const html = read(name);
  if (!html) {
    return;
  }
  const $ = cheerio.load(html);
  const parsed = parseMatchesPage(html);
  const src = sourceMatchIds($);
  const parsedIds = new Set(parsed.map((m) => String(m.id)));
  const missing = [...src.byAttr.keys()].filter((id) => !parsedIds.has(id));
  const extra = [...parsedIds].filter((id) => !src.byAttr.has(id));
  // matches reachable through a /matches/<id> link but NOT wrapped in a [data-match-id] element
  const linkOnly = [...src.byLink.keys()].filter((id) => !src.byAttr.has(id) && !parsedIds.has(id));
  line(`\n===== ${name}: matches =====`);
  line(`dom: .match-wrapper=${$('.match-wrapper').length}  [data-match-id]=${$('[data-match-id]').length} (distinct ${src.byAttr.size})  /matches/<id> links distinct=${src.byLink.size}  .event-headline-text=${$('.event-headline-text').length}`);
  line(`parser: ${parsed.length} matches (live ${parsed.filter((m) => m.live).length}) · in DOM but missing from parser: ${missing.length} · link-only ids with no data-match-id wrapper: ${linkOnly.length} [${linkOnly.join(',')}]`);
  if (missing.length) {
    line(`  MISSING ids (first 40): ${missing.slice(0, 40).join(',')}`);
    for (const id of missing.slice(0, 3)) {
      const $w = $(`.match-wrapper[data-match-id="${id}"]`).first();
      line(`  --- missing #${id} outerHTML head:\n${$w.toString().slice(0, 700).replace(/\s+/g, ' ')}`);
    }
  }
  // duplicates: the same id on more than one .match-wrapper
  const dup = new Map<string, number>();
  for (const w of $('.match-wrapper')) {
    const id = $(w).attr('data-match-id');
    if (id) {
      dup.set(id, (dup.get(id) ?? 0) + 1);
    }
  }
  const dupIds = [...dup.entries()].filter(([, n]) => n > 1).map(([id]) => id);
  line(`ids on more than one wrapper: ${dupIds.length} → ${dupIds.map((id) => `${id}×${dup.get(id)}`).join(' ')}`);
  for (const id of dupIds.slice(0, 2)) {
    $(`.match-wrapper[data-match-id="${id}"]`).each((i, w) => line(`  dup #${id} [${i}] live=${$(w).attr('live')} sections: ${$(w).closest('.liveMatches, .matches-list-section').attr('class')} · time=${$(w).find('.match-time').first().attr('data-unix') ?? $(w).find('.match-meta').first().text().trim()}`));
  }
  for (const id of linkOnly.slice(0, 3)) {
    const $a = $(`a[href*="/matches/${id}/"]`).first();
    const chain: string[] = [];
    $a.parents().slice(0, 5).each((_, p) => chain.push(`${p.tagName}.${(($(p).attr('class') || '') + ' ' + ($(p).attr('style') || '')).trim().replace(/\s+/g, '.').slice(0, 70)}`));
    line(`  --- link-only #${id}: <a class="${($a.attr('class') || '').slice(0, 60)}"> text="${$a.text().replace(/\s+/g, ' ').trim().slice(0, 80)}"\n      ancestors: ${chain.join(' < ')}\n      html: ${$a.parent().toString().replace(/\s+/g, ' ').slice(0, 900)}`);
  }

  // wrappers WITHOUT data-match-id (dropped by the parser by construction)
  const noId = $('.match-wrapper').filter((_, w) => !$(w).attr('data-match-id'));
  line(`.match-wrapper without data-match-id: ${noId.length}`);
  noId.slice(0, 2).each((_, w) => line(`  --- noId wrapper:\n${$(w).toString().slice(0, 500).replace(/\s+/g, ' ')}`));

  // wrappers lacking the selectors the parser depends on
  let noNames = 0;
  let noUrl = 0;
  let noTime = 0;
  for (const w of $('.match-wrapper')) {
    const $w = $(w);
    if ($w.find('.match-teamname').length < 2) {
      noNames++;
    }
    if (!$w.find('a.match-top, a.match-info').attr('href')) {
      noUrl++;
    }
    if (!$w.find('.match-time[data-unix]').length && $w.attr('live') !== 'true') {
      noTime++;
    }
  }
  line(`wrappers with <2 .match-teamname: ${noNames} · without a.match-top/a.match-info href: ${noUrl} · non-live without .match-time[data-unix]: ${noTime}`);

  // event attribution: wrappers whose own event headline differs from the inherited section headline
  let ownEvent = 0;
  let inherited = 0;
  let none = 0;
  for (const m of parsed) {
    const own = $(`.match-wrapper[data-match-id="${m.id}"] .match-event[data-event-headline]`).first().attr('data-event-headline');
    if (own) {
      ownEvent++;
    } else if (m.event.name) {
      inherited++;
    } else {
      none++;
    }
  }
  line(`event source: own .match-event=${ownEvent} · inherited section headline=${inherited} · none=${none}`);

  // section structure: which ancestor sections hold the wrappers, and the headers between them in document order
  line('--- document order: section headlines and wrapper counts between them (H=hidden, V=visible by inline style/class) ---');
  let pending = 0;
  const flush = (label: string): void => {
    if (pending) {
      line(`    ${pending} wrappers${label}`);
    }
    pending = 0;
  };
  for (const el of $('.event-headline-text, .matches-list-section, .match-wrapper, [data-collapse], .collapsible, .day, .matches-day')) {
    const $el = $(el);
    if ($el.hasClass('match-wrapper')) {
      pending++;
    } else if ($el.hasClass('event-headline-text')) {
      const t = $el.clone().children('span, div').remove().end().text().replace(/\s+/g, ' ').trim();
      flush('');
      line(`  [headline] "${t.slice(0, 50)}"`);
    }
  }
  flush('');
  const sections = $('.matches-list-section, .upcomingMatches > div, .liveMatches');
  line(`--- ${sections.length} day/section containers ---`);
  sections.slice(0, 14).each((i, s) => {
    const $s = $(s);
    const inner = $s.find('.match-wrapper').length;
    const style = ($s.attr('style') || '').slice(0, 60);
    line(`  #${i} <${s.tagName} class="${($s.attr('class') || '').slice(0, 60)}" style="${style}"> wrappers=${inner} headlines=${$s.find('.event-headline-text').length}`);
  });
  // the ancestors of a hidden wrapper vs a visible upcoming one (class chain)
  const chain = (w: cheerio.Cheerio<cheerio.AnyNode>): string => {
    const out: string[] = [];
    w.parents().each((_, p) => {
      const c = ($(p).attr('class') || '').trim().split(/\s+/).slice(0, 3).join('.');
      if (c) {
        out.push(c);
      }
      return !(out.length > 7);
    });
    return out.join(' < ');
  };
  line(`ancestor chain of the first non-live wrapper: ${chain($('.match-wrapper').not('[live="true"]').first())}`);
  const tbd = parsed.filter((m) => /^(tbd|\?|)$/i.test(m.team1.name) && /^(tbd|\?|)$/i.test(m.team2.name)).length;
  const tbdOne = parsed.filter((m) => /^(tbd|\?|)$/i.test(m.team1.name) !== /^(tbd|\?|)$/i.test(m.team2.name)).length;
  line(`parsed TBD vs TBD: ${tbd} · one side TBD: ${tbdOne} · no startTime & not live: ${parsed.filter((m) => !m.startTime && !m.live).length} · team id missing: ${parsed.filter((m) => !m.team1.id || !m.team2.id).length}`);
  line(`formats: ${JSON.stringify(Object.fromEntries([...new Set(parsed.map((m) => m.format))].map((f) => [f, parsed.filter((m) => m.format === f).length])))}`);
  line(`parsed order (first 12): ${parsed.slice(0, 12).map((m) => `${m.live ? 'L' : 'u'}${m.id}:${m.team1.name.slice(0, 8)}-${m.team2.name.slice(0, 8)}@${m.startTime ? new Date(m.startTime).toISOString().slice(5, 16) : 'null'}`).join(' | ')}`);

  line('--- live matches (capture targets) ---');
  for (const m of parsed.filter((m) => m.live)) {
    line(`  ${m.id}  ${m.team1.name} vs ${m.team2.name}  [${m.format}] ${m.event.name}  ${m.url}`);
  }
  const byStars = [...parsed].filter((m) => !m.live && m.startTime).sort((a, b) => b.stars - a.stars).slice(0, 8);
  line('--- upcoming by stars (capture targets) ---');
  for (const m of byStars) {
    line(`  ${m.id}  ${m.team1.name} vs ${m.team2.name}  ★${m.stars} [${m.format}] ${m.event.name}  ${new Date(m.startTime!).toISOString().slice(5, 16)}`);
  }
}

function reportResults(name: string): void {
  const html = read(name);
  if (!html) {
    return;
  }
  const $ = cheerio.load(html);
  const parsed = parseResultsPage(html);
  const domIds = new Set<string>();
  for (const a of $('.result-con a[href*="/matches/"]')) {
    const m = /\/matches\/(\d+)\//.exec($(a).attr('href') ?? '');
    if (m) {
      domIds.add(m[1]);
    }
  }
  line(`\n===== ${name}: results =====`);
  line(`dom: .result-con=${$('.result-con').length} distinct ids=${domIds.size} · parser: ${parsed.length} · missing: ${[...domIds].filter((id) => !parsed.some((r) => String(r.id) === id)).length}`);
  const pag = $('.pagination a, a[href*="offset="], .results-sublist-navigation a');
  line(
    `pagination links: ${pag.length} → ` +
      pag
        .toArray()
        .slice(0, 8)
        .map((a) => `${($(a).attr('href') || '').slice(0, 46)}"${$(a).text().trim().slice(0, 12)}"`)
        .join('  '),
  );
  const sublists = $('.results-sublist').length;
  line(`.results-sublist day groups: ${sublists} · rows without data-zonedgrouping-entry-unix: ${$('.result-con').not('[data-zonedgrouping-entry-unix]').length}`);
  line(`first 6: ${parsed.slice(0, 6).map((r) => `${r.id} ${r.team1.name.slice(0, 10)} ${r.score1}-${r.score2} ${r.team2.name.slice(0, 10)} [${r.format}] ${r.event.name.slice(0, 24)}`).join('\n          ')}`);
  line(`score shapes: ${JSON.stringify(Object.fromEntries([...new Set(parsed.map((r) => r.score1.replace(/\d/g, '9')))].map((s) => [s, parsed.filter((r) => r.score1.replace(/\d/g, '9') === s).length])))}`);
}

function reportEvents(name: string): void {
  const html = read(name);
  if (!html) {
    return;
  }
  const $ = cheerio.load(html);
  const parsed = parseEventsPage(html);
  line(`\n===== ${name}: events =====`);
  line(`dom: a.ongoing-event=${$('a.ongoing-event').length} a.big-event=${$('a.big-event').length} a.small-event=${$('a.small-event').length} · parser: ${parsed.length} (ongoing ${parsed.filter((e) => e.ongoing).length}, big ${parsed.filter((e) => e.big).length})`);
  line('--- ongoing (capture targets: /events/<id>/matches, /events/<id>/<slug>, /results?event=<id>) ---');
  for (const e of parsed.filter((e) => e.ongoing)) {
    line(`  ${e.id}  ${e.name}  ${e.dateText}  ${e.type}  ${e.url}`);
  }
  line('--- upcoming big ---');
  for (const e of parsed.filter((e) => e.big && !e.ongoing).slice(0, 10)) {
    line(`  ${e.id}  ${e.name}  ${e.dateText}  ${e.prize}  ${e.url}`);
  }
}

function reportNews(name: string): void {
  const html = read(name);
  if (!html) {
    return;
  }
  const $ = cheerio.load(html);
  const parsed = parseNewsList(html);
  line(`\n===== ${name}: news =====`);
  line(`dom: a.newsline.article=${$('a.newsline.article').length} · parser: ${parsed.length}`);
  for (const n of parsed.slice(0, 20)) {
    line(`  ${n.url}  "${n.title.slice(0, 70)}"  ${n.timeText}  ${n.comments}`);
  }
}

const wanted = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const names = wanted.length ? wanted : readdirSync(DIR).filter((f) => f.endsWith('.html')).map((f) => f.replace(/\.html$/, ''));
for (const name of names) {
  const html = read(name);
  if (!html) {
    line(`(no capture named ${name})`);
    continue;
  }
  if (/newsline article/.test(html)) {
    reportNews(name);
  } else if (/class="(?:big|small|ongoing)-event/.test(html)) {
    reportEvents(name);
  } else if (/class="result-con"/.test(html)) {
    reportResults(name);
  } else if (/class="match-wrapper"/.test(html)) {
    reportMatches(name);
  } else {
    line(`\n===== ${name}: (unrecognised page type, ${html.length} B) title="${cheerio.load(html)('title').first().text().slice(0, 80)}"`);
  }
}
