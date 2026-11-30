// Reads the audio tracks listed in a movie file's header (Matroska/WebM and MP4/MOV) without
// decoding anything, so the app knows straight away whether the browser can play the sound.
// Codec names match ffmpeg's. Anything unexpected gives null rather than a guess.

const HEAD_BYTES = 1024 * 1024; // Matroska keeps its track list near the start
const MAX_TRACKS_BYTES = 4 * 1024 * 1024;
const MAX_MOOV_BYTES = 64 * 1024 * 1024; // sample tables of a long film are a few MB

/** @param source { size, read(offset, length) => Promise<Uint8Array> } */
export async function sniffTracks(source) {
  try {
    if (!source.size) return null;
    const head = await source.read(0, Math.min(source.size, HEAD_BYTES));
    if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
      const tracks = await matroskaTracks(source, head);
      return tracks && { container: 'matroska', tracks };
    }
    if (head.length >= 8 && MP4_FIRST_BOXES.has(fourcc(head, 4))) {
      const tracks = await mp4Tracks(source);
      return tracks && { container: 'mp4', tracks };
    }
  } catch {
    /* malformed: fall through */
  }
  return null;
}

/** A File (or Blob) as a sniffTracks source. */
export function fileSource(file) {
  return {
    size: file.size,
    read: async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()),
  };
}

// ---------------------------------------------------------------------------------------
// Matroska / WebM (EBML)

const ID = {
  segment: 0x18538067,
  seekHead: 0x114d9b74,
  seek: 0x4dbb,
  seekId: 0x53ab,
  seekPosition: 0x53ac,
  tracks: 0x1654ae6b,
  trackEntry: 0xae,
  trackType: 0x83,
  codecId: 0x86,
  language: 0x22b59c,
  languageBcp47: 0x22b59d,
  name: 0x536e,
  flagDefault: 0x88,
  audio: 0xe1,
  channels: 0x9f,
  cluster: 0x1f43b675,
};
const UNKNOWN = -1;

/** Element header at `at`: { id, size (UNKNOWN for live-written), data (offset of payload) }. */
function header(bytes, at) {
  const idLength = vintLength(bytes[at]);
  if (!idLength || idLength > 4 || at + idLength >= bytes.length) return null;
  let id = 0;
  for (let i = 0; i < idLength; i++) id = id * 256 + bytes[at + i];
  const sizeAt = at + idLength;
  const sizeLength = vintLength(bytes[sizeAt]);
  if (!sizeLength || sizeAt + sizeLength > bytes.length) return null;
  let size = bytes[sizeAt] & (0xff >> sizeLength);
  let allOnes = size === 0xff >> sizeLength;
  for (let i = 1; i < sizeLength; i++) {
    size = size * 256 + bytes[sizeAt + i];
    allOnes &&= bytes[sizeAt + i] === 0xff;
  }
  return { id, size: allOnes ? UNKNOWN : size, data: sizeAt + sizeLength };
}

function vintLength(first) {
  if (!first) return 0;
  let length = 1;
  for (let mask = 0x80; !(first & mask); mask >>= 1) length++;
  return length;
}

/** Child elements of bytes[from, to). */
function* children(bytes, from, to) {
  let at = from;
  while (at < to) {
    const h = header(bytes, at);
    if (!h) return;
    const end = h.size === UNKNOWN ? to : h.data + h.size;
    yield { ...h, start: at, end: Math.min(end, to) };
    if (h.size === UNKNOWN) return;
    at = end;
  }
}

const uintOf = (bytes, from, to) => {
  let n = 0;
  for (let i = from; i < to; i++) n = n * 256 + bytes[i];
  return n;
};
const textOf = (bytes, from, to) => new TextDecoder().decode(bytes.subarray(from, to)).replace(/\0+$/, '');

