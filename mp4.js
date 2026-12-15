// Merges a fragmented MP4 video file and a fragmented MP4 audio file, as HLS
// serves them from separate playlists, into one file holding both tracks.
// Nothing is re-encoded: the two init segments become one moov declaring
// every track, the audio fragments are relabelled with new track ids, and
// all fragments are written in decode-time order. Fragment payloads (the
// mdat boxes) are never read into memory, the result references them as
// slices of the source Blobs.

// tfhd and trun flags.
const BASE_DATA_OFFSET = 0x1;
const SAMPLE_DESCRIPTION_INDEX = 0x2;
const DEFAULT_DURATION = 0x8;
const DATA_OFFSET = 0x1;
const FIRST_SAMPLE_FLAGS = 0x4;
const SAMPLE_DURATION = 0x100;
const SAMPLE_SIZE = 0x200;
const SAMPLE_FLAGS = 0x400;
const SAMPLE_CTO = 0x800;

const latin = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const view = (buf) => new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function box(type, ...parts) {
  const body = concat(parts);
  const out = new Uint8Array(8 + body.length);
  view(out).setUint32(0, out.length);
  out.set(latin(type), 4);
  out.set(body, 8);
  return out;
}

// Reads the box header at buf[at], for a box that may take up to `room`
// bytes. Size 1 means a 64-bit size follows; size 0 means the box runs to
// the end.
function boxHeader(buf, at, room) {
  const v = view(buf);
  if (buf.length - at < 8) throw new Error('Truncated box header');
  let size = v.getUint32(at);
  let header = 8;
  const type = String.fromCharCode(...buf.subarray(at + 4, at + 8));
  if (size === 1) {
    if (buf.length - at < 16) throw new Error('Truncated box header');
    size = Number(v.getBigUint64(at + 8));
    header = 16;
  } else if (size === 0) {
    size = room;
  }
  if (size < header || size > room) throw new Error(`Malformed ${type} box`);
  return { type, size, header };
}

// Child boxes of buf[start, end). Each has its type, its extent and where
// its payload begins (after the 8 or 16 byte header).
function boxesIn(buf, start = 0, end = buf.length) {
  const out = [];
  for (let off = start; off + 8 <= end; ) {
    const { type, size, header } = boxHeader(buf, off, end - off);
    out.push({ type, start: off, end: off + size, body: off + header });
    off += size;
  }
  return out;
}

function child(buf, parent, type) {
  const found = boxesIn(buf, parent.body, parent.end).find((b) => b.type === type);
  if (!found) throw new Error(`No ${type} box inside ${parent.type}`);
  return found;
}

const version = (buf, b) => buf[b.body];
const flags = (buf, b) => (buf[b.body + 1] << 16) | (buf[b.body + 2] << 8) | buf[b.body + 3];

// mvhd and mdhd share a layout up to the timescale.
const timescaleOf = (buf, b) => view(buf).getUint32(b.body + 4 + (version(buf, b) ? 16 : 8));
const tkhdIdOffset = (buf, tkhd) => tkhd.body + 4 + (version(buf, tkhd) ? 16 : 8);
// tkhd duration follows the track id and 4 reserved bytes.
const tkhdDurationOffset = (buf, tkhd) => tkhd.body + 4 + (version(buf, tkhd) ? 24 : 16);
// mvhd next_track_ID is its last field, after timescale, duration, rate,
// volume, reserved bytes, the 3x3 matrix and 24 pre_defined bytes.
const nextTrackIdOffset = (buf, mvhd) => mvhd.body + 4 + (version(buf, mvhd) ? 104 : 92);

function rescale(value, factor) {
  return Math.round(Number(value) * factor);
}

// Rewrites a track's own durations from one movie timescale into another,
// since the merged file keeps the video's movie timescale.
function rescaleTrack(buf, trak, factor) {
  if (factor === 1) return;
  const v = view(buf);
  const tkhd = child(buf, trak, 'tkhd');
  if (version(buf, tkhd)) {
    const at = tkhdDurationOffset(buf, tkhd);
    if (v.getBigUint64(at) !== 0xffffffffffffffffn) {
      v.setBigUint64(at, BigInt(rescale(v.getBigUint64(at), factor)));
    }
  } else {
    const at = tkhdDurationOffset(buf, tkhd);
    if (v.getUint32(at) !== 0xffffffff) v.setUint32(at, rescale(v.getUint32(at), factor));
  }
  const edts = boxesIn(buf, trak.body, trak.end).find((b) => b.type === 'edts');
  const elst = edts && boxesIn(buf, edts.body, edts.end).find((b) => b.type === 'elst');
  if (!elst) return;
  const wide = version(buf, elst) === 1;
  const count = v.getUint32(elst.body + 4);
  let at = elst.body + 8;
  for (let i = 0; i < count; i++) {
    if (wide) v.setBigUint64(at, BigInt(rescale(v.getBigUint64(at), factor)));
    else v.setUint32(at, rescale(v.getUint32(at), factor));
    at += wide ? 20 : 12;
  }
}

