// Watches network traffic in every tab, remembers requests that look like
// video (progressive files, HLS playlists, DASH manifests) and keeps the
// request headers the page sent, so the downloader can replay them.

import { parsePlaylist } from './hls.js';
import { installReplayRule } from './replay.js';

const MAX_PER_TAB = 60;
// Downloader tabs use their own tab id as their header rule id; the rule
// for reading master playlists sits far above any tab id.
const PEEK_RULE_ID = 2_000_000_000;
const PEEK_TIMEOUT_MS = 10_000;
const PEEK_TRIES = 3;
const MIN_FILE_BYTES = 512 * 1024;

// Headers that are either set by the browser for us, or that would break a
// replayed request if copied from the original one.
const SKIP_REPLAY = new Set([
  'host', 'cookie', 'content-length', 'connection', 'range', 'if-range',
  'if-none-match', 'if-modified-since', 'accept-encoding', 'cache-control',
  'pragma', 'upgrade-insecure-requests', 'priority', 'user-agent',
]);

// The found-count badge in the toolbar, in the icon's muted green.
chrome.action.setBadgeBackgroundColor({ color: '#2f7d55' });
chrome.action.setBadgeTextColor({ color: '#ffffff' });

const pending = new Map(); // requestId -> request headers
const tabs = new Map(); // tabId -> entries[]

// A worker stopped in the middle of a playlist read leaves its header rule
// behind, which would keep replaying one page's headers on later requests.
chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [PEEK_RULE_ID] }).catch(() => {});

const ready = chrome.storage.session.get(null).then((all) => {
  for (const [key, value] of Object.entries(all)) {
    if (key.startsWith('tab:')) tabs.set(Number(key.slice(4)), value);
  }
});

function persist(tabId) {
  const list = tabs.get(tabId);
  const key = 'tab:' + tabId;
  if (list?.length) chrome.storage.session.set({ [key]: list });
  else chrome.storage.session.remove(key);
  const shown = list && visible(list).length;
  chrome.action.setBadgeText({ tabId, text: shown ? String(shown) : '' }).catch(() => {});
}

// The entries the popup lists: playlists a listed master points at are
// downloaded through that master instead.
const visible = (list) => list.filter((e) => !e.parent);

// Query strings differ between the master's links and the player's actual
// requests on some CDNs, so playlists are matched on origin and path.
function playlistKey(url) {
  const u = new URL(url);
  return u.origin + u.pathname;
}

// Marks every entry that a master playlist in the list points at, so the
// popup shows the master (which downloads video and audio together) and
// hides the per-quality, audio and subtitle playlists under it. Recomputed
// from scratch each time, so when a master is evicted from the list its
// playlists are shown again rather than hidden under a master that is gone.
function adopt(list) {
  const owners = new Map();
  for (const e of list) for (const key of e.children ?? []) owners.set(key, e.id);
  for (const e of list) {
    const owner = owners.get(playlistKey(e.url));
    if (owner && owner !== e.id) e.parent = owner;
    else delete e.parent;
  }
}

// Reads each HLS playlist once to learn whether it is a master and what it
// points at. Requests go one at a time because they share one header rule,
// so each has a timeout: a host that never answers must not stall the rest.
let peeking = Promise.resolve();