async function matroskaTracks(source, head) {
  const ebml = header(head, 0);
  if (!ebml || ebml.size === UNKNOWN) return null;
  const segment = header(head, ebml.data + ebml.size);
  if (!segment || segment.id !== ID.segment) return null;
  const segmentStart = segment.data;
  const segmentEnd = segment.size === UNKNOWN ? head.length : Math.min(head.length, segment.data + segment.size);

  let tracksAt = null;
  for (const child of children(head, segmentStart, segmentEnd)) {
    if (child.id === ID.tracks) {
      if (child.size !== UNKNOWN && child.data + child.size <= head.length) return parseTracks(head, child.data, child.data + child.size);
      tracksAt = child.start - segmentStart; // starts in the head but runs past it
      break;
    }
    if (child.id === ID.seekHead) tracksAt ??= seekPosition(head, child, ID.tracks);
    if (child.id === ID.cluster) break; // media starts: the track list was not before it
  }
  if (tracksAt == null) return null;
  // The track list lies beyond what was read (e.g. after attachments): read it where the
  // SeekHead says it is.
  const at = segmentStart + tracksAt;
  const probe = await source.read(at, 16);
  const h = header(probe, 0);
  if (!h || h.id !== ID.tracks || h.size === UNKNOWN || h.size > MAX_TRACKS_BYTES) return null;
  const bytes = await source.read(at + h.data, h.size);
  if (bytes.length < h.size) return null;
  return parseTracks(bytes, 0, bytes.length);
}

function seekPosition(bytes, seekHead, wanted) {
  for (const seek of children(bytes, seekHead.data, seekHead.end)) {
    if (seek.id !== ID.seek) continue;
    let id = null;
    let position = null;
    for (const field of children(bytes, seek.data, seek.end)) {
      if (field.id === ID.seekId) id = uintOf(bytes, field.data, field.end);
      if (field.id === ID.seekPosition) position = uintOf(bytes, field.data, field.end);
    }
    if (id === wanted && position != null) return position;
  }
  return null;
}

const MATROSKA_CODECS = [
  [/^A_AAC/, 'aac'],
  [/^A_AC3/, 'ac3'],
  [/^A_EAC3$/, 'eac3'],
  [/^A_DTS/, 'dts'],
  [/^A_TRUEHD$/, 'truehd'],
  [/^A_MLP$/, 'mlp'],
  [/^A_OPUS$/, 'opus'],
  [/^A_VORBIS$/, 'vorbis'],
  [/^A_FLAC$/, 'flac'],
  [/^A_MPEG\/L3$/, 'mp3'],
  [/^A_MPEG\/L2$/, 'mp2'],
  [/^A_MPEG\/L1$/, 'mp1'],
  [/^A_PCM\/INT\/LIT$/, 'pcm_s16le'],
  [/^A_PCM\/INT\/BIG$/, 'pcm_s16be'],
  [/^A_PCM\/FLOAT\/IEEE$/, 'pcm_f32le'],
  [/^A_ALAC$/, 'alac'],
  [/^A_TTA1$/, 'tta'],
  [/^A_WAVPACK4$/, 'wavpack'],
];
const matroskaCodec = (id) => MATROSKA_CODECS.find(([re]) => re.test(id))?.[1] ?? id.replace(/^A_/, '').toLowerCase();

function parseTracks(bytes, from, to) {
  const tracks = [];
  for (const entry of children(bytes, from, to)) {
    if (entry.id !== ID.trackEntry) continue;
    const t = { type: null, codecId: '', language: null, bcp47: null, title: null, isDefault: true, channels: null };
    for (const f of children(bytes, entry.data, entry.end)) {
      if (f.id === ID.trackType) t.type = uintOf(bytes, f.data, f.end);
      else if (f.id === ID.codecId) t.codecId = textOf(bytes, f.data, f.end);
      else if (f.id === ID.language) t.language = textOf(bytes, f.data, f.end) || null;
      else if (f.id === ID.languageBcp47) t.bcp47 = textOf(bytes, f.data, f.end) || null;
      else if (f.id === ID.name) t.title = textOf(bytes, f.data, f.end) || null;
      else if (f.id === ID.flagDefault) t.isDefault = uintOf(bytes, f.data, f.end) === 1;
      else if (f.id === ID.audio) {
        for (const a of children(bytes, f.data, f.end)) if (a.id === ID.channels) t.channels = uintOf(bytes, a.data, a.end);
      }
    }
    if (t.type !== 2) continue;
    tracks.push({
      order: tracks.length,
      codec: matroskaCodec(t.codecId),
      channels: t.channels,
      language: t.language ?? t.bcp47,
      title: t.title,
      isDefault: t.isDefault,
    });
  }
  return tracks;
}