function readInit(buf) {
  const moov = boxesIn(buf).find((b) => b.type === 'moov');
  if (!moov) throw new Error('No moov box in the init segment');
  const kids = boxesIn(buf, moov.body, moov.end);
  const mvhd = kids.find((b) => b.type === 'mvhd');
  const mvex = kids.find((b) => b.type === 'mvex');
  if (!mvhd) throw new Error('No mvhd box');
  if (!mvex) throw new Error('Not a fragmented MP4 (no mvex box)');
  const trexes = boxesIn(buf, mvex.body, mvex.end).filter((b) => b.type === 'trex');
  const v = view(buf);
  const tracks = kids
    .filter((b) => b.type === 'trak')
    .map((trak) => {
      const tkhd = child(buf, trak, 'tkhd');
      const mdia = child(buf, trak, 'mdia');
      const id = v.getUint32(tkhdIdOffset(buf, tkhd));
      const trex = trexes.find((t) => v.getUint32(t.body + 4) === id);
      if (!trex) throw new Error(`Track ${id} has no trex box`);
      return {
        trak,
        tkhd,
        trex,
        id,
        timescale: timescaleOf(buf, child(buf, mdia, 'mdhd')),
        defaultDuration: v.getUint32(trex.body + 12),
      };
    });
  if (!tracks.length) throw new Error('Init segment declares no tracks');
  return { buf, kids, mvhd, mvex, tracks, timescale: timescaleOf(buf, mvhd) };
}

// Lists the top-level boxes of a Blob, reading only their headers. Every
// few hundred boxes it reports how many bytes it has walked past.
async function topLevel(blob, onBytes) {
  const boxes = [];
  let off = 0;
  while (off < blob.size) {
    if (boxes.length % 200 === 0) onBytes(off);
    const head = new Uint8Array(await blob.slice(off, off + 16).arrayBuffer());
    const { type, size } = boxHeader(head, 0, blob.size - off);
    boxes.push({ type, start: off, end: off + size });
    off += size;
  }
  return boxes;
}

const read = async (blob, b) => new Uint8Array(await blob.slice(b.start, b.end).arrayBuffer());

// Splits a downloaded track into its file-type box, its init segment and
// its moof+mdat fragment pairs. styp, sidx, free and other top-level boxes
// are dropped: their offsets would be wrong in the merged file anyway.
// `onShare` hears how far along it is, 0 to 1: walking the box headers is
// the first half and reading the moof boxes the second.
async function scan(blob, onShare) {
  const top = await topLevel(blob, (n) => onShare(n / blob.size / 2));
  let ftyp = null;
  let init = null;
  const fragments = [];
  for (let i = 0; i < top.length; i++) {
    const b = top[i];
    if (b.type === 'ftyp') ftyp ??= await read(blob, b);
    else if (b.type === 'moov') init ??= await read(blob, b);
    else if (b.type === 'moof') {
      const mdat = top[i + 1];
      if (mdat?.type !== 'mdat') throw new Error('A moof box is not followed by its mdat');
      fragments.push({ moof: await read(blob, b), mdat: blob.slice(mdat.start, mdat.end) });
      if (fragments.length % 200 === 0) onShare(0.5 + mdat.end / blob.size / 2);
      i++;
    } else if (b.type === 'mdat') {
      throw new Error('Media data outside a fragment (not a fragmented MP4)');
    }
  }
  if (!init) throw new Error('No init segment (moov box)');
  if (!fragments.length) throw new Error('No media fragments');
  return { ftyp, init, fragments };
}

// Relabels a fragment's tracks and works out when it starts and ends, in
// seconds. Its size never changes, so the data offsets in its trun boxes,
// which count from the start of the moof, stay right.
function relabel(fragment, tracks, ends) {
  const buf = fragment.moof;
  const v = view(buf);
  const moof = boxesIn(buf)[0];
  fragment.mfhd = child(buf, moof, 'mfhd');
  fragment.start = Infinity;
  for (const traf of boxesIn(buf, moof.body, moof.end).filter((b) => b.type === 'traf')) {
    const kids = boxesIn(buf, traf.body, traf.end);
    const tfhd = kids.find((b) => b.type === 'tfhd');
    if (!tfhd) throw new Error('No tfhd box in a fragment');
    const tf = flags(buf, tfhd);
    if (tf & BASE_DATA_OFFSET) throw new Error('Fragments use absolute data offsets');
    const track = tracks.get(v.getUint32(tfhd.body + 4));
    if (!track) throw new Error(`Fragment for unknown track ${v.getUint32(tfhd.body + 4)}`);
    v.setUint32(tfhd.body + 4, track.newId);

    let at = tfhd.body + 8;
    if (tf & SAMPLE_DESCRIPTION_INDEX) at += 4;
    const defaultDuration = tf & DEFAULT_DURATION ? v.getUint32(at) : track.defaultDuration;

    const tfdt = kids.find((b) => b.type === 'tfdt');
    let time = ends.get(track) ?? 0;
    if (tfdt) {
      time = version(buf, tfdt) ? Number(v.getBigUint64(tfdt.body + 4)) : v.getUint32(tfdt.body + 4);
    }
    fragment.start = Math.min(fragment.start, time / track.timescale);

    let duration = 0;
    for (const trun of kids.filter((b) => b.type === 'trun')) {
      const rf = flags(buf, trun);
      const count = v.getUint32(trun.body + 4);
      if (!(rf & SAMPLE_DURATION)) {
        duration += count * defaultDuration;
        continue;
      }
      let p = trun.body + 8 + (rf & DATA_OFFSET ? 4 : 0) + (rf & FIRST_SAMPLE_FLAGS ? 4 : 0);
      const stride =
        4 * [SAMPLE_DURATION, SAMPLE_SIZE, SAMPLE_FLAGS, SAMPLE_CTO].filter((f) => rf & f).length;
      for (let i = 0; i < count; i++, p += stride) duration += v.getUint32(p);
    }
    ends.set(track, time + duration);
  }
  if (fragment.start === Infinity) throw new Error('A fragment holds no track data');
}

