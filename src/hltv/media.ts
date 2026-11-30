import { createHash } from 'node:crypto';
import { Dirent, mkdirSync, promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { engine, ImageFetchResult } from './engine';

/**
 * Media image proxy: webviews cannot load hltv images directly (Cloudflare
 * challenges requests without the site cookies), so the panel asks the host;
 * we fetch through the parked engine page, cache to disk (fetch once per
 * session, like every other cache) and hand back a local file path.
 *
 * Every webview shares ONE bounded queue: a page with fifty images cannot
 * monopolise the parked page (scorebot polling runs there too), and a slow or
 * dead URL stalls at most one of the download slots. The queue starts the
 * downloads in priority order from the moment they are made — a request keeps
 * its place while its disk lookup is still running.
 */
const MAX_CONCURRENT_DOWNLOADS = 4;
const DOWNLOAD_TIMEOUT_MS = 12_000;
const MAX_ATTEMPTS = 2;
const FAILURE_TTL_MS = 30_000;
const MEMORY_ENTRIES = 300;
const DISK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DISK_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_PRIORITY = 0;

const DISK_ENTRY_RE = /^[0-9a-f]{40}\.[a-z0-9]+$/;
/** Formats kept on disk; SVGs are handed out as data URIs and never written. */
const DISK_EXT_RE = /^(png|jpg|gif|webp|avif|bmp|ico|bin)$/;
const TMP_PREFIX = '.tmp-';
const TMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const MIME_EXT: Record<string, string | undefined> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
};

export type MediaFailure = 'unsupported' | 'timeout' | 'network' | 'http' | 'invalid';

export interface MediaResult {
  uri: string | null;
  failure?: MediaFailure;
  fromCache?: 'memory' | 'disk';
  attempts?: number;
}

export interface MediaLoadOptions {
  /** Lower runs first; what is on screen should be asked for before the rest of the page. */
  priority?: number;
  /** Aborting only detaches this caller; a download others still wait for continues. */
  signal?: AbortSignal;
  /** Skips the short failure memory (user-triggered retry). */
  bypassFailureCache?: boolean;
}

/** The download layer: the engine's parked-page fetch, or a fake in tests. */
export type MediaFetcher = (url: string, timeoutMs: number, signal?: AbortSignal) => Promise<ImageFetchResult>;

interface Stored {
  uri: string;
  /** Set when the uri is a cache file — those are re-checked on every use. */
  file?: string;
}

interface DiskEntry {
  file: string;
  mtimeMs: number;
}

