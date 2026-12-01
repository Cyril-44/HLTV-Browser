import * as cheerio from 'cheerio';
import { CheerioAPI } from 'cheerio';
import { NewsItem, NewsDetail, NewsComment } from '../types';
import { stylesheetUrls } from './stylesheets';

export function parseNewsList(html: string): NewsItem[] {
  const $ = cheerio.load(html);
  const items: NewsItem[] = [];
  const seen = new Set<string>();
  for (const a of $('a.newsline.article')) {
    const $a = $(a);
    const href = $a.attr('href') ?? '';
    if (!/^\/news\/\d+\//.test(href) || seen.has(href)) {
      continue;
    }
    seen.add(href);
    const tcs = $a.find('.newstc div').map((_, d) => $(d).text().trim()).get();
    items.push({
      id: href,
      url: href,
      // the featured (picture) row keeps its headline in its own element
      title: $a.find('.newstext, .featured-newstext').first().text().replace(/\s+/g, ' ').trim(),
      timeText: $a.find('.newsrecent').first().text().trim(),
      comments: tcs.filter((t) => t.toLowerCase().includes('comment'))[0] ?? tcs[tcs.length - 1] ?? '',
    });
  }
  return items;
}

/**
 * Pure passthrough article extraction: headline metadata + the sanitized
 * original body markup. No structured text-block parsing — the page renders
 * with HLTV's own CSS (see detail/newsPage.ts).
 */
export function parseNewsArticle(html: string, url: string): NewsDetail {
  const $ = cheerio.load(html);
  const article = $('article.newsitem').first();

  // Standard articles name their headline ".headline" and date their post in
  // ".date"; live blogs (a stream of ".fragment" entries) use a bare <h1> and
  // their own date element.
  const dateEl = article.find('.date[data-unix], .news-with-frag-date[data-unix]').first();
  const comments: NewsComment[] = [];
  const forum = $('.news-comments-wrapper .forum').first();
  if (forum.length) {
    collectComments($, forum, 0, comments);
  }

  return {
    url,
    title: article.find('.headline, h1').first().text().replace(/\s+/g, ' ').trim(),
    author: byline($, article as unknown as cheerio.Cheerio<never>),
    date: dateEl.attr('data-unix') ? Number(dateEl.attr('data-unix')) : null,
    intro: article.find('.headertext, .summary-header').first().text().replace(/\s+/g, ' ').trim(),
    bodyHtml: sanitizeNativeBody($, article as unknown as cheerio.Cheerio<never>),
    cssUrls: stylesheetUrls($),
    comments,
  };
}

/** Standard articles carry one byline; a live blog has none and names its
 *  authors under the fragments instead (in order of appearance). */
function byline($: CheerioAPI, article: cheerio.Cheerio<never>): string {
  const author = article.find('.authorName').first().text().replace(/\s+/g, ' ').trim();
  if (author) {
    return author;
  }
  const names: string[] = [];
  for (const a of article.find('.fragment-author').toArray()) {
    const name = $(a).text().replace(/^By\s+/i, '').trim();
    if (name && !names.includes(name)) {
      names.push(name);
    }
  }
  return names.join(', ');
}

/**
 * Sanitize the article DOM for webview passthrough:
 * - drop scripts/styles/ads/tooltips, the boxes only the site's JS fills and
 *   the inline styles
 * - images → empty opt-in slots keeping the original element's classes (site
 *   CSS positions flag watermarks etc. via those classes) and its alt text;
 *   src absolutized because the webview cannot resolve `/img/…`
 * - iframes → opt-in embed slots named after their provider
 * - links → tagged for in-editor routing
 */
