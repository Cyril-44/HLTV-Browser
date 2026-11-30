#!/usr/bin/env node
/**
 * Acceptance run in a real VS Code (audit §8.4) — the launcher.
 *
 * Opens a real VS Code — a portable Linux build kept under
 * ~/.cache/hltv-acceptance (downloaded once, the version this was written
 * against; nothing is installed) — on a virtual X display, as an Extension
 * Development Host of this repository with its DevTools port open, and lets
 * scripts/acceptance/acceptance.ts (bundled into .test-build/acceptance/)
 * drive the extension against the live site: tree views, detail pages, both
 * themes, a narrow window, with Playwright measuring the webviews and taking
 * the captures. Nothing of the user's own VS Code, settings or desktop is
 * touched; the engine's browser window opens on the virtual display too.
 *
 *   node scripts/acceptance/run.cjs                      the run, unattended
 *     --keep          leave VS Code and its debug port open for playwright-cli attach
 *     --no-themes     the current theme only
 *     --attended     a Cloudflare check waits for a human (10 min) instead of giving up
 *     --chrome=google-chrome | <path>   the engine's browser (default: Chrome for Testing)
 *     --profile=<user-data-dir>          to seed the engine's browser profile from (default: the
 *                                        browser's default profile — a copy, so a Cloudflare check
 *                                        the user passed there carries over); --profile= seeds nothing
 *     --vscode=<dir>  the portable VS Code (default: newest under ~/.cache/hltv-acceptance)
 *
 * Output: /tmp/hltv-vscode-acceptance/<date>/ — run.log, report.json, shot-*.png.
 * Exit code 1 when the report lists a problem.
 */
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const CACHE = path.join(os.homedir(), '.cache', 'hltv-acceptance');
const BUILD = path.join(ROOT, '.test-build', 'acceptance');
const USER_DATA = path.join(CACHE, 'user-data');
const EXTENSION_ID = 'local.hltv-browser-vscode-extension';
const RUN_MS_MAX = 30 * 60_000;

const args = process.argv.slice(2);
const arg = (name, fallback = undefined) => {
  const hit = args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (hit === undefined) {
    return fallback;
  }
  return hit === `--${name}` ? true : hit.slice(name.length + 3);
};
const flag = (name) => args.includes(`--${name}`);

const log = (line) => console.log(`[acceptance-run] ${line}`);

/** The portable VS Code: the newest "vscode-*" directory that has the binary. */
function findVSCode() {
  const given = arg('vscode');
  if (given) {
    return path.resolve(given);
  }
  const dirs = fs
    .readdirSync(CACHE)
    .filter((name) => name.startsWith('vscode-'))
    .map((name) => path.join(CACHE, name))
    .filter((dir) => fs.existsSync(path.join(dir, 'code')));
  if (!dirs.length) {
    throw new Error(`no portable VS Code under ${CACHE}: unpack one there (a "vscode-<version>" directory with "code" in it), or pass --vscode=<dir>`);
  }
  return dirs.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
}

/** Chrome for Testing (the browser the engine prefers): the newest under ~/chrome. Else Google Chrome. */
function defaultChrome() {
  const base = path.join(os.homedir(), 'chrome');
  const versions = fs.existsSync(base) ? fs.readdirSync(base).filter((name) => name.startsWith('linux-')) : [];
  const newest = versions.sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
  const testing = newest ? path.join(base, newest, 'chrome-linux64', 'chrome') : null;
  if (testing && fs.existsSync(testing)) {
    return { binary: testing, flavor: 'chrome-for-testing', profile: path.join(os.homedir(), '.config', 'google-chrome-for-testing') };
  }
  const google = ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'].find((file) => fs.existsSync(file));
  if (google) {
    return { binary: google, flavor: 'google-chrome', profile: path.join(os.homedir(), '.config', 'google-chrome') };
  }
  throw new Error('no Chrome for Testing under ~/chrome and no Google Chrome: pass --chrome=<path>');
}

