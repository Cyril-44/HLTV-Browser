import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { TtlCache } from './cache';
import { engine } from './engine';

export interface SiteStylesheets {
  css: string;
  complete: boolean;
  missing: string[];
}

const sheetCache = new TtlCache<string>();
const cascadeCache = new TtlCache<SiteStylesheets>();
let diskDir: string | null = null;

/** Versioned stylesheets can be reused across extension sessions. */
export function setCacheDir(dir: string | null): void {
  diskDir = dir;
}

export function clearStylesheetCache(): void {
  sheetCache.clear();
  cascadeCache.clear();
}

function readSheet(url: string): Promise<string> {
  return sheetCache.wrap(url, async () => {
    const dir = diskDir;
    const file = dir && path.join(dir, `${createHash('sha1').update(url).digest('hex')}.css`);
    const stored = file ? await fs.readFile(file, 'utf8').catch(() => '') : '';
    if (stored) {
      return stored;
    }
    const css = await engine.getText(url);
    if (!css) {
      throw new Error(`stylesheet not loaded: ${url}`);
    }
    if (dir && file) {
      await fs.mkdir(dir, { recursive: true }).catch(() => undefined);
      await fs.writeFile(file, css).catch(() => undefined);
    }
    return css;
  });
}

/** Read in cascade order. Retrying an incomplete cascade only fetches the missing sheets. */
export function getSiteStylesheets(urls: readonly string[]): Promise<SiteStylesheets> {
  return cascadeCache.wrap(JSON.stringify(urls), async () => {
    const css: string[] = [];
    const missing: string[] = [];
    for (const url of urls) {
      try {
        css.push(await readSheet(url));
      } catch {
        missing.push(url);
      }
    }
    return { css: css.join('\n'), complete: urls.length > 0 && missing.length === 0, missing };
  }, ({ complete }) => complete);
}

export async function getSiteCss(urls: readonly string[]): Promise<string> {
  const sheets = await getSiteStylesheets(urls);
  if (!sheets.complete) {
    throw new Error(sheets.css ? `stylesheet not loaded: ${sheets.missing.join(', ')}` : 'no stylesheet could be loaded');
  }
  return sheets.css;
}
