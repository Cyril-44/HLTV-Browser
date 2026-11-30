/**
 * parseMatchPage on the real match pages captured on 2026-11-29/30 (eight
 * live, one upcoming, one TBD, five finished — among them two BO5) — each
 * field is compared with what the page's own DOM says — plus one SYNTHETIC
 * miniature page that pins the selectors on a machine without the captures.
 *
 * The captures are gitignored local files: those tests skip when absent.
 */
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import * as cheerio from 'cheerio';
import { CheerioAPI } from 'cheerio';
import { parseMatchPage } from '../../src/hltv/parse/matchPage';

const PAGES = [
  'match-live2-2400898',
  'match-live-2400670',
  'match-live-2400905',
  'match-live-2400816',
  'match-live-2400898',
  'match-live-2400878',
  'match-live3-2400703',
  'match-live3-2400819',
  'match-upcoming-2400672',
  'match-tbd-2400796',
  'match-done-2400605',
  'match-done-2400604',
  'match-done-bo1-2400601',
  'match-done-bo5-2398757',
  'match-done-bo5-2400549',
];

const fixture = (name: string): string => resolve(process.cwd(), 'tests', 'fixtures', 'html', `${name}.html`);
const clean = (s: string): string => s.replace(/\s+/g, ' ').trim();

interface Captured {
  html: string;
  $: CheerioAPI;
}

type Selection = ReturnType<CheerioAPI>;

function capture(ctx: { skip(message?: string): void }, name: string): Captured | null {
  const file = fixture(name);
  if (!existsSync(file)) {
    ctx.skip(`page capture absent: ${file} (gitignored capture; re-run the capture script to recreate it)`);
    return null;
  }
  const html = readFileSync(file, 'utf8');
  return { html, $: cheerio.load(html) };
}

const parse = (name: string, html: string) => parseMatchPage(html, `https://www.hltv.org/matches/${name.split('-').pop()}/synthetic-vs-synthetic`);