/** The engine names a profile directory after the browser (engine.ts, profileLabel). */
function profileLabel(flavor, executablePath) {
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(executablePath);
  return version ? `${flavor}-${version[1]}` : flavor;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function freeDisplay() {
  for (let n = 99; n < 200; n++) {
    if (!fs.existsSync(`/tmp/.X${n}-lock`)) {
      return n;
    }
  }
  throw new Error('no free X display number from :99 on');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const vscodeDir = findVSCode();
  const chrome = arg('chrome') ? { binary: path.resolve(arg('chrome')), flavor: 'configured', profile: path.join(os.homedir(), '.config', 'google-chrome') } : defaultChrome();
  if (!fs.existsSync(chrome.binary)) {
    throw new Error(`no browser at ${chrome.binary}`);
  }
  const out = path.join(os.tmpdir(), 'hltv-vscode-acceptance', new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(out, { recursive: true });
  const runLog = path.join(out, 'run.log');
  fs.writeFileSync(runLog, '');
  const flags = {
    out,
    port: await freePort(),
    playwright: path.join(ROOT, 'node_modules', 'playwright-core'),
    themes: !flag('no-themes'),
    keepOpen: flag('keep'),
    unattended: !flag('attended'),
    quick: flag('quick'),
  };

  // the extension as the development host will load it
  const compiled = spawnSync(process.execPath, [path.join(ROOT, 'esbuild.js')], { cwd: ROOT, stdio: 'inherit' });
  if (compiled.status !== 0) {
    throw new Error('the extension did not compile');
  }

  // the harness
  fs.mkdirSync(BUILD, { recursive: true });
  require(path.join(ROOT, 'node_modules', 'esbuild')).buildSync({
    entryPoints: [path.join(__dirname, 'acceptance.ts')],
    outfile: path.join(BUILD, 'acceptance.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    external: ['vscode', 'playwright-core'],
    logLevel: 'warning',
  });
  fs.writeFileSync(path.join(BUILD, 'acceptance.json'), JSON.stringify(flags));

  // the throwaway VS Code's settings and storage
  const userDir = path.join(USER_DATA, 'User');
  fs.mkdirSync(path.join(userDir, 'globalStorage', EXTENSION_ID), { recursive: true });
  fs.mkdirSync(path.join(CACHE, 'extensions'), { recursive: true });
  const settings = {
    'workbench.colorTheme': 'Default Dark Modern',
    'workbench.startupEditor': 'none',
    'workbench.tips.enabled': false,
    'telemetry.telemetryLevel': 'off',
    'update.mode': 'none',
    'extensions.autoCheckUpdates': false,
    'extensions.autoUpdate': false,
    'window.restoreWindows': 'none',
    // the profile carries a passed check: a windowed session from the start is the configuration measured to work
    'hltv.headless': false,
  };
  if (chrome.flavor === 'configured') {
    settings['hltv.browserPath'] = chrome.binary;
  }
  fs.writeFileSync(path.join(userDir, 'settings.json'), JSON.stringify(settings, null, 2));

  // the engine's storage starts empty — a first run — except for the browser profile
  const dev = path.join(userDir, 'globalStorage', EXTENSION_ID, 'dev');
  fs.rmSync(dev, { recursive: true, force: true });
  const seed = arg('profile', chrome.profile);
  let seeded = 'nothing';
  if (seed) {
    if (!fs.existsSync(seed)) {
      throw new Error(`no profile to seed from at ${seed}`);
    }
    const profileDir = path.join(dev, 'browser-profile', profileLabel(chrome.flavor, chrome.binary));
    fs.mkdirSync(profileDir, { recursive: true });
    // a copy, lock files left out: the default profile stays the user's, open or not
    const copy = spawnSync('sh', ['-c', `tar -C "$1" -cf - --exclude='Singleton*' . | tar -C "$2" -xf -`, 'sh', seed, profileDir], { stdio: 'inherit' });
    if (copy.status !== 0) {
      throw new Error(`could not copy ${seed} into the engine's profile`);
    }
    seeded = `a copy of ${seed}`;
  }
  log(`VS Code ${vscodeDir}`);
  log(`browser ${chrome.binary}; engine profile ${seeded}`);
  log(`output ${out}`);

  // the display, the host — each in a process group of its own, to be stopped as a whole
  const display = freeDisplay();
  const xvfb = spawn('Xvfb', [`:${display}`, '-screen', '0', '1920x1200x24', '-nolisten', 'tcp'], { detached: true, stdio: ['ignore', 'ignore', 'ignore'] });
  xvfb.unref();
  await sleep(1000);
  const hostLog = fs.openSync(path.join(out, 'vscode.log'), 'w');
  // no WAYLAND_DISPLAY: everything the host and the engine's browser open stays on the virtual display
  const { WAYLAND_DISPLAY: _wayland, ...env } = process.env;
  const host = spawn(
    path.join(vscodeDir, 'code'),
    [
      '--no-sandbox',
      '--disable-gpu',
      '--disable-telemetry',
      '--disable-updates',
      '--disable-workspace-trust',
      '--skip-release-notes',
      `--user-data-dir=${USER_DATA}`,
      `--extensions-dir=${path.join(CACHE, 'extensions')}`,
      `--remote-debugging-port=${flags.port}`,
      `--extensionDevelopmentPath=${ROOT}`,
      `--extensionTestsPath=${path.join(BUILD, 'acceptance.cjs')}`,
      '--new-window',
    ],
    { detached: true, stdio: ['ignore', hostLog, hostLog], env: { ...env, DISPLAY: `:${display}`, ELECTRON_OZONE_PLATFORM_HINT: 'x11' } },
  );
  host.unref();
  log(`debug port ${flags.port} (playwright-cli attach --cdp=http://127.0.0.1:${flags.port}); display :${display}, pid ${host.pid}`);

  const stop = () => {
    for (const pid of [host.pid, xvfb.pid]) {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        // already gone
      }
    }
  };
  process.on('exit', stop);
  process.on('SIGINT', () => process.exit(130));
  process.on('SIGTERM', () => process.exit(143));

  // the run, as it logs
  const started = Date.now();
  let printed = 0;
  for (;;) {
    await sleep(1000);
    const text = fs.existsSync(runLog) ? fs.readFileSync(runLog, 'utf8') : '';
    const lines = text.split('\n');
    for (; printed < lines.length - 1; printed++) {
      log(lines[printed]);
    }
    if (lines.length > 1 && /^(DONE|FATAL)/.test(lines[lines.length - 2].slice(25))) {
      break;
    }
    if (Date.now() - started > RUN_MS_MAX) {
      log(`no end of the run after ${RUN_MS_MAX / 60_000} minutes: stopping VS Code`);
      break;
    }
  }
  await sleep(1500);
  if (flags.keepOpen) {
    fs.writeFileSync(path.join(CACHE, 'session.json'), JSON.stringify({ port: flags.port, display, out }, null, 2));
    log(`VS Code stays open: playwright-cli attach --cdp=http://127.0.0.1:${flags.port} — stop it with: node scripts/acceptance/run.cjs --stop`);
    process.off('exit', stop);
    process.exit(0);
  }
  const reportFile = path.join(out, 'report.json');
  if (!fs.existsSync(reportFile)) {
    log(`no report: see ${runLog} and ${out}/vscode.log`);
    process.exit(1);
  }
  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  log(`${report.pages.length} pages, ${report.views.length} views, ${report.viewShots.length + report.pages.reduce((n, p) => n + p.shots.length, 0)} captures, ${report.problems.length} problem(s)`);
  for (const problem of report.problems) {
    log(`PROBLEM ${problem}`);
  }
  if (report.fatal) {
    log(`FATAL ${report.fatal}`);
  }
  process.exit(report.problems.length || report.fatal ? 1 : 0);
}

if (flag('stop')) {
  // --stop: the development host and display a --keep run left behind
  const sessionFile = path.join(CACHE, 'session.json');
  if (fs.existsSync(sessionFile)) {
    const { display } = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    spawnSync('pkill', ['-f', `user-data-dir=${USER_DATA}`]);
    spawnSync('pkill', ['-f', `Xvfb :${display} `]);
    fs.rmSync(sessionFile);
    log('stopped');
  }
  process.exit(0);
}

main().catch((e) => {
  log(String((e && e.stack) || e));
  process.exit(1);
});