interface Waiter {
  resolve: (r: MediaResult) => void;
  reject: (e: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** Where a request stands in the queue: lower priority number first, equal priorities in submission order. */
interface Place {
  priority: number;
  seq: number;
}

/** One download, shared by every caller interested in its url. */
class Job implements Place {
  public state: 'queued' | 'running' | 'cancelled' = 'queued';
  /** Only ever aborted once nobody waits for the job any more. */
  public readonly controller = new AbortController();
  public readonly waiters = new Set<Waiter>();
  /** Cache copy past its revalidation age, shown if refreshing it fails. */
  public staleFile: string | null = null;

  public constructor(
    public readonly url: string,
    public priority: number,
    /** Submission order: equal priorities are served first come, first served. */
    public readonly seq: number,
  ) {}
}

type Outcome = { ok: true; stored: Stored } | { ok: false; failure: MediaFailure };

let cacheDir = path.join(os.tmpdir(), 'hltv-vscode-media');
let fetcher: MediaFetcher = (url, timeoutMs) => engine.fetchImage(url, timeoutMs);
let diskLookup: (url: string) => Promise<DiskEntry | null> = findOnDisk;
let clock: () => number = () => Date.now();

/** url → usable uri, least recently used first. Failures never live here. */
const memory = new Map<string, Stored>();
/** url → why, and when, it last failed. */
const failures = new Map<string, { at: number; failure: MediaFailure }>();
/** url → the one download everybody waiting for that url shares. */
const inFlight = new Map<string, Job>();
/** Waiting jobs, most urgent first. */
const queue: Job[] = [];
/** Requests whose disk lookup is outstanding, most urgent first: one of
 *  them may still turn out to be the most urgent download of all. */
const looking: Place[] = [];
let active = 0;
let seq = 0;
let tmpSeq = 0;
/** Cache directory size as of the last eviction pass; null until a write has measured it. */
let knownBytes: number | null = null;
let evicting = false;
let evictAgain = false;

export function setMediaDir(p: string): void {
  cacheDir = p;
  try {
    mkdirSync(cacheDir, { recursive: true });
  } catch {
    // read-only storage: images are handed out as data URIs instead
  }
  // every remembered entry points into the previous directory
  memory.clear();
  failures.clear();
  knownBytes = null;
}

/** Current media cache dir — webview panels must whitelist it in
 *  localResourceRoots or VSCode refuses to serve the cached files. */
export function mediaDir(): string {
  return cacheDir;
}

/** Forgets what this session remembered, so a manual refresh retries the
 *  failures. The disk cache stays: it is revalidated by age on its own. */
export function clearMediaCaches(): void {
  memory.clear();
  failures.clear();
}

/**
 * Only https URLs on hltv.org (or a subdomain) pass: the proxy must not turn
 * into a fetch-anything service for whatever a webview message asks for.
 */
export function isAllowedMediaUrl(url: string): boolean {
  if (typeof url !== 'string') {
    return false;
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') {
      return false;
    }
    return parsed.hostname === 'hltv.org' || parsed.hostname.endsWith('.hltv.org');
  } catch {
    return false;
  }
}

/** Resolves to the uri to show, or to the failure class; it only rejects when
 *  the caller's own signal aborts. A url that is not allowed, already cached
 *  or known to have just failed costs no network request at all. */
export function loadMediaImage(url: string, opts: MediaLoadOptions = {}): Promise<MediaResult> {
  return load(url, opts);
}

async function load(url: string, opts: MediaLoadOptions): Promise<MediaResult> {
  if (!isAllowedMediaUrl(url)) {
    return { uri: null, failure: 'unsupported', attempts: 0 };
  }
  const signal = opts.signal;
  if (signal?.aborted) {
    throw abortReason(signal);
  }
  const priority = opts.priority ?? DEFAULT_PRIORITY;
  // The place in the queue is taken here, before the first await: the disk
  // lookups below complete out of order under load, and a request that came
  // later must not overtake an earlier one just because its lookup came back first.
  const ticket = ++seq;
  const place: Place = { priority, seq: ticket };

  // Cache hits never wait behind the download queue.
  const hit = recall(url);
  if (hit && !hit.file) {
    return { uri: hit.uri, fromCache: 'memory', attempts: 0 };
  }
  const pending = inFlight.get(url);
  if (pending) {
    return join(pending, opts, priority);
  }
  insertSorted(looking, place);
  try {
    if (hit?.file) {
      const disk = await inspect(hit.file);
      if (disk && !isStale(disk)) {
        return { uri: hit.uri, fromCache: 'memory', attempts: 0 };
      }
      memory.delete(url); // evicted by another window, or due for revalidation
    }
    const disk = await diskLookup(url);
    if (signal?.aborted) {
      throw abortReason(signal);
    }
    if (disk && !isStale(disk)) {
      const entry: Stored = { uri: disk.file, file: disk.file };
      remember(url, entry);
      return { uri: entry.uri, fromCache: 'disk', attempts: 0 };
    }
    const failure = opts.bypassFailureCache ? undefined : recentFailure(url);
    if (failure) {
      // A copy past its revalidation age still beats a broken image.
      return disk ? { uri: disk.file, fromCache: 'disk', attempts: 0 } : { uri: null, failure, attempts: 0 };
    }
    // Another caller may have got here first while this one was reading the disk.
    const racing = inFlight.get(url);
    if (racing) {
      return join(racing, opts, priority);
    }
    const job = new Job(url, priority, ticket);
    job.staleFile = disk?.file ?? null;
    inFlight.set(url, job);
    insert(job);
    pump();
    return join(job, opts, priority);
  } finally {
    removeFrom(looking, place);
    pump(); // a hit or a remembered failure answers without a job: what waited behind it must not wait for a download to end
  }
}

/** Legacy view of loadMediaImage(): the uri alone, null on any failure. */
export async function getMediaImage(url: string): Promise<string | null> {
  return (await loadMediaImage(url)).uri;
}

/** Test seam: replaces the engine download, and optionally the clock the
 *  failure TTL and the disk revalidation age are measured against. */
export function setMediaFetcherForTests(next: MediaFetcher, now?: () => number): void {
  fetcher = next;
  clock = now ?? ((): number => Date.now());
}

/** Test seam: replaces the disk cache lookup; null restores the real one. */
export function setMediaDiskLookupForTests(next: ((url: string) => Promise<DiskEntry | null>) | null): void {
  diskLookup = next ?? findOnDisk;
}

function join(job: Job, opts: MediaLoadOptions, priority: number): Promise<MediaResult> {
  const signal = opts.signal;
  return new Promise<MediaResult>((resolve, reject) => {
    const waiter: Waiter = { resolve, reject, signal };
    if (signal) {
      waiter.onAbort = () => {
        detach(job, waiter);
        reject(abortReason(signal));
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
    }
    job.waiters.add(waiter);
    // A more urgent request for a url still waiting in the queue moves it up.
    if (job.state === 'queued' && priority < job.priority) {
      removeFrom(queue, job);
      job.priority = priority;
      insert(job);
    }
  });
}

function detach(job: Job, waiter: Waiter): void {
  job.waiters.delete(waiter);
  if (waiter.signal && waiter.onAbort) {
    waiter.signal.removeEventListener('abort', waiter.onAbort);
  }
  if (job.waiters.size === 0) {
    cancel(job);
  }
}

function cancel(job: Job): void {
  job.state = 'cancelled';
  if (inFlight.get(job.url) === job) {
    inFlight.delete(job.url);
  }
  removeFrom(queue, job);
  // A fetcher that honours the signal stops here; the in-page fetch cannot be
  // reached from the host, so a success it delivers later is still cached,
  // and a failure it reports later is ignored.
  job.controller.abort();
}

function settle(job: Job, result: MediaResult): void {
  if (inFlight.get(job.url) === job) {
    inFlight.delete(job.url);
  }
  for (const waiter of job.waiters) {
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    waiter.resolve(result);
  }
  job.waiters.clear();
}

/** Lower priority number first; submission order within a priority. */
function aheadOf(a: Place, b: Place): boolean {
  return a.priority < b.priority || (a.priority === b.priority && a.seq < b.seq);
}

/** Keeps `list` sorted, the most urgent first. */
function insertSorted(list: Place[], item: Place): void {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (aheadOf(list[mid]!, item)) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  list.splice(lo, 0, item);
}

function insert(job: Job): void {
  insertSorted(queue, job);
}

function removeFrom(list: Place[], item: Place): void {
  const i = list.indexOf(item);
  if (i >= 0) {
    list.splice(i, 1);
  }
}

/** Starts waiting downloads while a slot is free; the queue is sorted, so its front is the most urgent. */
function pump(): void {
  // A request still reading the disk may be more urgent than anything queued:
  // nothing less urgent starts before its place is known.
  while (active < MAX_CONCURRENT_DOWNLOADS && queue.length > 0 && (looking.length === 0 || aheadOf(queue[0], looking[0]))) {
    const job = queue.shift()!;
    active++;
    void run(job)
      .catch((): void => settle(job, { uri: null, failure: 'network', attempts: MAX_ATTEMPTS }))
      .finally(() => {
        active--;
        pump();
      });
  }
}

async function run(job: Job): Promise<void> {
  job.state = 'running';
  for (let attempts = 1; ; attempts++) {
    if (job.controller.signal.aborted) {
      return; // cancelled while the previous attempt was still settling
    }
    const outcome = await Promise.race([attempt(job), aborted(job).then(() => null)]);
    if (!outcome) {
      return; // cancelled: nobody is left to tell
    }
    if (!outcome.ok && attempts < MAX_ATTEMPTS && isTransient(outcome.failure)) {
      continue; // the single retry
    }
    if (outcome.ok) {
      settle(job, { uri: outcome.stored.uri, attempts });
      return;
    }
    rememberFailure(job.url, outcome.failure);
    if (process.env.HLTV_DEBUG) {
      console.log(`[media] ${outcome.failure} after ${attempts} attempt(s): ${job.url.slice(0, 70)}`);
    }
    settle(
      job,
      job.staleFile
        ? { uri: job.staleFile, fromCache: 'disk', attempts }
        : { uri: null, failure: outcome.failure, attempts },
    );
    return;
  }
}

function aborted(job: Job): Promise<void> {
  return new Promise((resolve) => job.controller.signal.addEventListener('abort', () => resolve(), { once: true }));
}

/** One try. A success is stored even for a job cancelled meanwhile: the bytes are here already. */
async function attempt(job: Job): Promise<Outcome> {
  try {
    const res = await deadline(
      fetcher(job.url, DOWNLOAD_TIMEOUT_MS, job.controller.signal),
      DOWNLOAD_TIMEOUT_MS,
    );
    if (res === TIMED_OUT) {
      return { ok: false, failure: 'timeout' };
    }
    if (!('base64' in res)) {
      return { ok: false, failure: classify(res) };
    }
    const stored = await store(job.url, res.base64, res.contentType);
    if (stored) {
      cacheSuccess(job.url, stored);
      return { ok: true, stored };
    }
    return { ok: false, failure: 'invalid' };
  } catch {
    return { ok: false, failure: 'network' };
  }
}

/** A 4xx means the url itself is dead: retrying cannot help, unlike a 5xx, a
 *  network error or a timeout. (fetch follows redirects, so 3xx is rare.) */
function classify(res: { failure: 'timeout' | 'network' | 'http' | 'invalid'; status?: number }): MediaFailure {
  return res.failure === 'http' && res.status !== undefined && res.status < 500 ? 'invalid' : res.failure;
}

function isTransient(failure: MediaFailure): boolean {
  return failure === 'timeout' || failure === 'network' || failure === 'http';
}

const TIMED_OUT = Symbol('timed out');

/** The fetcher enforces the network timeout itself, but a parked page can
 *  swallow an evaluate altogether: never let one download hold its slot for good. */
function deadline<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(TIMED_OUT), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('The operation was aborted');
}

function recall(url: string): Stored | undefined {
  const hit = memory.get(url);
  if (hit) {
    // Map iterates in insertion order: re-inserting makes this the most recently used entry
    memory.delete(url);
    memory.set(url, hit);
  }
  return hit;
}

function remember(url: string, entry: Stored): void {
  memory.delete(url);
  memory.set(url, entry);
  if (memory.size > MEMORY_ENTRIES) {
    const oldest = memory.keys().next().value;
    if (oldest !== undefined) {
      memory.delete(oldest);
    }
  }
}

function cacheSuccess(url: string, stored: Stored): void {
  failures.delete(url);
  remember(url, stored);
}

function rememberFailure(url: string, failure: MediaFailure): void {
  for (const [key, entry] of failures) {
    if (clock() - entry.at >= FAILURE_TTL_MS) {
      failures.delete(key);
    }
  }
  failures.set(url, { at: clock(), failure });
}

function recentFailure(url: string): MediaFailure | undefined {
  const hit = failures.get(url);
  if (!hit) {
    return undefined;
  }
  if (clock() - hit.at >= FAILURE_TTL_MS) {
    failures.delete(url);
    return undefined;
  }
  return hit.failure;
}

function isStale(entry: DiskEntry): boolean {
  return clock() - entry.mtimeMs > DISK_MAX_AGE_MS;
}

/** File name = sha1(url) + the extension the Content-Type asks for: the
 *  webview resource server derives the MIME type from it. */
function hashOf(url: string): string {
  return createHash('sha1').update(url).digest('hex');
}

/**
 * Persists a fetched image. SVGs become data URIs: the webview resource
 * server does not serve local .svg files with an image content-type, so <img>
 * refuses to render them. Data URIs bypass the server and CSP allows data: in
 * img-src. A cache dir that cannot be written is no failure either — the
 * image goes out as a data URI all the same.
 */
async function store(url: string, base64: string, contentType: string): Promise<Stored | null> {
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length === 0) {
    return null;
  }
  const mime = contentType.split(';')[0].trim().toLowerCase();
  const ext = MIME_EXT[mime] ?? sniffExt(bytes) ?? 'bin';
  if (ext === 'svg') {
    return { uri: `data:image/svg+xml;base64,${base64}` };
  }
  const file = path.join(cacheDir, `${hashOf(url)}.${ext}`);
  if (await writeToDisk(file, bytes)) {
    noteWritten(bytes.length);
    return { uri: file, file };
  }
  return { uri: `data:${mime || 'application/octet-stream'};base64,${base64}` };
}