for (const name of PAGES) {
  test(`REPLAY: ${name} — every field against the page's own DOM`, (ctx) => {
    const cap = capture(ctx, name);
    if (!cap) {
      return;
    }
    const { html, $ } = cap;
    const detail = parse(name, html);

    // — maps: the real cards only; the sponsored "Simulated" veto cards ("Cache - 85%") never —
    const realCards = $('.mapholder:not(.simulated-map)');
    assert.ok($('.mapholder.simulated-map').length === 0 || $('.mapholder.simulated-map').length === 6, 'simulated cards come as two alternatives of three');
    assert.equal(detail.maps.length, realCards.length, 'maps = real .mapholder cards');
    assert.ok(realCards.length >= 1);
    assert.deepEqual(
      detail.maps.map((m) => m.name),
      realCards.map((_, el) => clean($(el).find('.mapname').text())).get(),
    );
    for (const [i, m] of detail.maps.entries()) {
      assert.ok(!/ - \d+%$/.test(m.name) && !/^TBA - /.test(m.name), `"${m.name}" is not a simulated card`);
      const $card = realCards.eq(i);
      assert.equal(m.score1, clean($card.find('.results-left .results-team-score').text()) || '-');
      assert.equal(m.score2, clean($card.find('.results-right .results-team-score').text()) || '-');
      assert.equal(m.halves, clean($card.find('.results-center-half-score').text()).replace(/\s+/g, ''));
      assert.equal(m.statsUrl, $card.find('a.results-stats').attr('href') ?? '');
    }

    // — veto: the real steps only, never the simulated ones with their percentages —
    const realSteps = $('.veto-box:not(.simulated-veto) .padding > div')
      .map((_, el) => clean($(el).text()))
      .get()
      .filter((text) => /^\d+\./.test(text));
    assert.deepEqual(detail.vetoes, realSteps);
    assert.ok(detail.vetoes.every((v) => !v.includes('%')), 'a step with a percentage is a simulated one');
    // team ids come from the sticky header dropdown; a TBD page has none
    assert.equal(detail.team1.id, Number(/\/team\/(\d+)/.exec($('.dropdownTeam.team1').attr('href') ?? '')?.[1] ?? NaN) || null);

    // — lineups: one entry per player of the name row, joined with the photo row —
    const boxes = $('.lineups .lineup');
    assert.equal(detail.lineups.length, boxes.length);
    boxes.each((i, box) => {
      const $box = $(box);
      const lineup = detail.lineups[i];
      assert.equal(lineup.team, clean($box.find('.box-headline a.text-ellipsis').text()));
      const nameCells = $box.find('td.player').not('.player-image');
      const flagTitles = new Set($box.find('img.flag').map((_, img) => $(img).attr('title')).get());
      assert.equal(lineup.players.length, nameCells.length, 'one player per name cell — not one per flag');
      nameCells.each((column, td) => {
        const $td = $(td);
        const player = lineup.players[column];
        assert.equal(player.nick, clean($td.find('.text-ellipsis').text()));
        assert.equal(player.id, Number($td.find('[data-player-id]').attr('data-player-id')));
        assert.ok(!flagTitles.has(player.fullName), `"${player.fullName}" is a player, not a country`);
        assert.ok(player.fullName.includes(`'${player.nick}'`), 'the full name comes from the photo row');
      });
    });

    // — header: live flag, start time, event, series score —
    assert.equal(detail.live, $('#scoreboardElement').length > 0);
    const time = $('.timeAndEvent .time[data-unix]').first();
    assert.equal(detail.startTime, time.length ? Number(time.attr('data-unix')) : null);
    const eventHref = $('.timeAndEvent .event a').first().attr('href') ?? '';
    assert.equal(detail.event.id, eventHref ? Number(/\/events\/(\d+)/.exec(eventHref)![1]) : null);
    assert.equal(detail.event.name, clean($('.timeAndEvent .event').text()));
    const headerScore = (n: 1 | 2): string => {
      const value = clean($(`.teamsBox .team${n}-gradient > div`).first().text());
      return /^\d+$/.test(value) ? value : '';
    };
    const [h1, h2] = [headerScore(1), headerScore(2)];
    assert.equal(detail.seriesScore, h1 && h2 ? `${h1} : ${h2}` : '');

    // — scorebot block and token —
    const sb = $('#scoreboardElement');
    if (!sb.length) {
      assert.equal(detail.scorebot, null);
      assert.equal(detail.scorebotToken, null);
    } else {
      assert.equal(detail.scorebot!.id, Number(sb.attr('data-scorebot-id')));
      assert.equal(detail.scorebot!.team1Id, Number(sb.attr('data-team1-id')));
      assert.equal(detail.scorebot!.team2Id, Number(sb.attr('data-team2-id')));
      assert.equal(detail.scorebotToken, sb.attr('data-scorebot-token') ?? null);
      const liveMap = /\blive-map-(de_[a-z0-9_]+)/i.exec(sb.attr('class') ?? '')?.[1];
      assert.equal(detail.scorebot!.liveMap, liveMap ?? null);
      const pictures = JSON.parse((sb.attr('data-player-pictures') ?? '{}').replace(/&quot;/g, '"')) as Record<string, string>;
      assert.deepEqual(Object.keys(detail.scorebot!.playerPictures).sort(), Object.keys(pictures).sort());
      assert.ok(Object.values(detail.scorebot!.playerPictures).every((url) => url.startsWith('https://')));
    }

    // — sections: parsed exactly where the page has them —
    assert.equal(detail.vetoSimulation !== undefined, $('.veto-box.simulated-veto').length > 0, 'veto simulation iff the block exists');
    assert.equal(detail.pickAWinner !== undefined, $('.pick-a-winner-wrapper').length > 0, 'pick a winner iff the block exists');
    assert.equal(detail.mapStats !== undefined, $('.map-stats-infobox').length > 0, 'map stats iff the block exists');
    assert.equal(detail.headToHead !== undefined, $('.head-to-head').length > 0, 'head to head iff the section exists');
    if (detail.headToHead) {
      assert.equal(detail.headToHead.length, $('.head-to-head-listing table tr').length);
      const banner = $('.head-to-head .bold')
        .map((_, el) => Number($(el).text()))
        .get();
      assert.deepEqual([detail.headToHeadSummary!.wins1, detail.headToHeadSummary!.overtimes, detail.headToHeadSummary!.wins2], banner);
      // wins + wins = maps listed; the banner is the page's own tally of the rows
      assert.equal(banner[0] + banner[2], detail.headToHead.length);
      $('.head-to-head-listing table tr').each((i, tr) => {
        const $tr = $(tr);
        const row = detail.headToHead![i];
        assert.equal(row.winner, $tr.find('td.team1').hasClass('winner') ? 1 : $tr.find('td.team2').hasClass('winner') ? 2 : null);
        assert.equal(row.mapOrFormat, clean($tr.find('td.map .dynamic-map-name-full').text()));
        assert.equal(row.score, clean($tr.find('td.result').text()));
        assert.equal(row.url, $tr.find('td.date a').attr('href'));
      });
    }
    if (detail.mapStats) {
      assert.deepEqual(
        detail.mapStats.map((tab) => tab.metric),
        ['win', 'pick', 'ban'],
        'the two hidden panels are in the DOM too',
      );
      for (const tab of detail.mapStats) {
        const panel = $(`[map-stats-infobox="${{ win: 'wins', pick: 'picks', ban: 'bans' }[tab.metric]}"]`);
        assert.equal(tab.rows.length, panel.find('.map-stats-infobox-maps').length);
        assert.equal(tab.team1, clean($('.map-stats-infobox-legend.legend-1').text()));
        assert.equal(tab.team2, clean($('.map-stats-infobox-legend.legend-2').text()));
        panel.find('.map-stats-infobox-maps').each((i, el) => {
          const cells = $(el).find('.map-stats-infobox-stats');
          const pct = (n: number): number | null => {
            const text = clean(cells.eq(n).find('.map-stats-infobox-winpercentage').text());
            return text === '-' || !text ? null : Number(text.replace('%', ''));
          };
          const count = (n: number): number | null => {
            const m = /^\s*(\d+)\b/.exec(cells.eq(n).find('.map-stats-infobox-maps-played').text());
            return m ? Number(m[1]) : null;
          };
          assert.deepEqual(tab.rows[i], { map: clean($(el).find('.mapname').text()), team1: { pct: pct(0), sample: count(0) }, team2: { pct: pct(1), sample: count(1) } });
        });
      }
    }
    if (detail.vetoSimulation) {
      const box = $('.veto-box.simulated-veto');
      const domChance = ($step: Selection): number | null => {
        const text = clean($step.find('.simulated-veto-step-chance').text());
        const m = /(\d+(?:\.\d+)?)\s*%/.exec(text);
        return m ? Number(m[1]) : null;
      };
      const domChances = box.find('.simulated-veto-chances-list .simulated-veto-step');
      assert.deepEqual(
        detail.vetoSimulation.mapChances,
        domChances.map((_, el) => ({ map: clean($(el).clone().find('.simulated-veto-step-chance').remove().end().text()), chance: domChance($(el)) })).get(),
      );
      assert.equal(detail.vetoSimulation.alternatives.length, box.find('.simulated-veto-alt').length);
      for (const [tab, chance] of box.find('.simulated-veto-tab').map((_, el) => clean($(el).text())).get().entries()) {
        const teamName = box.find('.simulated-veto-tab').eq(tab).find('img').attr('title');
        const team = teamName === detail.team2.name && teamName !== detail.team1.name ? 2 : 1;
        assert.equal(detail.vetoSimulation.startChance[team - 1], Number(/(\d+(?:\.\d+)?)\s*%/.exec(chance)![1]));
      }
      box.find('.simulated-veto-alt').each((i, alt) => {
        const alternative = detail.vetoSimulation!.alternatives[i];
        assert.equal(alternative.mapsLine, clean($(alt).find('.simulated-veto-maps-line').text()));
        const steps = $(alt).find('.simulated-veto-step');
        assert.equal(alternative.steps.length, steps.length);
        steps.each((j, step) => {
          assert.equal(alternative.steps[j].text, clean($(step).clone().find('.simulated-veto-step-chance').remove().end().text()));
          assert.equal(alternative.steps[j].chance, domChance($(step)));
          assert.ok(!alternative.steps[j].text.includes('%'), 'the chance is not part of the sentence');
        });
      });
    }

    // — ids, teams, stage and format —
    const sbId = $('#scoreboardElement').attr('data-scorebot-id');
    assert.equal(detail.id, sbId ? Number(sbId) : Number(name.split('-').pop()));
    assert.equal(detail.url, `https://www.hltv.org/matches/${name.split('-').pop()}/synthetic-vs-synthetic`);
    const teamName = (n: 1 | 2): string => clean($(`.dropdownTeam.team${n} .teamName`).first().text());
    assert.deepEqual([detail.team1.name, detail.team2.name], [teamName(1), teamName(2)], '"" on a TBD page: the DOM has no name');
    const [formatText, stageText] = clean($('.veto-box .padding.preformatted-text').first().text()).split('*');
    assert.equal(detail.format, (formatText ?? '').trim());
    assert.equal(detail.stage, (stageText ?? '').trim());

    // — stats: one table set per map id; every cell as printed —
    const statIds = $('.stats-menu-link .dynamic-map-name-full').map((_, el) => $(el).attr('id')).get();
    assert.deepEqual(
      detail.statMaps.map((m) => [m.id, m.name]),
      statIds.map((id, i) => [id, clean($('.stats-menu-link .dynamic-map-name-full').eq(i).text())]),
    );
    assert.deepEqual(
      Object.keys(detail.stats).sort(),
      $('.stats-content')
        .map((_, el) => String($(el).attr('id')).replace(/-content$/, ''))
        .get()
        .filter((id) => $(`#${id}-content table.totalstats`).length > 0)
        .sort(),
    );
    const sides: [string, string][] = [
      ['totalstats', 'both'],
      ['tstats', 't'],
      ['ctstats', 'ct'],
    ];
    for (const mapId of Object.keys(detail.stats)) {
      const $content = $(`#${mapId}-content`);
      const expectedTables = sides.flatMap(([tableClass, side]) =>
        $content.find(`table.${tableClass}`)
          .toArray()
          .map((table) => ({
            team: clean($(table).find('.teamName').first().text()),
            side,
            rows: $(table)
              .find('tr')
              .toArray()
              .filter((tr) => $(tr).find('.players .statsPlayerName').length > 0)
              .map((tr) => {
                const cell = (selector: string): string => clean($(tr).find(selector).first().text());
                return {
                  player: cell('.players .statsPlayerName'),
                  nick: cell('.player-nick') || cell('.players .statsPlayerName'),
                  kd: cell('td.kd.traditional-data'),
                  ekd: cell('td.kd.eco-adjusted-data'),
                  adr: cell('td.adr.traditional-data'),
                  kast: cell('td.kast.traditional-data'),
                  rating: cell('td.rating'),
                };
              }),
          })),
      );
      const actual = detail.stats[mapId].map((table) => ({
        team: table.team,
        side: table.side,
        rows: table.rows.map((r) => ({ player: r.player, nick: r.nick, kd: r.kd, ekd: r.ekd, adr: r.adr, kast: r.kast, rating: r.rating })),
      }));
      assert.deepEqual(actual, expectedTables, `stats of map ${mapId}`);
      for (const table of detail.stats[mapId]) {
        assert.ok(table.rows.every((r) => /^[\d.]+-[\d.]+$/.test(r.kd) && /%$/.test(r.kast) && /^\d+\.\d+$/.test(r.rating)), 'K-D, KAST% and a rating per row');
      }
    }
    for (const m of detail.maps) {
      if (m.statsUrl) {
        assert.ok(statIds.includes(/mapstatsid\/(\d+)/.exec(m.statsUrl)![1]), 'a finished map has its stats table');
      }
    }

    // — past matches: each side's rows as printed (the time-ago cell is empty for the current week) —
    const pastBoxes = $('.past-matches-grid[data-past-matches-team] .past-matches-box');
    assert.equal(detail.pastMatches.length, pastBoxes.filter((_, box) => $(box).find('.past-matches-score a').length > 0).length);
    let pastIndex = 0;
    for (const box of pastBoxes.toArray()) {
      const $box = $(box);
      const expectedRows = $box
        .find('.past-matches-table tr')
        .toArray()
        .filter((tr) => clean($(tr).find('.past-matches-score a').text()))
        .map((tr) => {
          const $a = $(tr).find('.past-matches-score a').first();
          return {
            opponent: clean($(tr).find('.past-matches-teamname a').first().text()),
            timeAgo: clean($(tr).find('.past-matches-time-ago').first().text()),
            format: clean($(tr).find('.past-matches-map a').first().text()),
            score: clean($a.text()),
            won: $a.hasClass('won') ? true : $a.hasClass('lost') ? false : null,
            url: $a.attr('href') ?? '',
          };
        });
      if (!expectedRows.length) {
        continue;
      }
      const side = detail.pastMatches[pastIndex++];
      assert.equal(side.team, clean($box.find('.past-matches-headline .past-matches-teamname a').first().text()));
      assert.deepEqual(side.matches, expectedRows);
      assert.ok(side.matches.every((m) => m.url.startsWith('/matches/') && /^\d+ - \d+$/.test(m.score)));
    }
    assert.equal(pastIndex, detail.pastMatches.length);
  });
}