function sanitizeNativeBody($: CheerioAPI, article: cheerio.Cheerio<never>): string {
  // `.newsdsl` is the article content subtree (headline/author chrome around
  // it is replaced by our own h1/meta line).
  const src = article.find('.newsdsl').first();
  if (!src.length) {
    return '';
  }
  const root = $('<div></div>').append(src.html() ?? '');
  // scripts, styles, ads, mobile-only navigation, hover cards, and whatever
  // only the site's JS brings to life: the live blog's tweet placeholders
  // (an empty box with a 320px reserve), its per-fragment control bar (share,
  // last comment, show comments) and its "load more" buttons — without those
  // every fragment shows, so the hidden ones are un-hidden below.
  root
    .find(
      'script, style, ins, .tooltip-con, [data-ddzyhtbikk], .BZ4Bl4KkTN, .centered-placement, .embedded-tweet, [data-embed-tweet], .fragment-additional-info, .fragments-overview-button-wrapper, .fragments-overview-wrapper, .fragments-read-more-wrapper',
    )
    .remove();
  root.find('.fragment.hidden').removeClass('hidden');
  // a live blog keeps its summary line outside .newsdsl: it is the article's
  // intro, so it leads the text column the way .headertext does on a standard post
  const summary = article.find('.summary-header').first();
  if (summary.length && !summary.closest('.newsdsl').length) {
    const lead = $('<p class="headertext"></p>').text(summary.text().replace(/\s+/g, ' ').trim());
    root.children('.newstext-con').first().prepend(lead);
  }
  // media opt-in: images → empty opt-in slots. NO placeholder text: hidden
  // images must be invisible, and the site's own CSS (which positions e.g.
  // the flag watermarks via the original classes) keeps applying to the slot.
  // A <picture> is only a source list around its one <img>: the slot takes
  // the wrapper's place (a block inside an inline box has no reliable width).
  root.find('img').each((_, img) => {
    const $img = $(img);
    const srcUrl = mediaUrl($img.attr('src') ?? '');
    const picture = $img.parent('picture');
    if (!srcUrl) {
      (picture.length ? picture : $img).remove();
      return;
    }
    const keptClass = ($img.attr('class') ?? '').replace(/["'<>]/g, '');
    const slot = $(
      `<span class="media-slot ${keptClass}" data-kind="image" data-src="${attrValue(srcUrl)}" data-alt="${attrValue($img.attr('alt') ?? '')}"></span>`,
    );
    (picture.length ? picture : $img).replaceWith(slot);
  });
  // iframes (YouTube/Twitch/Spotify…) → opt-in embeds
  root.find('iframe').each((_, frame) => {
    const $f = $(frame);
    const srcUrl = mediaUrl($f.attr('src') ?? '');
    if (!srcUrl) {
      $f.remove();
      return;
    }
    const slot = $(
      `<span class="media-slot" data-kind="embed" data-src="${attrValue(srcUrl)}" data-provider="${embedProvider(srcUrl)}"></span>`,
    );
    $f.replaceWith(slot);
  });
  // tag links for delegated routing; drop inline styles (page-chrome leftovers)
  root.find('a').each((_, a) => {
    $(a).addClass('natlink').removeAttr('style target');
  });
  root.find('[style]').removeAttr('style');
  return root.html() ?? '';
}

/** A text as the value of a double-quoted attribute (cheerio decodes entities when it reads one). */
function attrValue(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/**
 * A remote media url the page may ask for: site-relative paths are absolutized
 * (the webview has no hltv.org origin), anything that is not http(s) is
 * dropped — the page would create an <img> or an <iframe> from it.
 */
function mediaUrl(raw: string): string {
  if (raw.startsWith('/')) {
    return `https://www.hltv.org${raw}`;
  }
  return /^https?:\/\//i.test(raw) ? raw : '';
}

/** Who serves an embed: the label shown on its opt-in slot. */
function embedProvider(url: string): string {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    const known: Record<string, string> = {
      'youtube.com': 'YouTube',
      'youtu.be': 'YouTube',
      'twitch.tv': 'Twitch',
      'open.spotify.com': 'Spotify',
    };
    for (const suffix of Object.keys(known)) {
      if (host === suffix || host.endsWith(`.${suffix}`)) {
        return known[suffix];
      }
    }
    return host || 'embed';
  } catch {
    return 'embed';
  }
}

/**
 * Today's comment DOM. Every post is a <div.post> whose box holds the top bar
 * (number, badges, fan of, flag, author), the text (.forum-middle) and the
 * bottom bar (time, + votes). The replies to a post FOLLOW it in a container:
 * a .children wrapper at the top level, one .threading block per parent
 * further down — replies to replies nest the same way (eight levels deep on a
 * busy thread).
 */
function collectComments($: CheerioAPI, container: cheerio.Cheerio<any>, depth: number, out: NewsComment[]): void {
  for (const el of container.children().toArray()) {
    const $el = $(el);
    if ($el.hasClass('post')) {
      const comment = readComment($el, depth);
      if (comment) {
        out.push(comment);
      }
    } else if ($el.hasClass('threading')) {
      collectComments($, $el, depth + 1, out);
    } else if ($el.hasClass('children')) {
      collectComments($, $el, depth, out);
    }
  }
}

/** One post, or null when it has no text (an image-only reply). */
function readComment($post: cheerio.Cheerio<any>, depth: number): NewsComment | null {
  // embedded cards (Pick'ems, gallery pictures) are not what the user wrote
  const $body = $post.find('.forum-middle').first().clone();
  $body.find('.forumPickemsCard, .forumgallerypicture').remove();
  const text = $body.text().replace(/\s+/g, ' ').trim();
  if (!text) {
    return null;
  }
  const $plus = $post.find('.plus-button').first();
  const votes = Number($plus.attr('data-plus-count'));
  const fan = $post.find('.fan-con .love').first();
  return {
    num: $post.find('.replyNum').first().text().replace('#', '').trim(),
    author: $post.find('.authorAnchor').first().text().replace(/\s+/g, ' ').trim(),
    fan: (fan.find('a').first().text() || (fan.attr('title') ?? '').replace(/^fan of\s+/i, '')).trim(),
    text,
    time: Number($post.find('.forum-bottombar .time').first().attr('data-unix')) || null,
    plus: votes > 0 ? String(votes) : '',
    depth,
  };
}