/** File signature → extension, for bodies whose Content-Type says nothing usable (application/octet-stream). */
function sniffExt(bytes: Buffer): string | null {
  const head = bytes.toString('latin1', 0, 12);
  if (head.startsWith('\x89PNG')) {
    return 'png';
  }
  if (head.startsWith('\xff\xd8\xff')) {
    return 'jpg';
  }
  if (/^GIF8[79]a/.test(head)) {
    return 'gif';
  }
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') {
    return 'webp';
  }
  if (head.slice(4, 8) === 'ftyp' && /avif|avis/.test(bytes.toString('latin1', 8, 32))) {
    return 'avif';
  }
  if (/^\s*(<\?xml|<svg)/i.test(bytes.toString('utf8', 0, 256))) {
    return 'svg';
  }
  return null;
}

/** Write-then-rename, so a reader (other windows share the directory) never sees a half-written image. */
async function writeToDisk(file: string, bytes: Buffer): Promise<boolean> {
  const tmp = path.join(cacheDir, `${TMP_PREFIX}${path.basename(file)}-${process.pid}-${++tmpSeq}`);
  try {
    await fsp.mkdir(cacheDir, { recursive: true });
    await fsp.writeFile(tmp, bytes);
    await fsp.rename(tmp, file);
    return true;
  } catch {
    void fsp.unlink(tmp).catch(() => undefined);
    return false;
  }
}

