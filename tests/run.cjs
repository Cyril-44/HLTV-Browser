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

async function main() {
  const filter = process.argv.slice(2);
  const files = walk(path.join(ROOT, 'tests')).filter((f) => !filter.length || filter.some((s) => f.includes(s)));
  if (!files.length) {
    console.log('no tests matched');
    return;
  }
  rmSync(BUILD, { recursive: true, force: true });
  mkdirSync(BUILD, { recursive: true });
  const built = [];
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
    built.push(outfile);
  }
  let status = 1;
  try {
    const res = spawnSync(
      process.execPath,
      // a test that never finishes must FAIL instead of blocking the whole suite
    // (render tests and mocked timers can hang while half-written)
    ['--require', path.join(__dirname, 'helpers', 'vscode-stub.cjs'), '--test', '--test-timeout=60000', ...built],
      { stdio: 'inherit', cwd: ROOT },
    );
    status = res.status ?? 1;
  } finally {
    rmSync(BUILD, { recursive: true, force: true });
  }
  process.exit(status);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