function peek(tabId, entry) {
  // Low-Latency HLS reloads carry these, and are never masters.
  const params = new URL(entry.url).searchParams;
  if (params.has('_HLS_msn') || params.has('_HLS_part')) return;
  // Read once per path while an entry for it is listed, retrying a failed
  // read a few times at most (a live playlist with a new URL on every
  // reload would otherwise fail again every few seconds). The mark lives on
  // the entry, so it goes when the entry is cleared or evicted and a
  // playlist requested again after that is read again.
  const key = playlistKey(entry.url);
  const same = (tabs.get(tabId) ?? []).filter((e) => e !== entry && playlistKey(e.url) === key);
  if (same.some((e) => e.peeked === true)) return;
  if (same.filter((e) => e.peeked === 'failed').length >= PEEK_TRIES) return;
  entry.peeked = true;

  peeking = peeking
    .then(async () => {
      // Adopted by a master read while this one waited in the queue.
      if (tabs.get(tabId)?.find((e) => e.id === entry.id)?.parent) return;
      const remove = await installReplayRule(PEEK_RULE_ID, entry, {
        tabIds: [chrome.tabs.TAB_ID_NONE],
        requestDomains: [new URL(entry.url).hostname],
        resourceTypes: ['xmlhttprequest'],
      });
      try {
        const res = await fetch(entry.url, {
          credentials: 'include',
          cache: 'no-store',
          signal: AbortSignal.timeout(PEEK_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const playlist = parsePlaylist(await res.text(), res.url);
        if (playlist.type !== 'master') return;
        const list = tabs.get(tabId);
        const stored = list?.find((e) => e.id === entry.id);
        if (!stored) return;
        stored.children = [
          ...playlist.variants.map((v) => v.url),
          ...playlist.audios.map((a) => a.url),
          ...playlist.related,
        ].map(playlistKey);
        stored.master = {
          resolution: playlist.variants[0]?.resolution ?? '',
          qualities: playlist.variants.length,
        };
        adopt(list);
        persist(tabId);
      } finally {
        await remove();
      }
    })
    .catch((err) => {
      // Not read after all, so a later request for it may try again.
      entry.peeked = 'failed';
      console.warn('Could not read playlist', entry.url, err);
    });
}

function classify(url, type, contentType) {
  let path;
  try {
    path = new URL(url).pathname.toLowerCase();
  } catch {
    return null;
  }
  if (path.endsWith('.m3u8') || contentType.includes('mpegurl')) return 'hls';
  if (path.endsWith('.mpd') || contentType.includes('dash+xml')) return 'dash';
  if (/\.(ts|m4s|m4f|cmfv|cmfa|aac|vtt|srt|key)$/.test(path)) return null;
  if (contentType.startsWith('video/mp2t') || contentType.startsWith('audio/')) return null;
  // Segments of adaptive streams are fetched by script (xmlhttprequest), a
  // progressive file is fetched by the media element or opened directly.
  const direct = type === 'media' || type === 'main_frame' || type === 'sub_frame';
  const looksLikeVideo =
    contentType.startsWith('video/') || /\.(mp4|webm|m4v|mov|mkv|flv|ogv)$/.test(path);
  if (direct && (looksLikeVideo || type === 'media')) return 'file';
  return null;
}

function header(headers, name) {
  return headers?.find((h) => h.name.toLowerCase() === name)?.value ?? '';
}

function totalSize(responseHeaders) {
  const range = header(responseHeaders, 'content-range').match(/\/(\d+)$/);
  if (range) return Number(range[1]);
  return Number(header(responseHeaders, 'content-length')) || 0;
}

const filter = { urls: ['<all_urls>'] };

chrome.webRequest.onSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (details.initiator?.startsWith('chrome-extension://')) return;
    if (details.type === 'main_frame') {
      ready.then(() => {
        tabs.delete(details.tabId);
        persist(details.tabId);
      });
    }
    pending.set(details.requestId, details.requestHeaders ?? []);
  },
  filter,
  ['requestHeaders', 'extraHeaders'],
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    const requestHeaders = pending.get(details.requestId);
    if (!requestHeaders) return;
    if (details.statusCode !== 200 && details.statusCode !== 206) return;

    const contentType = header(details.responseHeaders, 'content-type').toLowerCase();
    const kind = classify(details.url, details.type, contentType);
    if (!kind) return;

    const size = totalSize(details.responseHeaders);
    if (kind === 'file' && size && size < MIN_FILE_BYTES) return;

    const entry = {
      id: crypto.randomUUID(),
      kind,
      url: details.url,
      contentType,
      size: kind === 'file' ? size : 0,
      time: Date.now(),
      headers: requestHeaders.filter(
        (h) => !h.name.startsWith(':') && !SKIP_REPLAY.has(h.name.toLowerCase()) && h.value != null,
      ),
    };

    ready.then(() => {
      const list = tabs.get(details.tabId) ?? [];
      if (list.some((e) => e.url === entry.url)) return;
      list.push(entry);
      if (list.length > MAX_PER_TAB) list.shift();
      tabs.set(details.tabId, list);
      adopt(list);
      persist(details.tabId);
      if (entry.kind === 'hls' && !entry.parent) peek(details.tabId, entry);
    });
  },
  filter,
  ['responseHeaders'],
);

const forget = (details) => pending.delete(details.requestId);
chrome.webRequest.onCompleted.addListener(forget, filter);
chrome.webRequest.onErrorOccurred.addListener(forget, filter);

chrome.tabs.onRemoved.addListener((tabId) => {
  ready.then(() => {
    tabs.delete(tabId);
    chrome.storage.session.remove('tab:' + tabId);
  });
  // A downloader tab installs a header rule whose id is its own tab id.
  chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [tabId] }).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  ready.then(() => {
    const list = tabs.get(msg.tabId) ?? [];
    if (msg.type === 'list') sendResponse(visible(list));
    else if (msg.type === 'get') sendResponse(list.find((e) => e.id === msg.id) ?? null);
    else if (msg.type === 'clear') {
      tabs.delete(msg.tabId);
      persist(msg.tabId);
      sendResponse(true);
    } else sendResponse(null);
  });
  return true;
});