// ---------------------------------------------------------------------------------------
// MP4 / MOV (ISO BMFF boxes)

const MP4_FIRST_BOXES = new Set(['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'pnot', 'styp']);
const fourcc = (b, at) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
const u32 = (b, at) => ((b[at] << 24) >>> 0) + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3];
const u16 = (b, at) => (b[at] << 8) + b[at + 1];

/** Boxes in bytes[from, to): { type, data, end }. */
function* boxes(bytes, from, to) {
  let at = from;
  while (at + 8 <= to) {
    let size = u32(bytes, at);
    const type = fourcc(bytes, at + 4);
    let data = at + 8;
    if (size === 1) {
      size = u32(bytes, at + 8) * 2 ** 32 + u32(bytes, at + 12);
      data = at + 16;
    } else if (size === 0) size = to - at;
    if (size < data - at || at + size > to) return;
    yield { type, data, end: at + size };
    at += size;
  }
}
const child = (bytes, parent, type) => {
  for (const b of boxes(bytes, parent.data, parent.end)) if (b.type === type) return b;
  return null;
};

async function mp4Tracks(source) {
  // Walk top-level box headers (skipping mdat without reading it) to find the index.
  let at = 0;
  while (at + 8 <= source.size) {
    const h = await source.read(at, 16);
    if (h.length < 8) return null;
    let size = u32(h, 0);
    if (size === 1) size = u32(h, 8) * 2 ** 32 + u32(h, 12);
    else if (size === 0) size = source.size - at;
    if (size < 8) return null;
    if (fourcc(h, 4) === 'moov') {
      if (size > MAX_MOOV_BYTES) return null;
      const moov = await source.read(at, size);
      if (moov.length < size) return null;
      return parseMoov(moov);
    }
    at += size;
  }
  return null;
}

function parseMoov(moov) {
  const root = { data: 8, end: moov.length };
  const tracks = [];
  for (const trak of boxes(moov, root.data, root.end)) {
    if (trak.type !== 'trak') continue;
    const tkhd = child(moov, trak, 'tkhd');
    const mdia = child(moov, trak, 'mdia');
    const hdlr = mdia && child(moov, mdia, 'hdlr');
    if (!mdia || !hdlr || fourcc(moov, hdlr.data + 8) !== 'soun') continue;
    const stbl = [child(moov, mdia, 'minf')].map((minf) => minf && child(moov, minf, 'stbl'))[0];
    const stsd = stbl && child(moov, stbl, 'stsd');
    if (!stsd) continue;
    const entry = boxes(moov, stsd.data + 8, stsd.end).next().value;
    if (!entry) continue;
    const { codec, channels } = audioEntry(moov, entry);
    tracks.push({
      order: tracks.length,
      codec,
      channels,
      language: mdhdLanguage(moov, child(moov, mdia, 'mdhd')),
      title: null,
      isDefault: tkhd ? (moov[tkhd.data + 3] & 1) === 1 : true,
    });
  }
  return tracks;
}

function mdhdLanguage(b, mdhd) {
  if (!mdhd) return null;
  const at = mdhd.data + (b[mdhd.data] === 1 ? 32 : 20);
  const packed = u16(b, at);
  if (!packed || packed === 0x7fff) return null;
  const code = String.fromCharCode(((packed >> 10) & 31) + 0x60, ((packed >> 5) & 31) + 0x60, (packed & 31) + 0x60);
  return /^[a-z]{3}$/.test(code) ? code : null;
}

const MP4_CODECS = {
  'ac-3': 'ac3',
  'ec-3': 'eac3',
  dtsc: 'dts',
  dtsh: 'dts',
  dtsl: 'dts',
  dtse: 'dts',
  dtsx: 'dts',
  mlpa: 'truehd',
  Opus: 'opus',
  fLaC: 'flac',
  alac: 'alac',
  '.mp3': 'mp3',
  samr: 'amr_nb',
  sawb: 'amr_wb',
  'ac-4': 'ac4',
  mha1: 'mpegh_3d_audio',
  mhm1: 'mpegh_3d_audio',
  ulaw: 'pcm_mulaw',
  alaw: 'pcm_alaw',
  ima4: 'adpcm_ima_qt',
};
const PCM_ENTRIES = new Set(['lpcm', 'sowt', 'twos', 'in24', 'in32', 'fl32', 'fl64', 'ipcm', 'fpcm', 'raw ', 'NONE']);
const ESDS_OBJECT_TYPES = { 0x40: 'aac', 0x66: 'aac', 0x67: 'aac', 0x68: 'aac', 0x69: 'mp3', 0x6b: 'mp3', 0xa5: 'ac3', 0xa6: 'eac3', 0xa9: 'dts', 0xdd: 'vorbis', 0xad: 'opus' };
// Dolby audio coding mode → full-range channels (the sample entry's channel count is often a
// placeholder 2 even for 5.1).
const ACMOD_CHANNELS = [2, 1, 2, 3, 3, 4, 4, 5];

function audioEntry(b, entry) {
  const type = entry.type;
  let channels = u16(b, entry.data + 16) || null;
  const version = u16(b, entry.data + 8);
  // QuickTime sound description v1 adds 16 bytes, v2 adds 36 before child boxes.
  const extensions = { data: entry.data + 28 + (version === 1 ? 16 : version === 2 ? 36 : 0), end: entry.end };
  let codec = MP4_CODECS[type] ?? (PCM_ENTRIES.has(type) ? 'pcm' : null);
  if (type === 'mp4a') {
    const esds = child(b, extensions, 'esds');
    codec = (esds && ESDS_OBJECT_TYPES[esdsObjectType(b, esds)]) || 'aac';
  }
  const dac3 = type === 'ac-3' && child(b, extensions, 'dac3');
  if (dac3) channels = ACMOD_CHANNELS[(b[dac3.data + 1] >> 3) & 7] + ((b[dac3.data + 1] >> 2) & 1);
  const dec3 = type === 'ec-3' && child(b, extensions, 'dec3');
  if (dec3) channels = ACMOD_CHANNELS[(b[dec3.data + 3] >> 1) & 7] + (b[dec3.data + 3] & 1);
  return { codec: codec ?? type.trim().toLowerCase(), channels };
}

/** objectTypeIndication from the DecoderConfigDescriptor (tag 4) inside an esds box. */
function esdsObjectType(b, esds) {
  let at = esds.data + 4; // version + flags
  const end = esds.end;
  const descriptor = () => {
    const tag = b[at++];
    let size = 0;
    for (let i = 0; i < 4; i++) {
      const byte = b[at++];
      size = (size << 7) | (byte & 0x7f);
      if (!(byte & 0x80)) break;
    }
    return { tag, size, data: at };
  };
  if (at >= end) return null;
  const es = descriptor();
  if (es.tag !== 3) return null;
  const flags = b[at + 2];
  at += 3;
  if (flags & 0x80) at += 2; // dependsOn_ES_ID
  if (flags & 0x40) at += 1 + b[at]; // URL
  if (flags & 0x20) at += 2; // OCR_ES_Id
  const config = descriptor();
  return config.tag === 4 ? b[config.data] : null;
}
