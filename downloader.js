import { parsePlaylist, ivFor } from './hls.js';

const params = new URLSearchParams(location.search);
const logEl = document.querySelector('#log');
const barEl = document.querySelector('#bar');
const titleEl = document.querySelector('#title');

const CONCURRENCY = 6;
const FLUSH_BYTES = 32 * 1024 * 1024;

function log(text) {
  const line = document.createElement('div');
  line.textContent = text;
  logEl.append(line);
  line.scrollIntoView();
  return line;
}

function fmtSize(bytes) {
  if (!bytes) return '?';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (bytes >= 1024 && i < units.length - 1) {
    bytes /= 1024;
    i++;
  }
  return bytes.toFixed(i ? 1 : 0) + ' ' + units[i];
}

function safeName(name) {
  return (
    name
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .replace(/^[.\s]+/, '')
      .trim()
      .slice(0, 120) || 'video'
  );
}

// Every request this tab makes is rewritten to carry the headers the page
// originally sent (Referer, Origin, custom auth headers and so on). Cookies
// come along through credentials: 'include'.
async function installHeaderRule(entry) {
  const me = await chrome.tabs.getCurrent();
  const has = (name) => entry.headers.some((h) => h.name.toLowerCase() === name);
  const full = entry.headers.map((h) => ({ header: h.name, operation: 'set', value: h.value }));
  for (const name of ['origin', 'referer']) {
    if (!has(name)) full.push({ header: name, operation: 'remove' });
  }
  const minimal = full.filter((h) => ['origin', 'referer'].includes(h.header.toLowerCase()));
  const install = (requestHeaders) =>
    chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [me.id],
      addRules: [
        {
          id: me.id,
          priority: 1,
          action: { type: 'modifyHeaders', requestHeaders },
          condition: { tabIds: [me.id], resourceTypes: ['xmlhttprequest'] },
        },
      ],
    });
  try {
    await install(full);
  } catch (err) {
    console.warn('Full header replay rejected, falling back to Referer/Origin', err);
    await install(minimal);
  }
  return () => chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [me.id] });
}

async function fetchRetry(url, init = {}, tries = 3) {
  let lastError;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const res = await fetch(url, { credentials: 'include', cache: 'no-store', ...init });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return res;
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  throw lastError;
}

// Collects output without holding it all on the JS heap: chunks are folded
// into Blobs, which Chrome moves to disk once they get large.
class Sink {
  parts = [];
  buffer = [];
  buffered = 0;
  total = 0;
  write(chunk) {
    this.buffer.push(chunk);
    this.buffered += chunk.byteLength;
    this.total += chunk.byteLength;
    if (this.buffered >= FLUSH_BYTES) this.flush();
  }
  flush() {
    if (!this.buffer.length) return;
    this.parts.push(new Blob(this.buffer));
    this.buffer = [];
    this.buffered = 0;
  }
  blob(type) {
    this.flush();
    return new Blob(this.parts, { type });
  }
}

async function save(blob, filename) {
  const url = URL.createObjectURL(blob);
  const id = await chrome.downloads.download({ url, filename });
  await new Promise((resolve, reject) => {
    const onChanged = (delta) => {
      if (delta.id !== id || !delta.state) return;
      if (delta.state.current === 'in_progress') return;
      chrome.downloads.onChanged.removeListener(onChanged);
      if (delta.state.current === 'complete') resolve();
      else reject(new Error('Saving the file was interrupted'));
    };
    chrome.downloads.onChanged.addListener(onChanged);
  });
  URL.revokeObjectURL(url);
}

function progress(done, total) {
  barEl.max = total || 1;
  barEl.value = done;
}

async function downloadFile(entry, name) {
  const res = await fetchRetry(entry.url);
  const total = Number(res.headers.get('content-length')) || entry.size;
  const type = res.headers.get('content-type') || entry.contentType || 'video/mp4';
  const sink = new Sink();
  const status = log('Downloading...');
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    sink.write(value);
    progress(sink.total, total);
    status.textContent = `Downloading: ${fmtSize(sink.total)} of ${fmtSize(total)}`;
  }
  const pathExt = new URL(entry.url).pathname.match(/\.(mp4|webm|m4v|mov|mkv|flv|ogv)$/i)?.[1];
  const ext = (pathExt || type.split(/[/;]/)[1] || 'mp4').toLowerCase();
  await save(sink.blob(type), `${name}.${ext}`);
  log(`Saved ${name}.${ext} (${fmtSize(sink.total)})`);
}