test('REPLAY: upcoming BO3 FORZE Reload vs Lir — real maps are TBA ×3, the sponsored blocks are parsed as what they are', (ctx) => {
  const cap = capture(ctx, 'match-upcoming-2400672');
  if (!cap) {
    return;
  }
  const d = parse('match-upcoming-2400672', cap.html);
  assert.deepEqual(
    d.maps.map((m) => [m.name, m.score1, m.score2, m.halves]),
    [
      ['TBA', '-', '-', ''],
      ['TBA', '-', '-', ''],
      ['TBA', '-', '-', ''],
    ],
    'nine .mapholder in the page, three of them real',
  );
  assert.equal(cap.$('.mapholder').length, 9);
  assert.equal(cap.$('.mapholder.simulated-map').length, 6);
  assert.deepEqual(d.vetoes, [], 'no veto yet — only the simulation exists');
  assert.deepEqual([d.live, d.scorebot, d.scorebotToken, d.seriesScore], [false, null, null, '']);

  const sim = d.vetoSimulation!;
  assert.deepEqual(sim.startChance, [48, 52]);
  assert.equal(sim.alternatives.length, 2);
  assert.equal(sim.alternatives[0].team, 1);
  assert.equal(sim.alternatives[0].steps.length, 7);
  assert.deepEqual(sim.alternatives[0].steps.slice(0, 3), [
    { text: '1. FORZE Reload removes Inferno', chance: 94 },
    { text: '2. Lir removes Dust2', chance: 93 },
    { text: '3. FORZE Reload picks Cache', chance: 84 },
  ]);
  assert.deepEqual(sim.alternatives[0].steps[6], { text: '7. Ancient is left over', chance: 43 });
  assert.equal(sim.alternatives[0].mapsLine, 'Cache, Mirage and Ancient played in 49% of simulations');
  assert.equal(sim.alternatives[1].team, 2);
  assert.equal(sim.alternatives[1].steps[0].text, '1. Lir removes Dust2');
  assert.equal(sim.alternatives[1].mapsLine, 'Mirage, Cache and Ancient played in 45% of simulations');
  assert.deepEqual(sim.mapChances, [
    { map: 'Cache', chance: 86 },
    { map: 'Ancient', chance: 79 },
    { map: 'Mirage', chance: 74 },
    { map: 'Nuke', chance: 34 },
    { map: 'Anubis', chance: 19 },
    { map: 'Dust2', chance: 5 },
    { map: 'Inferno', chance: 2 },
  ]);

  assert.deepEqual(d.pickAWinner, { team1: 'FORZE Reload', team2: 'Lir', pct1: 76.9, pct2: 23.1 });

  assert.deepEqual([d.team1.name, d.team2.name], ['FORZE Reload', 'Lir']);
  const [win, pick, ban] = d.mapStats!;
  assert.deepEqual([win.team1, win.team2, win.rows.length], ['FORZE Reload', 'Lir', 7]);
  assert.deepEqual(win.rows[0], { map: 'Cache', team1: { pct: 74, sample: 31 }, team2: { pct: 67, sample: 3 } });
  assert.deepEqual(win.rows[1], { map: 'Dust2', team1: { pct: 61, sample: 33 }, team2: { pct: null, sample: 0 } }, '"-" is null, "0 maps" is a real zero');
  assert.deepEqual(win.rows.map((r) => r.map), ['Cache', 'Dust2', 'Mirage', 'Inferno', 'Nuke', 'Ancient', 'Anubis']);
  // the hidden panels: the second figure is "possibilities", not maps
  assert.deepEqual(pick.metric === 'pick' && pick.rows[0], { map: 'Cache', team1: { pct: 57, sample: 44 }, team2: { pct: 6, sample: 16 } });
  assert.deepEqual(pick.rows[1].team2, { pct: 0, sample: 0 });
  assert.equal(ban.metric, 'ban');
  assert.deepEqual(ban.rows[0], { map: 'Cache', team1: { pct: 2, sample: 66 }, team2: { pct: 32, sample: 31 } });
  assert.deepEqual(ban.rows[1].team2, { pct: 100, sample: 23 });

  assert.deepEqual(d.lineups.map((l) => l.players.map((p) => p.nick)), [
    ['YumsaN', 'HeCkBNk', 'KusMe', 'Lack1', 'interz'],
    ['bekker', 'Skejs', 'anber', 'sSen', 'Golle'],
  ]);
  assert.deepEqual(d.headToHead, []);
  assert.deepEqual(d.headToHeadSummary, { wins1: 0, overtimes: 0, wins2: 0 });
  assert.deepEqual([d.format, d.stage], ['Best of 3 (Online)', 'Swiss round 3 (teams with a 1-1 record)']);
});

