/**
 * Test runner: bundles every ".test.ts" file under tests/ with esbuild (the
 * sources use extensionless imports, which Node's type stripping cannot
 * resolve), preloads the vscode stand-in and runs them with the built-in test
 * runner.
 *
 *   npm test                     all tests
 *   node tests/run.cjs live      only tests whose path contains "live"
 *
 * Output goes to .test-build/<pid>/ (gitignored, removed afterwards);
 * failures print with source-mapped stack traces.
 *
 * The plain test files run in parallel. The files that drive a real browser
 * (tests/ui, *.replay.test.ts) run after them, one at a time: they are slow,
 * their timings are only meaningful on an otherwise idle machine, and the
 * timeouts they declare per test are the ones that apply.
 */
const { spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, readdirSync, rmSync, statSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
// per-process build dir: several agents/sessions may run the suite concurrently
const BUILD = path.join(ROOT, '.test-build', String(process.pid));
const esbuild = require(path.join(ROOT, 'node_modules', 'esbuild'));

function walk(dir, out = []) {
  if (!existsSync(dir)) {
    return out;
  }
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name !== 'helpers' && name !== 'fixtures' && !name.startsWith('.')) {
        walk(full, out);
      }
    } else if (name.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

/** A file that drives a real browser (tests/ui, the *.replay.test.ts files):
 *  slow, timing-sensitive, and limited per test by the timeouts it declares. */
const isBrowserTest = (file) => /[/\\]ui[/\\]|\.replay\.test\.ts$/.test(file);

async function main() {
  const filter = process.argv.slice(2);
  const files = walk(path.join(ROOT, 'tests')).filter((f) => !filter.length || filter.some((s) => f.includes(s)));
  if (!files.length) {
    console.log('no tests matched');
    return;
  }
  rmSync(BUILD, { recursive: true, force: true });
  mkdirSync(BUILD, { recursive: true });
  const plain = [];
  const browser = [];
  for (const file of files) {
    const rel = path.relative(path.join(ROOT, 'tests'), file).replace(/\\/g, '/').replace(/\.ts$/, '.cjs');
    const outfile = path.join(BUILD, rel);
    mkdirSync(path.dirname(outfile), { recursive: true });
    await esbuild.build({
      entryPoints: [file],
      outfile,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'es2022',
      sourcemap: 'inline',
      external: ['vscode', 'playwright-core'],
      logLevel: 'silent',
      // the tests import ../../src/…: keep their real line numbers in traces
      sourcesContent: false,
    });
    (isBrowserTest(file) ? browser : plain).push(outfile);
  }
  const run = (built, timeout, concurrency) =>
    spawnSync(
      process.execPath,
      [
        '--require', path.join(__dirname, 'helpers', 'vscode-stub.cjs'),
        '--test',
        // The runner's timeout limits a whole file as well as each test that
        // declares none of its own. For the plain files it is the safety net
        // (a test that never finishes must FAIL instead of blocking the whole
        // suite: render tests and mocked timers can hang while half-written).
        // For the browser files it is only a cap: their tests declare up to
        // 240 s each, and a 60 s limit per file cut them short under load.
        `--test-timeout=${timeout}`,
        ...(concurrency ? [`--test-concurrency=${concurrency}`] : []),
        ...built,
      ],
      { stdio: 'inherit', cwd: ROOT },
    );
  let status = 0;
  try {
    if (plain.length) {
      status = Math.max(status, run(plain, 60_000).status ?? 1);
    }
    if (browser.length) {
      // one at a time, with the machine to themselves: several Chrome instances
      // rendering in parallel slowed each other past any meaningful timing
      console.error(`# browser test files, one at a time: ${browser.map((f) => path.basename(f)).join(', ')}`);
      status = Math.max(status, run(browser, 30 * 60_000, 1).status ?? 1);
    }
  } finally {
    rmSync(BUILD, { recursive: true, force: true });
  }
  process.exit(status);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
