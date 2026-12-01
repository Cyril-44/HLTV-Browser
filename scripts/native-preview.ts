/**
 * Dev-only: render the REAL native news page HTML to files for screenshot
 * inspection (dark + light VSCode variable sets), sharing the exact builder
 * the extension uses.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import * as api from '../src/hltv/api';
import { buildNativeNewsHtml } from '../src/detail/newsPage';
import { parseNewsArticle } from '../src/hltv/parse/news';
import { shellHtml } from '../src/detail/webviewCommon';
import { engine } from '../src/hltv/engine';
import { formatDateTime } from '../src/util/time';

const DARK_VARS = `:root{--vscode-editor-background:#1e1e1e;--vscode-foreground:#cccccc;--vscode-descriptionForeground:#9d9d9d;--vscode-panel-border:#3c3c3c;--vscode-list-hoverBackground:#2a2d2e;--vscode-textLink-foreground:#3794ff;--vscode-charts-green:#89d185;--vscode-errorForeground:#f48771;--vscode-editor-font-family:monospace}`;
const LIGHT_VARS = `:root{--vscode-editor-background:#ffffff;--vscode-foreground:#3b3b3b;--vscode-descriptionForeground:#717171;--vscode-panel-border:#cecece;--vscode-list-hoverBackground:#e8e8e8;--vscode-textLink-foreground:#006ab1;--vscode-charts-green:#388a34;--vscode-errorForeground:#e51400;--vscode-editor-font-family:monospace}`;
const CSS_CACHE = '/tmp/hltv-site.css';

async function main(): Promise<void> {
  const argIdx = process.argv.findIndex((a) => a.startsWith('/news/'));
  const url = argIdx >= 0 ? process.argv[argIdx] : '/news/45631/falcons-sweep-aurora-to-stay-flawless-at-epl';
  const htmlPath = process.argv.find((arg) => arg.startsWith('--html='))?.slice('--html='.length);
  const d = htmlPath ? parseNewsArticle(readFileSync(htmlPath, 'utf8'), url) : await api.getNewsDetail(url);
  if (!d.bodyHtml) {
    throw new Error('no article body in the preview source');
  }
  console.log('article: %s | bodyHtml=%dB | cssUrls=%d', d.title, d.bodyHtml.length, d.cssUrls.length);
  const cssPath = process.argv.find((arg) => arg.startsWith('--css='))?.slice('--css='.length);
  const cachedCss = existsSync(CSS_CACHE) ? readFileSync(CSS_CACHE, 'utf8') : '';
  const css = cssPath ? readFileSync(cssPath, 'utf8') : cachedCss || await api.getSiteCss(d.cssUrls);
  if (!cssPath && !cachedCss) {
    writeFileSync(CSS_CACHE, css);
  }
  console.log('css: %dB', css.length);
  const metaLine = [d.author, d.date ? formatDateTime(d.date) : ''].filter(Boolean).join(' · ');

  for (const [name, themeClass, vars] of [
    ['dark', 'night-theme', DARK_VARS],
    ['light', 'day-theme', LIGHT_VARS],
  ] as const) {
    const body = buildNativeNewsHtml(d.title, metaLine, d, css, themeClass, vars);
    const html = shellHtml(`${d.title} | preview`, body + '<script>function vsApi(){return null}</script>', 'https://preview.invalid', url, themeClass);
    writeFileSync(`/tmp/preview-${name}.html`, html);
    console.log(`wrote /tmp/preview-${name}.html (${html.length}B)`);
  }
  await engine.dispose();
}

void main().then(() => process.exit(0)).catch((e) => {
  console.error(String(e).split('\n')[0]);
  process.exit(1);
});