test('REPLAY: finished BO3 Imperial vs PARIVISION 1-2 — three maps with scores and halves, per-map stats, header series score', (ctx) => {
  const cap = capture(ctx, 'match-done-2400605');
  if (!cap) {
    return;
  }
  const d = parse('match-done-2400605', cap.html);
  assert.deepEqual(
    d.maps.map((m) => [m.name, m.score1, m.score2, m.halves]),
    [
      ['Dust2', '13', '7', '(8:4;5:3)'],
      ['Cache', '7', '13', '(6:6;1:7)'],
      ['Inferno', '11', '13', '(7:5;4:8)'],
    ],
  );
  assert.ok(d.maps.every((m) => m.statsUrl.includes('/stats/matches/mapstatsid/')), 'every finished card links its stats');
  assert.deepEqual([d.seriesScore, d.live, d.scorebot, d.scorebotToken], ['1 : 2', false, null, null]);
  assert.deepEqual(
    d.statMaps.map((m) => m.name),
    ['All maps', 'Dust2', 'Cache', 'Inferno'],
  );
  assert.deepEqual(Object.keys(d.stats).sort(), ['245221', '245225', '245230', 'all'].sort(), 'one table set per map id of the stats links');
  for (const tables of Object.values(d.stats)) {
    assert.equal(tables.length, 6, 'two teams × both/T/CT');
    assert.ok(tables.every((t) => t.rows.length === 5));
  }
  assert.equal(d.maps[0].statsUrl.includes(d.statMaps[1].id), true, 'the stats link carries the map id');
  assert.deepEqual(d.vetoes.slice(0, 2), ['1. PARIVISION removed Nuke', '2. Imperial removed Ancient']);
  assert.equal(d.vetoes.length, 7);
  assert.deepEqual(d.lineups.map((l) => l.players.map((p) => p.nick)), [
    ['VINI', 'saadzin', 'noway', 'decenty', 'chelo'],
    ['zweih', 'Jame', 'xiELO', 'FL1T', 'HObbit'],
  ]);
  assert.equal(d.lineups[0].players[0].id, 12822);
  assert.equal(d.lineups[0].players[0].fullName, "Vinicius 'VINI' Figueiredo");
  assert.deepEqual([d.vetoSimulation, d.pickAWinner, d.mapStats], [undefined, undefined, undefined], 'not rendered on a finished page');
  assert.deepEqual(d.headToHead, []);
});

test('REPLAY: a 2-0 BO3 keeps its unplayed third map; a BO1 prints its map score in the header', (ctx) => {
  const twoZero = capture(ctx, 'match-done-2400604');
  const bo1 = capture(ctx, 'match-done-bo1-2400601');
  if (!twoZero || !bo1) {
    return;
  }
  const a = parse('match-done-2400604', twoZero.html);
  assert.deepEqual([a.seriesScore, a.maps.length], ['2 : 0', 3]);
  assert.deepEqual(
    a.maps.map((m) => [m.name, m.score1, m.score2, m.statsUrl === '']),
    [
      ['Dust2', '13', '11', false],
      ['Mirage', '13', '9', false],
      ['Ancient', '-', '-', true],
    ],
    'the decider was not played: "-" and no stats link',
  );
  assert.equal(a.headToHead!.length, 18);
  assert.deepEqual(a.headToHeadSummary, { wins1: 9, overtimes: 2, wins2: 9 });
  assert.deepEqual(a.headToHead!.slice(0, 2).map((r) => [r.mapOrFormat, r.score, r.winner]), [
    ['Nuke', '10 - 13', 2],
    ['Mirage', '5 - 13', 2],
  ]);
  // one row per MAP: 18 rows over 7 past series, the rows of a series sharing its link
  assert.equal(new Set(a.headToHead!.map((r) => r.url)).size, 7);
  assert.equal(a.headToHead![0].url, '/matches/2393333/fut-vs-astralis-blast-rivals-2026-season-1');
  assert.equal(a.headToHead![1].url, a.headToHead![0].url);
  assert.deepEqual(a.headToHead!.slice(2, 6).map((r) => [r.date, r.event, r.mapOrFormat, r.score, r.winner]), [
    ['12/4 26', 'PGL Bucharest 2026', 'Dust2', '13 - 3', 1],
    ['12/4 26', 'PGL Bucharest 2026', 'Nuke', '14 - 16', 2],
    ['12/4 26', 'PGL Bucharest 2026', 'Mirage', '13 - 5', 1],
    ['12/4 26', 'PGL Bucharest 2026', 'Ancient', '13 - 5', 1],
  ]);

  const b = parse('match-done-bo1-2400601', bo1.html);
  assert.deepEqual([b.format, b.maps.length, b.seriesScore], ['Best of 1 (LAN)', 1, '13 : 8']);
  assert.deepEqual(b.maps[0], { name: 'Inferno', score1: '13', score2: '8', halves: '(9:3;4:5)', statsUrl: '/stats/matches/mapstatsid/245215/the-mongolz-vs-flyquest' });
  assert.deepEqual(b.headToHead!.map((r) => r.winner), [1, 1, 1]);
  assert.deepEqual(b.headToHeadSummary, { wins1: 3, overtimes: 0, wins2: 0 });
});

