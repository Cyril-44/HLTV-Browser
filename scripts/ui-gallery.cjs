/**
 * Dev-only runner for scripts/ui-gallery.ts: bundles it with esbuild, preloads
 * the vscode stand-in (same one the test runner uses) and runs it.
 *
 *   node scripts/ui-gallery.cjs
 *
 * Prints one line per (theme, width) with the horizontal-overflow check and
 * the toolbar geometry, the contrast table per theme, and exits non-zero when
 * any in-page assertion fails. Screenshots land in /tmp/hltv-audit/ui/.
 */
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
require(path.join(ROOT, 'tests', 'helpers', 'vscode-stub.cjs'));
const esbuild = require(path.join(ROOT, 'node_modules', 'esbuild'));

(async () => {
  const outfile = path.join(__dirname, '.ui-gallery.build.cjs');
  await esbuild.build({
    entryPoints: [path.join(__dirname, 'ui-gallery.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    external: ['vscode', 'playwright-core'],
    logLevel: 'warning',
  });
  require(outfile);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