// `onProgress` is called with the share of the input read so far, 0 to 1,
// since reading a long stream's box headers from a disk-backed Blob takes a
// while.
export async function mergeFmp4(videoBlob, audioBlob, onProgress = () => {}) {
  const total = videoBlob.size + audioBlob.size;
  const videoFile = await scan(videoBlob, (x) => onProgress((x * videoBlob.size) / total));
  const audioFile = await scan(audioBlob, (x) =>
    onProgress((videoBlob.size + x * audioBlob.size) / total),
  );
  const video = readInit(videoFile.init);
  const audio = readInit(audioFile.init);
  const vv = view(video.buf);
  const av = view(audio.buf);

  // Video tracks keep their ids, audio tracks are numbered after them.
  let nextId = Math.max(...video.tracks.map((t) => t.id)) + 1;
  for (const t of video.tracks) t.newId = t.id;
  for (const t of audio.tracks) {
    t.newId = nextId++;
    av.setUint32(tkhdIdOffset(audio.buf, t.tkhd), t.newId);
    av.setUint32(t.trex.body + 4, t.newId);
    rescaleTrack(audio.buf, t.trak, video.timescale / audio.timescale);
  }
  vv.setUint32(nextTrackIdOffset(video.buf, video.mvhd), nextId);

  const ends = new Map();
  const videoTracks = new Map(video.tracks.map((t) => [t.id, t]));
  const audioTracks = new Map(audio.tracks.map((t) => [t.id, t]));
  for (const f of videoFile.fragments) relabel(f, videoTracks, ends);
  for (const f of audioFile.fragments) relabel(f, audioTracks, ends);

  // Interleave by start time, keeping each track in its own order and video
  // first on a tie. A track whose timestamps go backwards (a discontinuity,
  // such as a spliced ad) has no single timeline to interleave on, so it is
  // refused and the caller saves two files instead.
  for (const list of [videoFile.fragments, audioFile.fragments]) {
    if (list.some((f, i) => i && f.start < list[i - 1].start)) {
      throw new Error('Timestamps restart partway through (a discontinuity)');
    }
  }
  const fragments = [];
  const vf = videoFile.fragments;
  const af = audioFile.fragments;
  for (let i = 0, j = 0; i < vf.length || j < af.length; ) {
    if (j >= af.length || (i < vf.length && vf[i].start <= af[j].start)) fragments.push(vf[i++]);
    else fragments.push(af[j++]);
  }
  fragments.forEach((f, i) => view(f.moof).setUint32(f.mfhd.body + 4, i + 1));

  // mehd tells a player the whole duration up front, without scanning.
  const seconds = Math.max(...[...ends].map(([track, end]) => end / track.timescale));
  const mehdBody = new Uint8Array(12);
  mehdBody[0] = 1;
  view(mehdBody).setBigUint64(4, BigInt(Math.ceil(seconds * video.timescale)));

  const slice = (init, b) => init.buf.subarray(b.start, b.end);
  const moov = box(
    'moov',
    slice(video, video.mvhd),
    ...video.tracks.map((t) => slice(video, t.trak)),
    ...audio.tracks.map((t) => slice(audio, t.trak)),
    box(
      'mvex',
      box('mehd', mehdBody),
      ...video.tracks.map((t) => slice(video, t.trex)),
      ...audio.tracks.map((t) => slice(audio, t.trex)),
    ),
    ...video.kids
      .filter((b) => !['mvhd', 'trak', 'mvex'].includes(b.type))
      .map((b) => slice(video, b)),
  );
  const ftyp =
    videoFile.ftyp ?? box('ftyp', latin('isom'), new Uint8Array(4), latin('isomiso6mp41'));

  const parts = [ftyp, moov];
  for (const f of fragments) parts.push(f.moof, f.mdat);
  return new Blob(parts, { type: 'video/mp4' });
}
