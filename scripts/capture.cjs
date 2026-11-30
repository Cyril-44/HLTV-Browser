/**
 * Dev-only runner for scripts/capture.ts: bundles it with esbuild, preloads
 * the vscode stand-in (same one the test runner uses) and runs it.
 *
 *   npm run capture -- [--force] [name=url[|expand] ...] [css=name=url]
 *   npm run capture -- --css-only css/hltv-site.css=https://www.hltv.org/...
 */
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
require(path.join(ROOT, 'tests', 'helpers', 'vscode-stub.cjs'));
const esbuild = require(path.join(ROOT, 'node_modules', 'esbuild'));

(async () => {
  const outfile = path.join(__dirname, '.capture.build.cjs');
  await esbuild.build({
    entryPoints: [path.join(__dirname, 'capture.ts')],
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
