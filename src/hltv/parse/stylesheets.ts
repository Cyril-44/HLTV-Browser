import type { CheerioAPI } from 'cheerio';

/** Stylesheets in document order, with the site's relative URLs resolved. */
export function stylesheetUrls($: CheerioAPI): string[] {
  return $('link[rel="stylesheet"][href]').map((_, link) => {
    const href = $(link).attr('href')?.trim();
    if (href) {
      try {
        const url = new URL(href, 'https://www.hltv.org');
        if (url.protocol === 'https:' || url.protocol === 'http:') {
          return url.href;
        }
      } catch {
        // Malformed href.
      }
    }
    return undefined;
  }).get();
}