test('REPLAY: BO5 grand finals 3-0 and 2-3 — five maps, the unplayed ones without a score, overtime halves, a stats table per played map', (ctx) => {
  const swept = capture(ctx, 'match-done-bo5-2398757');
  const full = capture(ctx, 'match-done-bo5-2400549');
  if (!swept || !full) {
    return;
  }
  const a = parse('match-done-bo5-2398757', swept.html);
  assert.deepEqual([a.format, a.stage, a.seriesScore, a.live], ['Best of 5 (LAN)', 'Grand final', '3 : 0', false]);
  assert.deepEqual(
    a.maps.map((m) => [m.name, m.score1, m.score2, m.halves]),
    [
      ['Cache', '13', '8', '(7:5;6:3)'],
      ['Inferno', '13', '7', '(9:3;4:4)'],
      // an overtime map prints its extra halves as a third group
      ['Dust2', '16', '12', '(7:5;5:7)(4:0)'],
      // the two maps a 3-0 never reaches stay on the page as cards without a score
      ['Mirage', '-', '-', ''],
      ['Nuke', '-', '-', ''],
    ],
  );
  assert.deepEqual(a.maps.map((m) => m.statsUrl === ''), [false, false, false, true, true], 'only the played maps link their stats');
  assert.deepEqual(
    a.statMaps.map((m) => [m.id, m.name]),
    [
      ['all', 'All maps'],
      ['241448', 'Cache'],
      ['241452', 'Inferno'],
      ['241462', 'Dust2'],
    ],
  );
  for (const tables of Object.values(a.stats)) {
    assert.equal(tables.length, 6, 'two teams × both/T/CT');
    assert.ok(tables.every((t) => t.rows.length === 5));
  }
  assert.deepEqual(a.vetoes, ['1. Vitality removed Ancient', '2. MOUZ removed Anubis', '3. Vitality picked Cache', '4. MOUZ picked Inferno', '5. Vitality picked Dust2', '6. MOUZ picked Mirage', '7. Nuke was left over']);
  // wins + wins = maps listed: 28 + 12
  assert.deepEqual([a.headToHead!.length, a.headToHeadSummary], [40, { wins1: 28, overtimes: 2, wins2: 12 }]);
  assert.deepEqual([a.scorebot, a.scorebotToken, a.vetoSimulation, a.pickAWinner, a.mapStats], [null, null, undefined, undefined, undefined]);

  const b = parse('match-done-bo5-2400549', full.html);
  assert.deepEqual([b.seriesScore, b.maps.length, Object.keys(b.stats).length], ['2 : 3', 5, 6], 'all five maps played: five table sets plus "all"');
  assert.deepEqual(
    b.maps.map((m) => [m.name, m.score1, m.score2, m.halves]),
    [
      ['Dust2', '16', '12', '(6:6;6:6)(4:0)'],
      ['Anubis', '11', '13', '(7:5;4:8)'],
      ['Cache', '13', '8', '(8:4;5:4)'],
      ['Inferno', '6', '13', '(4:8;2:5)'],
      ['Ancient', '11', '13', '(8:4;3:9)'],
    ],
  );
  assert.ok(b.maps.every((m) => /\/stats\/matches\/mapstatsid\/\d+\//.test(m.statsUrl)), 'every map links its stats');
  assert.deepEqual(b.headToHead!.map((r) => [r.mapOrFormat, r.score, r.winner]), [['Inferno', '19 - 16', 1]]);
  assert.deepEqual(b.headToHeadSummary, { wins1: 1, overtimes: 1, wins2: 0 });
});

test('REPLAY: live BO3s on their first and on their third map — the current map at half-time, the finished maps with their stats', (ctx) => {
  const first = capture(ctx, 'match-live3-2400703');
  const third = capture(ctx, 'match-live3-2400819');
  if (!first || !third) {
    return;
  }
  const a = parse('match-live3-2400703', first.html);
  assert.deepEqual([a.live, a.seriesScore, a.format, a.stage], [true, '', 'Best of 3 (LAN)', "Group A winners' match"]);
  assert.deepEqual(
    a.maps.map((m) => [m.name, m.score1, m.score2, m.halves]),
    [
      // half-time of the first map: the second half prints "-:-" until it begins
      ['Inferno', '6', '6', '(6:6;-:-)'],
      ['Anubis', '-', '-', ''],
      ['Ancient', '-', '-', ''],
    ],
  );
  assert.deepEqual([a.statMaps, a.stats], [[], {}], 'nothing is finished yet: no stats table at all');
  assert.deepEqual([a.scorebot!.id, a.scorebot!.team1Id, a.scorebot!.team2Id, a.scorebot!.liveMap], [2400703, 4991, 12474, 'de_inferno']);
  assert.equal(Object.keys(a.scorebot!.playerPictures).length, 10);
  assert.equal(typeof a.scorebotToken, 'string');
  assert.deepEqual([a.vetoSimulation!.startChance, a.vetoSimulation!.alternatives.length, a.mapStats!.length], [[21, 79], 2, 3]);
  assert.deepEqual([a.headToHead!.length, a.headToHeadSummary], [7, { wins1: 3, overtimes: 2, wins2: 4 }]);

  const b = parse('match-live3-2400819', third.html);
  assert.deepEqual(
    b.maps.map((m) => [m.name, m.score1, m.score2, m.halves, m.statsUrl === '']),
    [
      ['Dust2', '13', '10', '(8:4;5:6)', false],
      ['Mirage', '5', '13', '(4:8;1:5)', false],
      // the live map is at half-time: no stats link while it runs
      ['Ancient', '4', '8', '(4:8;-:-)', true],
    ],
  );
  assert.deepEqual(b.statMaps.map((m) => m.name), ['All maps', 'Dust2', 'Mirage']);
  assert.deepEqual([b.scorebot!.liveMap, b.seriesScore, b.headToHeadSummary], ['de_ancient', '', { wins1: 2, overtimes: 1, wins2: 0 }]);
});

test('REPLAY: live pages — scoreboard block, token, live map, photos; simulated cards present in the DOM but not in maps', (ctx) => {
  const live2 = capture(ctx, 'match-live2-2400898');
  const withSim = capture(ctx, 'match-live-2400670');
  const tbd = capture(ctx, 'match-tbd-2400796');
  if (!live2 || !withSim || !tbd) {
    return;
  }
  const d = parse('match-live2-2400898', live2.html);
  assert.deepEqual([d.live, d.id], [true, 2400898]);
  assert.deepEqual([d.team1, d.team2], [{ id: 14164, name: 'El macaron' }, { id: 13386, name: 'DesperateGirls' }]);
  assert.deepEqual(
    d.maps.map((m) => [m.name, m.score1, m.score2, m.halves]),
    [
      ['Ancient', '16', '13', '(5:7;7:5)(4:1)'],
      ['Cache', '-', '-', ''],
      ['Mirage', '-', '-', ''],
    ],
    'an overtime map prints three groups of halves',
  );
  assert.equal(d.maps[1].statsUrl, '', 'an unplayed card links no stats');
  assert.equal(d.seriesScore, '', 'a live header prints no series score');
  assert.deepEqual(d.vetoes.slice(0, 3), ['1. El macaron removed Nuke', '2. DesperateGirls removed Inferno', '3. El macaron picked Ancient']);
  assert.equal(d.scorebot!.id, 2400898);
  assert.deepEqual([d.scorebot!.team1Id, d.scorebot!.team2Id, d.scorebot!.liveMap], [14164, 13386, 'de_cache']);
  assert.equal(typeof d.scorebotToken, 'string');
  assert.ok(d.scorebotToken!.length > 20);
  assert.ok(d.scorebot!.playerPictures.jammie.startsWith('https://img-cdn.hltv.org/playerbodyshot/'), 'photos are keyed by lower-case nick');
  assert.equal(Object.keys(d.scorebot!.playerPictures).length, 10);
  assert.equal(d.vetoSimulation, undefined, 'this page carries no simulation block');
  assert.deepEqual([d.mapStats!.length, d.headToHead, d.headToHeadSummary], [3, [], { wins1: 0, overtimes: 0, wins2: 0 }]);

  // six live pages carry the sponsored cards and box; the parser returns the real three maps and seven steps
  const s = parse('match-live-2400670', withSim.html);
  assert.equal(withSim.$('.mapholder').length, 9);
  assert.equal(s.maps.length, 3);
  assert.deepEqual(
    s.maps.map((m) => m.name),
    ['Ancient', 'Nuke', 'Cache'],
  );
  assert.equal(s.vetoes.length, 7);
  // real steps: "<team> removed|picked <map>" or "<map> was left over" — never a percentage
  assert.ok(s.vetoes.every((v) => /^\d+\. .+ (removed|picked) .+$/.test(v) || /^\d+\. .+ was left over$/.test(v)), 'real steps read "removed"/"picked"/"was left over", simulated ones "removes"/"picks" + %');
  assert.deepEqual(s.vetoes.slice(0, 2), ['1. Drama removed Anubis', '2. Nordic Partners removed Inferno'], 'the veto the page prints, in its order');
  assert.equal(s.vetoes[6], '7. Cache was left over');
  assert.deepEqual(s.vetoSimulation!.startChance, [47, 53]);
  assert.equal(s.vetoSimulation!.alternatives[0].steps[0].text, '1. Nordic Partners removes Inferno');
  assert.equal(s.vetoSimulation!.alternatives[0].steps[0].chance, 61);
  assert.deepEqual(s.vetoSimulation!.mapChances.slice(0, 2), [
    { map: 'Cache', chance: 66 },
    { map: 'Mirage', chance: 60 },
  ]);
  assert.equal(s.scorebot!.liveMap, 'de_nuke');
  assert.equal(s.pickAWinner, undefined, 'no poll on a live page');

  // teams TBD: no names in the DOM, no scoreboard, five TBA cards, no sections
  const t = parse('match-tbd-2400796', tbd.html);
  assert.deepEqual([t.team1, t.team2], [{ id: null, name: '' }, { id: null, name: '' }]);
  assert.deepEqual(
    t.maps.map((m) => m.name),
    ['TBA', 'TBA', 'TBA', 'TBA', 'TBA'],
  );
  assert.deepEqual([t.live, t.scorebot, t.scorebotToken, t.vetoes, t.lineups, t.pastMatches, t.seriesScore], [false, null, null, [], [], [], '']);
  assert.deepEqual([t.vetoSimulation, t.pickAWinner, t.mapStats, t.headToHead, t.headToHeadSummary], [undefined, undefined, undefined, undefined, undefined]);
  assert.deepEqual([t.format, t.stage, t.event.name], ['Best of 5 (LAN)', 'Grand final', 'PGL Major Singapore 2026']);
});

// ---- SYNTHETIC: a miniature page with every shape the fixes depend on ----

const SYNTHETIC_PAGE = `
<div class="standard-box teamsBoxDropdown smartphone-only">
  <a href="/team/9001/synthetic-a" class="dropdownTeam team1 text-ellipsis"><div class="teamName">Synthetic A</div></a>
  <a href="/team/9002/synthetic-b" class="dropdownTeam team2 text-ellipsis"><div class="teamName">Synthetic B</div></a>
</div>
<div class="standard-box teamsBox">
  <div class="team"><div class="team1-gradient"><a href="/team/9001/synthetic-a"><div class="teamName">Synthetic A</div></a><div class="lost">0</div></div></div>
  <div class="timeAndEvent"><div class="time" data-unix="1700000000000">12:00</div><div class="event"><a href="/events/55/synthetic-cup">SYNTHETIC Cup</a></div></div>
  <div class="team"><div class="team2-gradient"><a href="/team/9002/synthetic-b"><div class="teamName">Synthetic B</div></a><div class="won">1</div></div></div>
</div>
<div class="maps-headline"><span class="headline">Maps</span><label><input type="checkbox" id="simulated-veto-toggle" checked>Simulated</label></div>
<div class="col-6 col-7-small">
  <div class="veto-box simulated-veto simulated-veto-only"><div class="padding">
    <div class="simulated-veto-title"><span>Veto simulation</span></div>
    <div class="simulated-veto-tabs">
      <label class="simulated-veto-tab simulated-veto-tab--0"><img alt="Synthetic B" title="Synthetic B">starts · 40%</label>
      <label class="simulated-veto-tab simulated-veto-tab--1"><img alt="Synthetic A" title="Synthetic A">starts · 60%</label>
    </div>
    <div class="simulated-veto-alt simulated-veto-alt--0">
      <div class="mapholder simulated-map standard-box"><div class="mapname">Cache - 85%</div></div>
      <div class="simulated-veto-step"><span>1. <span class="simulated-veto-team-name">Synthetic B</span> removes Inferno</span><span class="simulated-veto-step-chance">70%</span></div>
      <div class="simulated-veto-step"><span>7. Ancient is left over</span><span class="simulated-veto-step-chance"></span></div>
      <div class="simulated-veto-maps-line">Cache, Mirage and Ancient played in <b>12%</b> of simulations</div>
    </div>
    <div class="simulated-veto-alt simulated-veto-alt--1">
      <div class="simulated-veto-step"><span>1. <span class="simulated-veto-team-name">Synthetic A</span> removes Nuke</span><span class="simulated-veto-step-chance">90%</span></div>
      <div class="simulated-veto-maps-line">Mirage, Cache and Ancient played in 11% of simulations</div>
    </div>
    <details class="simulated-veto-chances"><div class="simulated-veto-chances-list">
      <div class="simulated-veto-step"><span>Cache</span><span class="simulated-veto-step-chance">80%</span></div>
      <div class="simulated-veto-step"><span>Nuke</span><span class="simulated-veto-step-chance">-</span></div>
    </div></details>
  </div></div>
  <div class="flexbox-column real-veto-only">
    <div class="mapholder"><div class="played"><div class="mapname">Mirage</div></div>
      <div class="results played"><div class="results-left lost"><div class="results-team-score">9</div></div><div class="results-center"><a class="results-stats" href="/stats/matches/mapstatsid/7001/a-vs-b">STATS</a><div class="results-center-half-score"><span>(</span><span>4</span>:<span>8</span>;<span> </span><span>5</span>:<span>5</span><span>)</span></div></div><span class="results-right won"><div class="results-team-score">13</div></span></div></div>
    <div class="mapholder"><div class="optional"><div class="mapname">Ancient</div></div><div class="results optional"><div class="results-left"><div class="results-team-score">-</div></div><span class="results-right"><div class="results-team-score">-</div></span></div></div>
  </div>
</div>
<div class="standard-box veto-box real-veto-only"><div class="padding"><div>1. Synthetic A removed Nuke</div><div>2. Synthetic B picked Mirage</div></div></div>
<div class="standard-box veto-box"><div class="padding preformatted-text">Best of 3 (Online)  * Synthetic round</div></div>
<div class="pick-a-winner-wrapper"><span class="headline">Pick a winner</span>
  <div class="pick-a-winner-team-name">Synthetic A</div><div class="pick-a-winner-team-name">Synthetic B</div>
  <div class="pick-a-winner-team-percentage team-1">33.3%</div><div class="pick-a-winner-team-percentage team-2">66.7%</div>
</div>
<div class="map-stats-infobox">
  <div class="map-stats-infobox-legend legend-1">Synthetic A</div><div class="map-stats-infobox-legend legend-2">Synthetic B</div>
  <div map-stats-infobox="wins"><div class="map-stats-infobox-maps" data-mapname="mirage">
    <div class="map-stats-infobox-stats"><div class="map-stats-infobox-winpercentage"><a>55%</a></div><div class="map-stats-infobox-maps-played">20 maps</div></div>
    <div class="map-stats-infobox-mapname-holder"><div class="mapname">Mirage</div></div>
    <div class="map-stats-infobox-stats team2"><div class="map-stats-infobox-winpercentage"><a>-</a></div><div class="map-stats-infobox-maps-played">0 maps</div></div>
  </div></div>
  <div class="hidden" map-stats-infobox="picks"><div class="map-stats-infobox-maps" data-mapname="mirage">
    <div class="map-stats-infobox-stats"><div class="map-stats-infobox-winpercentage"><a>10%</a></div><div class="map-stats-infobox-maps-played"><div title="% of 5 possibilities to pick Mirage">5 possibilities</div></div></div>
    <div class="map-stats-infobox-mapname-holder"><div class="mapname">Mirage</div></div>
    <div class="map-stats-infobox-stats team2"><div class="map-stats-infobox-winpercentage"><a>0%</a></div><div class="map-stats-infobox-maps-played">0 possibilities</div></div>
  </div></div>
</div>
<div id="lineups" class="lineups">
  <div class="lineup standard-box"><div class="box-headline"><a class="text-ellipsis" href="/team/9001/synthetic-a">Synthetic A</a></div>
    <div class="players"><table><tbody>
      <tr><td class="player player-image"><div class="player-compare" data-player-id="501"><img class="player-photo" title="Ann 'alpha' Example" alt="Ann 'alpha' Example"></div></td>
          <td class="player player-image"><a href="/player/502/beta"><img class="player-photo" title="Bea 'beta' Example"></a></td></tr>
      <tr><td class="player"><div class="player-compare flagAlign" data-player-id="501"><img class="flag" title="Countryland"><div class="text-ellipsis">alpha</div></div></td>
          <td class="player"><a href="/player/502/beta"><div class="flagAlign" data-player-id="502"><img class="flag" title="Otherland"><div class="text-ellipsis">beta</div></div></a></td></tr>
    </tbody></table></div></div>
</div>
<span class="headline">Head to head</span>
<div class="head-to-head"><div class="standard-box"><div class="flexbox team1"><a class="teamName">Synthetic A</a></div>
  <div><div class="bold">2</div><div class="description">Wins</div></div><div><div class="bold">1</div><div class="description">Overtimes</div></div><div><div class="bold">3</div><div class="description">Wins</div></div>
  <div class="flexbox team2"><a class="teamName">Synthetic B</a></div></div>
<div class="head-to-head-listing"><table class="table"><tbody>
  <tr><td class="date"><a href="/matches/7001/a-vs-b"><span data-unix="1690000000000">22/7 23</span></a></td><td class="team1 winner">Synthetic A</td><td class="team2">Synthetic B</td><td class="event"><a href="/events/55/x">SYNTHETIC Cup</a></td><td class="map bold"><div class="dynamic-map-name-short">mrg</div><div class="dynamic-map-name-full">Mirage</div></td><td class="result"><span class="won">13</span> - <span class="lost">9</span></td></tr>
  <tr><td class="date"><a href="/matches/7001/a-vs-b"><span data-unix="1690000000000">22/7 23</span></a></td><td class="team1">Synthetic A</td><td class="team2 winner">Synthetic B</td><td class="event"><a href="/events/55/x">SYNTHETIC Cup</a></td><td class="map bold"><div class="dynamic-map-name-full">Ancient</div></td><td class="result"><span class="lost">10</span> - <span class="won">13</span></td></tr>
</tbody></table></div>
<div id="scoreboardElement" class="live-map-de_mirage" data-scorebot-url="https://scorebot-lb.hltv.org" data-scorebot-id="4242" data-team1-id="9001" data-team2-id="9002" data-scorebot-token="synthetic-token" data-player-pictures="{&quot;alpha&quot;:&quot;https://img.example/a.png&quot;}"></div>
`;

test('SYNTHETIC page: simulated cards and steps stay out of maps/vetoes; lineups join photo and name rows; every section is read', () => {
  const d = parseMatchPage(SYNTHETIC_PAGE, 'https://www.hltv.org/matches/4242/synthetic-a-vs-synthetic-b');
  assert.deepEqual(
    d.maps.map((m) => [m.name, m.score1, m.score2, m.halves, m.statsUrl]),
    [
      ['Mirage', '9', '13', '(4:8;5:5)', '/stats/matches/mapstatsid/7001/a-vs-b'],
      ['Ancient', '-', '-', '', ''],
    ],
    'the simulated "Cache - 85%" card is not a map of the match',
  );
  assert.deepEqual(d.vetoes, ['1. Synthetic A removed Nuke', '2. Synthetic B picked Mirage'], 'simulated steps (with %) are not the veto');
  assert.deepEqual([d.seriesScore, d.live, d.format, d.stage, d.startTime, d.event], ['0 : 1', true, 'Best of 3 (Online)', 'Synthetic round', 1700000000000, { id: 55, name: 'SYNTHETIC Cup' }]);
  assert.deepEqual(d.team1, { id: 9001, name: 'Synthetic A' });
  assert.deepEqual([d.scorebot!.id, d.scorebot!.team1Id, d.scorebot!.team2Id, d.scorebot!.liveMap, d.scorebotToken], [4242, 9001, 9002, 'de_mirage', 'synthetic-token']);
  assert.deepEqual(d.scorebot!.playerPictures, { alpha: 'https://img.example/a.png' }, '&quot;-encoded JSON attribute');

  assert.deepEqual(d.vetoSimulation, {
    startChance: [60, 40], // tab --0 is team B, tab --1 is team A
    alternatives: [
      {
        team: 2,
        steps: [
          { text: '1. Synthetic B removes Inferno', chance: 70 },
          { text: '7. Ancient is left over', chance: null },
        ],
        mapsLine: 'Cache, Mirage and Ancient played in 12% of simulations',
      },
      { team: 1, steps: [{ text: '1. Synthetic A removes Nuke', chance: 90 }], mapsLine: 'Mirage, Cache and Ancient played in 11% of simulations' },
    ],
    mapChances: [
      { map: 'Cache', chance: 80 },
      { map: 'Nuke', chance: null },
    ],
  });
  assert.deepEqual(d.pickAWinner, { team1: 'Synthetic A', team2: 'Synthetic B', pct1: 33.3, pct2: 66.7 });
  assert.deepEqual(d.mapStats, [
    { team1: 'Synthetic A', team2: 'Synthetic B', metric: 'win', rows: [{ map: 'Mirage', team1: { pct: 55, sample: 20 }, team2: { pct: null, sample: 0 } }] },
    { team1: 'Synthetic A', team2: 'Synthetic B', metric: 'pick', rows: [{ map: 'Mirage', team1: { pct: 10, sample: 5 }, team2: { pct: 0, sample: 0 } }] },
  ], 'only the panels that exist');
  assert.deepEqual(d.lineups, [
    { team: 'Synthetic A', players: [
      { nick: 'alpha', fullName: "Ann 'alpha' Example", id: 501 },
      { nick: 'beta', fullName: "Bea 'beta' Example", id: 502 },
    ] },
  ], 'one entry per player — never the flags — full name from the photo row, id from data-player-id');
  assert.deepEqual(d.headToHeadSummary, { wins1: 2, overtimes: 1, wins2: 3 });
  assert.deepEqual(d.headToHead, [
    { date: '22/7 23', event: 'SYNTHETIC Cup', mapOrFormat: 'Mirage', score: '13 - 9', winner: 1, url: '/matches/7001/a-vs-b' },
    { date: '22/7 23', event: 'SYNTHETIC Cup', mapOrFormat: 'Ancient', score: '10 - 13', winner: 2, url: '/matches/7001/a-vs-b' },
  ]);
});

test('SYNTHETIC page: nothing to show — empty document, no sections, no token', () => {
  const d = parseMatchPage('<html><body></body></html>', 'https://www.hltv.org/matches/7/x-vs-y');
  assert.deepEqual([d.id, d.live, d.maps, d.vetoes, d.lineups, d.pastMatches], [7, false, [], [], [], []]);
  assert.deepEqual([d.scorebot, d.scorebotToken, d.seriesScore, d.startTime], [null, null, '', null]);
  assert.deepEqual([d.vetoSimulation, d.pickAWinner, d.mapStats, d.headToHead, d.headToHeadSummary], [undefined, undefined, undefined, undefined, undefined]);
  // a scoreboard element without token or pictures: null and {} instead of invented values
  const bare = parseMatchPage('<div id="scoreboardElement" data-scorebot-id="9" data-team1-id="1" data-team2-id="2"></div>', 'https://www.hltv.org/matches/9/x-vs-y');
  assert.deepEqual([bare.scorebot, bare.scorebotToken], [{ url: 'https://scorebot-lb.hltv.org', id: 9, team1Id: 1, team2Id: 2, liveMap: null, playerPictures: {} }, null]);
});
