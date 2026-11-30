import * as vscode from 'vscode';
import { loadMediaImage, MediaFailure } from '../hltv/media';

/**
 * Batched media loading for the native detail pages. The webview asks for
 * every image of the page at once and gets each one back the moment it is
 * ready — media.ts bounds the concurrent downloads, so a page with fifty
 * images cannot flood the parked browser, and no slot waits for its
 * neighbours.
 *
 * Batches are identified by a requestId. A new batch supersedes the previous
 * one: the waiters of the old batch are aborted (what already arrived stays
 * cached in media.ts), nothing more is posted for it, and the page ignores
 * whatever was still in flight for it.
 *
 *   webview → host   { type: 'loadMedia', requestId, urls, bypassFailureCache? }
 *                    { type: 'cancelMedia', requestId }
 *   host → webview   { type: 'mediaReady',  requestId, url, uri }     per url, as soon as ready
 *                    { type: 'mediaFailed', requestId, url, reason }  per url
 *                    { type: 'mediaDone',  requestId, ok, fail }      once, last
 *
 * Every url of a batch that runs to its end is answered exactly once; a
 * superseded or cancelled batch is answered nothing.
 */

export interface MediaBatchRequest {
  type: 'loadMedia';
  requestId: number;
  urls: string[];
  /** A user-triggered retry: skips the media cache's short failure memory. */
  bypassFailureCache?: boolean;
}

export type MediaBatchMessage =
  | { type: 'mediaReady'; requestId: number; url: string; uri: string }
  | { type: 'mediaFailed'; requestId: number; url: string; reason: MediaFailure }
  | { type: 'mediaDone'; requestId: number; ok: number; fail: number };

export interface MediaBatchHost {
  /** Handles one webview message; true when it belonged to this protocol. */
  handle(msg: unknown): boolean;
  /** Aborts the batch in flight without answering it. */
  cancelAll(): void;
  /** The panel is going away: aborts the batch and ignores whatever comes next. */
  dispose(): void;
}

interface Batch {
  requestId: number;
  controller: AbortController;
  ok: number;
  fail: number;
}

function isRecord(msg: unknown): msg is Record<string, unknown> {
  return typeof msg === 'object' && msg !== null;
}

/** Answers on `webview`; the panel must whitelist media.mediaDir() in its localResourceRoots. */
export function createMediaBatchHost(webview: vscode.Webview): MediaBatchHost {
  let current: Batch | null = null;
  let disposed = false;

  const send = (msg: MediaBatchMessage): void => {
    try {
      // a closed panel rejects (or throws): nobody is left to tell
      Promise.resolve(webview.postMessage(msg)).catch(() => undefined);
    } catch {
      // same thing, thrown synchronously
    }
  };
  // a cached picture is a file of the media dir (a data: uri only for svg and
  // unwritable dirs): the webview loads a file through its own scheme alone
  const viewUri = (uri: string): string => (uri.startsWith('data:') ? uri : webview.asWebviewUri(vscode.Uri.file(uri)).toString());
  const abort = (): void => {
    if (current) {
      current.controller.abort();
      current = null;
    }
  };
  const deliver = async (batch: Batch, url: string, priority: number, bypassFailureCache: boolean): Promise<void> => {
    try {
      const result = await loadMediaImage(url, { priority, signal: batch.controller.signal, bypassFailureCache });
      if (current !== batch) {
        return; // superseded while this url was settling
      }
      if (result.uri) {
        batch.ok++;
        send({ type: 'mediaReady', requestId: batch.requestId, url, uri: viewUri(result.uri) });
      } else {
        batch.fail++;
        send({ type: 'mediaFailed', requestId: batch.requestId, url, reason: result.failure ?? 'invalid' });
      }
    } catch {
      // the batch was aborted (superseded, cancelled or disposed): its page
      // has stopped waiting for this url
    }
  };
  const load = (requestId: number, urls: string[], bypassFailureCache: boolean): void => {
    abort();
    const batch: Batch = { requestId, controller: new AbortController(), ok: 0, fail: 0 };
    current = batch;
    const unique = [...new Set(urls)];
    // document order is priority: what is on screen is asked for first
    void Promise.all(unique.map((url, index) => deliver(batch, url, index, bypassFailureCache))).then(() => {
      if (current === batch) {
        send({ type: 'mediaDone', requestId: batch.requestId, ok: batch.ok, fail: batch.fail });
      }
    });
  };

  return {
    handle(msg: unknown): boolean {
      if (disposed || !isRecord(msg)) {
        return false;
      }
      if (msg.type === 'loadMedia') {
        const requestId = Number(msg.requestId);
        if (!Number.isFinite(requestId) || !Array.isArray(msg.urls)) {
          return false;
        }
        const urls = msg.urls.filter((url): url is string => typeof url === 'string');
        load(requestId, urls, msg.bypassFailureCache === true);
        return true;
      }
      if (msg.type === 'cancelMedia') {
        if (current && current.requestId === Number(msg.requestId)) {
          abort();
        }
        return true;
      }
      return false;
    },
    cancelAll: abort,
    dispose(): void {
      disposed = true;
      abort();
    },
  };
}