async function downloadMediaPlaylist(url, name, label) {
  const res = await fetchRetry(url);
  const playlist = parsePlaylist(await res.text(), res.url);
  if (playlist.type !== 'media') throw new Error('Expected a media playlist at ' + url);
  const { items } = playlist;
  if (!items.length) throw new Error('Playlist has no segments');

  const unsupported = items.find((i) => i.key && i.key.method !== 'AES-128');
  if (unsupported) {
    throw new Error(
      `This stream is DRM protected (${unsupported.key.method}). Downloading it is not supported.`,
    );
  }
  if (!playlist.ended) {
    log('This is a live stream: only the segments listed right now will be saved.');
  }

  const keys = new Map();
  const keyFor = (uri) => {
    if (!keys.has(uri)) {
      keys.set(
        uri,
        fetchRetry(uri)
          .then((r) => r.arrayBuffer())
          .then((raw) => crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['decrypt'])),
      );
    }
    return keys.get(uri);
  };

  const fetchItem = async (item) => {
    const init = item.range
      ? { headers: { Range: `bytes=${item.range.start}-${item.range.end}` } }
      : {};
    let data = await (await fetchRetry(item.url, init)).arrayBuffer();
    if (item.key) {
      const key = await keyFor(item.key.uri);
      data = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivFor(item) }, key, data);
    }
    return new Uint8Array(data);
  };

  const sink = new Sink();
  const status = log(`${label}: starting...`);
  for (let i = 0; i < items.length; i += CONCURRENCY) {
    const batch = await Promise.all(items.slice(i, i + CONCURRENCY).map(fetchItem));
    for (const chunk of batch) sink.write(chunk);
    const done = Math.min(i + CONCURRENCY, items.length);
    progress(done, items.length);
    status.textContent = `${label}: segment ${done} of ${items.length} (${fmtSize(sink.total)})`;
  }

  const ext = playlist.fmp4 ? 'mp4' : 'ts';
  await save(sink.blob(playlist.fmp4 ? 'video/mp4' : 'video/mp2t'), `${name}.${ext}`);
  log(`Saved ${name}.${ext} (${fmtSize(sink.total)})`);
}

async function downloadHls(entry, name) {
  const res = await fetchRetry(entry.url);
  const playlist = parsePlaylist(await res.text(), res.url);
  if (playlist.type === 'media') {
    await downloadMediaPlaylist(entry.url, name, 'Video');
    return;
  }
  const variant = playlist.variants[0];
  if (!variant) throw new Error('Master playlist lists no variants');
  log(
    `Picked the best of ${playlist.variants.length} qualities: ` +
      `${variant.resolution || 'unknown size'}, ${Math.round(variant.bandwidth / 1000)} kbps`,
  );
  await downloadMediaPlaylist(variant.url, name, 'Video');

  const group = playlist.audios.filter((a) => a.group === variant.audio);
  const audio = group.find((a) => a.isDefault) ?? group[0];
  if (audio) {
    log('This stream keeps audio in a separate track, saving it as a second file.');
    await downloadMediaPlaylist(audio.url, `${name}.audio`, 'Audio');
    log(`To merge: ffmpeg -i "${name}.<ext>" -i "${name}.audio.<ext>" -c copy out.mp4`);
  }
}

async function main() {
  const entry = await chrome.runtime.sendMessage({
    type: 'get',
    tabId: Number(params.get('tab')),
    id: params.get('id'),
  });
  if (!entry) {
    log('That video is no longer in the list. Reload the page it was on and try again.');
    return;
  }
  const name = safeName(params.get('title') || 'video');
  titleEl.textContent = name;
  document.title = 'Downloading: ' + name;

  const removeRule = await installHeaderRule(entry);
  try {
    if (entry.kind === 'file') await downloadFile(entry, name);
    else if (entry.kind === 'hls') await downloadHls(entry, name);
    else throw new Error('DASH (.mpd) streams are detected but not downloadable yet.');
    document.title = 'Done: ' + name;
    log('Done. You can close this tab.');
  } catch (err) {
    console.error(err);
    document.title = 'Failed: ' + name;
    log('Failed: ' + err.message).className = 'error';
  } finally {
    await removeRule().catch(() => {});
  }
}

main();
