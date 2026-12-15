import { parsePlaylist, ivFor } from './hls.js';
import { log, progress, setTitle, setState, fmtSize } from './ui.js';
import { mergeFmp4 } from './mp4.js';
import { installReplayRule } from './replay.js';

const params = new URLSearchParams(location.search);

const CONCURRENCY = 6;
const FLUSH_BYTES = 32 * 1024 * 1024;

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
// come along through credentials: 'include'. The rule id is this tab's id.
async function installHeaderRule(entry) {
  const me = await chrome.tabs.getCurrent();
  return installReplayRule(me.id, entry, {
    tabIds: [me.id],
    resourceTypes: ['xmlhttprequest'],
  });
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
    progress(sink.total, total, sink.total);
    status.textContent = `Downloading: ${fmtSize(sink.total)} of ${fmtSize(total)}`;
  }
  const pathExt = new URL(entry.url).pathname.match(/\.(mp4|webm|m4v|mov|mkv|flv|ogv)$/i)?.[1];
  const ext = (pathExt || type.split(/[/;]/)[1] || 'mp4').toLowerCase();
  await save(sink.blob(type), `${name}.${ext}`);
  log(`Saved ${name}.${ext} (${fmtSize(sink.total)})`);
}

// Downloads every segment of a media playlist into one Blob. The caller
// saves it, or merges it with another track first.
async function downloadMediaPlaylist(url, label) {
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
    progress(done, items.length, sink.total);
    status.textContent = `${label}: segment ${done} of ${items.length} (${fmtSize(sink.total)})`;
  }

  return {
    blob: sink.blob(playlist.fmp4 ? 'video/mp4' : 'video/mp2t'),
    ext: playlist.fmp4 ? 'mp4' : 'ts',
  };
}

async function saveTrack(track, name) {
  await save(track.blob, `${name}.${track.ext}`);
  log(`Saved ${name}.${track.ext} (${fmtSize(track.blob.size)})`);
}

async function downloadHls(entry, name) {
  const res = await fetchRetry(entry.url);
  const playlist = parsePlaylist(await res.text(), res.url);
  if (playlist.type === 'media') {
    await saveTrack(await downloadMediaPlaylist(entry.url, 'Video'), name);
    return;
  }
  const variant = playlist.variants[0];
  if (!variant) throw new Error('Master playlist lists no variants');
  log(
    `Picked the best of ${playlist.variants.length} qualities: ` +
      `${variant.resolution || 'unknown size'}, ${Math.round(variant.bandwidth / 1000)} kbps`,
  );
  const video = await downloadMediaPlaylist(variant.url, 'Video');

  const group = playlist.audios.filter((a) => a.group === variant.audio);
  const audio = group.find((a) => a.isDefault) ?? group[0];
  if (!audio) {
    await saveTrack(video, name);
    return;
  }
  log('This stream keeps audio in a separate track.');
  let sound;
  try {
    sound = await downloadMediaPlaylist(audio.url, 'Audio');
  } catch (err) {
    console.error(err);
    log(`The audio track failed (${err.message}), saving the video without sound.`, 'error');
    await saveTrack(video, name);
    return { noAudio: true };
  }

  if (video.ext === 'mp4' && sound.ext === 'mp4') {
    const status = log('Merging video and audio...');
    let merged = null;
    try {
      merged = await mergeFmp4(video.blob, sound.blob, (share) => {
        status.textContent = `Merging video and audio: ${Math.round(share * 100)}%`;
      });
      status.textContent = 'Merged video and audio into one file.';
    } catch (err) {
      console.error(err);
      status.textContent = `Could not merge the tracks (${err.message}), saving them as two files.`;
    }
    if (merged) {
      await saveTrack({ blob: merged, ext: 'mp4' }, name);
      return;
    }
  }
  await saveTrack(video, name);
  await saveTrack(sound, `${name}.audio`);
  log(
    `To merge: ffmpeg -i "${name}.${video.ext}" -i "${name}.audio.${sound.ext}" ` +
      '-map 0:v -map 1:a -c copy out.mp4',
  );
}

async function main() {
  const entry = await chrome.runtime.sendMessage({
    type: 'get',
    tabId: Number(params.get('tab')),
    id: params.get('id'),
  });
  if (!entry) {
    log('That video is no longer in the list. Reload the page it was on and try again.', 'error');
    setState('failed');
    return;
  }
  const name = safeName(params.get('title') || 'video');
  setTitle(name);
  document.title = 'Downloading: ' + name;

  const removeRule = await installHeaderRule(entry);
  try {
    let result;
    if (entry.kind === 'file') await downloadFile(entry, name);
    else if (entry.kind === 'hls') result = await downloadHls(entry, name);
    else throw new Error('DASH (.mpd) streams are detected but not downloadable yet.');
    // Seen from another tab, the title is all there is to go on.
    document.title = (result?.noAudio ? 'Done (no audio): ' : 'Done: ') + name;
    setState('done');
    log('Done. You can close this tab.');
  } catch (err) {
    console.error(err);
    document.title = 'Failed: ' + name;
    setState('failed');
    log('Failed: ' + err.message, 'error');
  } finally {
    await removeRule().catch(() => {});
  }
}

main();