/**
 * Stats a cache file and deletes it when it is unusable: empty (disk full, an
 * interrupted write) or holding markup — a challenge or error page saved by
 * an older version — instead of image bytes.
 */
async function inspect(file: string): Promise<DiskEntry | null> {
  const st = await fsp.stat(file).catch(() => null);
  if (!st) {
    return null; // gone: another window evicted it
  }
  if (!st.isFile() || st.size === 0 || (await isMarkup(file))) {
    await fsp.unlink(file).catch(() => undefined);
    return null;
  }
  return { file, mtimeMs: st.mtimeMs };
}

async function isMarkup(file: string): Promise<boolean> {
  const handle = await fsp.open(file, 'r').catch(() => null);
  if (!handle) {
    return true;
  }
  try {
    const head = Buffer.alloc(64);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return /^\s*</.test(head.toString('latin1', 0, bytesRead));
  } catch {
    return true;
  } finally {
    await handle.close();
  }
}

/** Finds the cached copy of url, cleaning up whatever else lies under its name. */
async function findOnDisk(url: string): Promise<DiskEntry | null> {
  const prefix = `${hashOf(url)}.`;
  const dir = cacheDir; // read once: never mix two directories if it changes meanwhile
  let names: string[];
  try {
    // Scanned rather than guessed: the extension is only known once the
    // server has answered, and other windows add files meanwhile.
    names = await fsp.readdir(dir);
  } catch {
    return null; // no usable cache dir (read-only storage, unwritable path…)
  }
  const found: DiskEntry[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix)) {
      continue;
    }
    const file = path.join(dir, name);
    if (DISK_EXT_RE.test(name.slice(prefix.length))) {
      const entry = await inspect(file);
      if (entry) {
        found.push(entry);
      }
    } else {
      // never served from disk: legacy .svg copies, files of an older version
      await fsp.unlink(file).catch(() => undefined);
    }
  }
  if (found.length > 1) {
    // the server switched formats: keep the copy written last
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const superseded of found.slice(1)) {
      await fsp.unlink(superseded.file).catch(() => undefined);
    }
  }
  return found[0] ?? null;
}

