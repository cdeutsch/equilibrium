// Minimal HLS playlist parser: enough to pick a variant and list the
// segments of a VOD media playlist in order.

export function parseAttrs(text) {
  const out = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m;
  while ((m = re.exec(text))) out[m[1]] = m[3] ?? m[2];
  return out;
}

function parseRange(spec, url, lastEnd) {
  const [len, off] = spec.split('@').map(Number);
  const start = Number.isFinite(off) ? off : (lastEnd.get(url) ?? 0);
  const end = start + len - 1;
  lastEnd.set(url, end + 1);
  return { start, end };
}

export function parsePlaylist(text, base) {
  const lines = text
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines[0]?.startsWith('#EXTM3U')) throw new Error('Not an HLS playlist');
  const abs = (u) => new URL(u, base).href;
  const after = (line) => line.slice(line.indexOf(':') + 1);

  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    const variants = [];
    const audios = [];
    // Every other playlist the master points at (subtitles, I-frame
    // playlists, other renditions), so the popup can hide them.
    const related = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('#EXT-X-STREAM-INF')) {
        const a = parseAttrs(after(line));
        const uri = lines.slice(i + 1).find((l) => !l.startsWith('#'));
        if (!uri) continue;
        variants.push({
          url: abs(uri),
          bandwidth: Number(a.BANDWIDTH) || 0,
          resolution: a.RESOLUTION ?? '',
          audio: a.AUDIO ?? '',
        });
      } else if (line.startsWith('#EXT-X-I-FRAME-STREAM-INF')) {
        const a = parseAttrs(after(line));
        if (a.URI) related.push(abs(a.URI));
      } else if (line.startsWith('#EXT-X-MEDIA')) {
        const a = parseAttrs(after(line));
        if (a.URI && a.TYPE !== 'AUDIO') related.push(abs(a.URI));
        if (a.TYPE === 'AUDIO' && a.URI) {
          audios.push({
            group: a['GROUP-ID'] ?? '',
            url: abs(a.URI),
            name: a.NAME ?? '',
            isDefault: a.DEFAULT === 'YES',
          });
        }
      }
    }
    variants.sort((x, y) => y.bandwidth - x.bandwidth);
    return { type: 'master', variants, audios, related };
  }

  const items = [];
  const lastEnd = new Map();
  let key = null;
  let seq = 0;
  let range = null;
  let ended = false;
  let fmp4 = false;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE')) {
      seq = Number(after(line)) || 0;
    } else if (line.startsWith('#EXT-X-KEY')) {
      const a = parseAttrs(after(line));
      key =
        !a.METHOD || a.METHOD === 'NONE'
          ? null
          : { method: a.METHOD, uri: a.URI ? abs(a.URI) : '', iv: a.IV ?? '' };
    } else if (line.startsWith('#EXT-X-MAP')) {
      const a = parseAttrs(after(line));
      const url = abs(a.URI);
      fmp4 = true;
      items.push({
        url,
        init: true,
        key: null,
        range: a.BYTERANGE ? parseRange(a.BYTERANGE, url, lastEnd) : null,
      });
    } else if (line.startsWith('#EXT-X-BYTERANGE')) {
      range = after(line);
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      ended = true;
    } else if (!line.startsWith('#')) {
      const url = abs(line);
      items.push({
        url,
        init: false,
        key,
        seq: seq++,
        range: range ? parseRange(range, url, lastEnd) : null,
      });
      range = null;
    }
  }
  return { type: 'media', items, ended, fmp4 };
}

export function ivFor(item) {
  const iv = new Uint8Array(16);
  if (item.key.iv) {
    const hex = item.key.iv.replace(/^0x/i, '').padStart(32, '0');
    for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  } else {
    new DataView(iv.buffer).setUint32(12, item.seq);
  }
  return iv;
}