/**
 * The webview half, inlined before the page's own script. Defines
 *
 *   window.hltvMedia.load(urls, { bypassFailureCache? })
 *       → Promise<{ ok, fail, cancelled? }>
 *   window.hltvMedia.cancel()
 *   window.hltvMedia.onResult = function (result) {}   result = { ok, url, uri } | { ok, url, reason }
 *
 * on top of the memoized vsApi() helper of the shell. Every media message
 * whose requestId is not the current batch's is ignored, so a late reply of a
 * superseded batch can never be mistaken for the new one's. The promise of a
 * batch that is superseded or cancelled settles at once (cancelled: true)
 * instead of waiting for a mediaDone that will not come.
 */
export function mediaBatchScript(): string {
  return `(function () {
  var seq = 0;
  var batch = null; // { id, ok, fail, resolve }
  function settle(result) {
    var b = batch;
    batch = null;
    if (b) b.resolve(result);
  }
  window.addEventListener('message', function (ev) {
    var m = ev.data;
    // every other message on this window (and every late reply of a
    // superseded batch) carries another requestId, or none at all
    if (!batch || !m || typeof m !== 'object' || m.requestId !== batch.id) return;
    if (m.type === 'mediaReady' || m.type === 'mediaFailed') {
      if (m.type === 'mediaReady') batch.ok++; else batch.fail++;
      if (typeof window.hltvMedia.onResult === 'function') {
        window.hltvMedia.onResult(m.type === 'mediaReady'
          ? { ok: true, url: m.url, uri: m.uri }
          : { ok: false, url: m.url, reason: m.reason });
      }
    } else if (m.type === 'mediaDone') {
      settle({ ok: batch.ok, fail: batch.fail });
    }
  });
  window.hltvMedia = {
    onResult: null,
    load: function (urls, opts) {
      // a new batch supersedes the one in flight: the host aborts its waiters
      if (batch) settle({ ok: batch.ok, fail: batch.fail, cancelled: true });
      var unique = [];
      for (var i = 0; i < urls.length; i++) {
        if (typeof urls[i] === 'string' && unique.indexOf(urls[i]) < 0) unique.push(urls[i]);
      }
      var api = (typeof vsApi === 'function') ? vsApi() : null;
      // without the extension host (offline preview) nothing can be proxied
      if (!api || !unique.length) return Promise.resolve({ ok: 0, fail: unique.length });
      return new Promise(function (resolve) {
        batch = { id: ++seq, ok: 0, fail: 0, resolve: resolve };
        var msg = { type: 'loadMedia', requestId: batch.id, urls: unique };
        if (opts && opts.bypassFailureCache) msg.bypassFailureCache = true;
        api.postMessage(msg);
      });
    },
    cancel: function () {
      if (!batch) return;
      var id = batch.id;
      settle({ ok: batch.ok, fail: batch.fail, cancelled: true });
      var api = (typeof vsApi === 'function') ? vsApi() : null;
      if (api) api.postMessage({ type: 'cancelMedia', requestId: id });
    }
  };
})();`;
}