function noteWritten(size: number): void {
  // The first write of a session measures the directory (other windows write
  // here too); afterwards the running total only triggers a pass near the cap.
  if (knownBytes === null || knownBytes + size > DISK_MAX_BYTES) {
    void evict();
  } else {
    knownBytes += size;
  }
}

/** Keeps the directory under DISK_MAX_BYTES: the oldest written files go
 *  first. Runs after writes, one pass at a time. */
async function evict(): Promise<void> {
  if (evicting) {
    evictAgain = true;
    return;
  }
  evicting = true;
  try {
    do {
      evictAgain = false;
      const dir = cacheDir;
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch((): Dirent[] => []);
      const files = entries.filter((e) => e.isFile()).map((e) => path.join(dir, e.name));
      const stats = await Promise.all(files.map((file) => fsp.stat(file).catch(() => null)));
      const sized: (DiskEntry & { size: number })[] = [];
      let total = 0;
      files.forEach((file, i) => {
        const st = stats[i];
        if (!st) {
          return;
        }
        const name = path.basename(file);
        if (DISK_ENTRY_RE.test(name)) {
          total += st.size;
          sized.push({ file, mtimeMs: st.mtimeMs, size: st.size });
        } else if (name.startsWith(TMP_PREFIX) && clock() - st.mtimeMs > TMP_MAX_AGE_MS) {
          // a write that died halfway; young ones may belong to a write in progress
          void fsp.unlink(file).catch(() => undefined);
        }
      });
      knownBytes = total;
      if (total > DISK_MAX_BYTES) {
        // mtime is when the copy was written, and a file nobody asks for is
        // never rewritten: least recently used goes first.
        sized.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (const entry of sized) {
          await fsp.unlink(entry.file).catch(() => undefined);
          total -= entry.size;
          if (total <= DISK_MAX_BYTES) {
            break;
          }
        }
        knownBytes = total;
      }
    } while (evictAgain);
  } finally {
    evicting = false;
  }
}
