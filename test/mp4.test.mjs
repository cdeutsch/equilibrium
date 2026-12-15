// Tests for the fMP4 merge and the master playlist parsing. The merge
// fixtures are made with ffmpeg at test time (the HLS muxer writes the same
// init-plus-fragments layout the downloader saves), so ffmpeg and ffprobe
// must be on PATH; without them the merge tests are skipped.
//
// Run with: node --test test/*.test.mjs

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeFmp4 } from '../mp4.js';
import { parsePlaylist } from '../hls.js';

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const dir = mkdtempSync(join(tmpdir(), 'equilibrium-mp4-'));
after(() => rmSync(dir, { recursive: true, force: true }));

// Encodes one HLS fMP4 track and returns its init segment and its media
// segments, in playlist order.
function hlsTrack(name, input, codec) {
  const out = join(dir, name);
  mkdirSync(out, { recursive: true });
  execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', input, '-t', '8', ...codec,
    '-f', 'hls', '-hls_time', '2', '-hls_segment_type', 'fmp4', '-hls_playlist_type', 'vod',
    join(out, 'index.m3u8'),
  ]);
  const playlist = readFileSync(join(out, 'index.m3u8'), 'utf8');
  const segments = playlist
    .split('\n')
    .filter((l) => l && !l.startsWith('#'))
    .map((f) => readFileSync(join(out, f)));
  return { init: readFileSync(join(out, 'init.mp4')), segments };
}

const VIDEO = ['testsrc=size=320x240:rate=25', ['-c:v', 'libx264', '-g', '50']];
const AUDIO = ['sine=frequency=440:sample_rate=48000', ['-c:a', 'aac']];

function probe(bytes) {
  const file = join(dir, `probe-${Math.random().toString(36).slice(2)}.mp4`);
  writeFileSync(file, bytes);
  const json = execFileSync('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', file,
  ]);
  execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-']);
  return JSON.parse(json);
}

const blobOf = (track) => new Blob([track.init, ...track.segments]);

test('merges separate video and audio tracks into one playable file', { skip: !hasFfmpeg }, async () => {
  const video = hlsTrack('v', VIDEO[0], VIDEO[1]);
  const audio = hlsTrack('a', AUDIO[0], AUDIO[1]);
  const merged = await mergeFmp4(blobOf(video), blobOf(audio));
  const info = probe(new Uint8Array(await merged.arrayBuffer()));
  assert.deepEqual(info.streams.map((s) => s.codec_type).sort(), ['audio', 'video']);
  assert.ok(Math.abs(Number(info.format.duration) - 8) < 0.5, `duration ${info.format.duration}`);
});

test('refuses a track whose timestamps restart', { skip: !hasFfmpeg }, async () => {
  const video = hlsTrack('v2', VIDEO[0], VIDEO[1]);
  const audio = hlsTrack('a2', AUDIO[0], AUDIO[1]);
  // The second run's fragments start again at zero, like a discontinuity.
  const spliced = new Blob([video.init, ...video.segments, ...video.segments]);
  await assert.rejects(mergeFmp4(spliced, blobOf(audio)), /restart/);
});

test('rejects a file that is not fragmented', { skip: !hasFfmpeg }, async () => {
  const file = join(dir, 'flat.mp4');
  execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', VIDEO[0], '-t', '1', ...VIDEO[1], file,
  ]);
  const flat = new Blob([readFileSync(file)]);
  await assert.rejects(mergeFmp4(flat, flat));
});

test('a master playlist lists every playlist it points at', () => {
  const text = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",URI="../sub/media.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,URI="a/media.m3u8"',
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=9000,URI="iframe.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=426x240,AUDIO="aud"',
    'low/media.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2",AUDIO="aud"',
    'high/media.m3u8',
  ].join('\n');
  const p = parsePlaylist(text, 'https://cdn.example/x/y/playlist.m3u8?sig=1');
  assert.equal(p.type, 'master');
  assert.deepEqual(
    p.variants.map((v) => [v.resolution, v.url]),
    [
      ['1920x1080', 'https://cdn.example/x/y/high/media.m3u8'],
      ['426x240', 'https://cdn.example/x/y/low/media.m3u8'],
    ],
  );
  assert.deepEqual(p.audios.map((a) => a.url), ['https://cdn.example/x/y/a/media.m3u8']);
  assert.deepEqual(p.related.sort(), [
    'https://cdn.example/x/sub/media.m3u8',
    'https://cdn.example/x/y/iframe.m3u8',
  ]);
});
