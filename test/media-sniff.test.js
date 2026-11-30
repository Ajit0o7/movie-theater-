import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sniffTracks } from '../public/js/media-sniff.js';

const reader = (bytes) => ({
  size: bytes.length,
  read: async (offset, length) => bytes.subarray(offset, Math.min(bytes.length, offset + length)),
});
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const text = (s) => new TextEncoder().encode(s);
const u = (n, bytes) => Uint8Array.from({ length: bytes }, (_, i) => (n / 2 ** (8 * (bytes - 1 - i))) & 0xff);

// ---- Matroska: element = ID + size (EBML variable-length) + payload ----
function ebmlSize(n) {
  if (n < 0x7f) return Uint8Array.of(0x80 | n);
  if (n < 0x3fff) return Uint8Array.of(0x40 | (n >> 8), n & 0xff);
  if (n < 0x1fffff) return Uint8Array.of(0x20 | (n >> 16), (n >> 8) & 0xff, n & 0xff);
  return Uint8Array.of(0x10 | (n >>> 24), (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff);
}
const el = (id, ...children) => {
  const payload = concat(...children);
  return concat(u(id, id > 0xffffff ? 4 : id > 0xffff ? 3 : id > 0xff ? 2 : 1), ebmlSize(payload.length), payload);
};
const uint = (id, n) => el(id, Uint8Array.of(n));
const str = (id, s) => el(id, text(s));
const ebmlHeader = el(0x1a45dfa3, str(0x4282, 'matroska'));
const trackEntry = ({ number, type, codec, language, name, isDefault, channels }) =>
  el(
    0xae,
    uint(0xd7, number),
    uint(0x83, type),
    str(0x86, codec),
    language ? str(0x22b59c, language) : new Uint8Array(),
    name ? str(0x536e, name) : new Uint8Array(),
    isDefault === undefined ? new Uint8Array() : uint(0x88, isDefault ? 1 : 0),
    channels ? el(0xe1, uint(0x9f, channels)) : new Uint8Array(),
  );
const tracks = el(
  0x1654ae6b,
  trackEntry({ number: 1, type: 1, codec: 'V_MPEGH/ISO/HEVC' }),
  trackEntry({ number: 2, type: 2, codec: 'A_EAC3', language: 'hin', channels: 6 }),
  trackEntry({ number: 3, type: 2, codec: 'A_AAC', language: 'eng', name: 'Commentary', isDefault: false, channels: 2 }),
  trackEntry({ number: 4, type: 0x11, codec: 'S_TEXT/UTF8', language: 'eng' }),
);
const expectedMkv = [
  { order: 0, codec: 'eac3', channels: 6, language: 'hin', title: null, isDefault: true },
  { order: 1, codec: 'aac', channels: 2, language: 'eng', title: 'Commentary', isDefault: false },
];

test('Matroska: every audio track, with codec, language, name, channels and the default flag', async () => {
  const file = concat(ebmlHeader, el(0x18538067, el(0x1549a966, uint(0x2ad7b1, 1)), tracks, el(0x1f43b675, uint(0xe7, 0))));
  assert.deepEqual(await sniffTracks(reader(file)), { container: 'matroska', tracks: expectedMkv });
});

test('Matroska written while recording (segment of unknown size) is read too', async () => {
  const body = concat(tracks, el(0x1f43b675, uint(0xe7, 0)));
  const file = concat(ebmlHeader, Uint8Array.of(0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff), body);
  assert.deepEqual((await sniffTracks(reader(file))).tracks, expectedMkv);
});

test('Matroska tracks stored after a big attachment are found through the SeekHead', async () => {
  const padding = el(0xec, new Uint8Array(2 * 1024 * 1024)); // e.g. embedded fonts
  const seekHeadFor = (position) => el(0x114d9b74, el(0x4dbb, el(0x53ab, u(0x1654ae6b, 4)), el(0x53ac, u(position, 4))));
  const headLength = seekHeadFor(0).length;
  const segmentBody = concat(seekHeadFor(headLength + padding.length), padding, tracks);
  const file = concat(ebmlHeader, el(0x18538067, segmentBody));
  assert.deepEqual((await sniffTracks(reader(file))).tracks, expectedMkv);
});

test('a hand-written Matroska header (raw bytes) parses to one Dolby Digital track', async () => {
  // prettier-ignore
  const file = Uint8Array.of(
    0x1a, 0x45, 0xdf, 0xa3, 0x8b, 0x42, 0x82, 0x88, 0x6d, 0x61, 0x74, 0x72, 0x6f, 0x73, 0x6b, 0x61, // EBML, DocType "matroska"
    0x18, 0x53, 0x80, 0x67, 0x94,                                                                   // Segment, 20 bytes
    0x16, 0x54, 0xae, 0x6b, 0x8f,                                                                   //   Tracks, 15 bytes
    0xae, 0x8d,                                                                                     //     TrackEntry, 13 bytes
    0x83, 0x81, 0x02,                                                                               //       TrackType: audio
    0x86, 0x85, 0x41, 0x5f, 0x41, 0x43, 0x33,                                                       //       CodecID "A_AC3"
    0x9f, 0x81, 0x02,                                                                               //       Channels (misplaced, outside Audio): ignored
  );
  assert.deepEqual(await sniffTracks(reader(file)), {
    container: 'matroska',
    tracks: [{ order: 0, codec: 'ac3', channels: null, language: null, title: null, isDefault: true }],
  });
});

// ---- MP4: box = 32-bit size + type + payload ----
const box = (type, ...children) => {
  const payload = concat(...children);
  return concat(u(payload.length + 8, 4), text(type), payload);
};
const full = (type, version, flags, ...children) => box(type, Uint8Array.of(version), u(flags, 3), ...children);
const lang = (code) => u([...code].reduce((n, c) => (n << 5) | (c.charCodeAt(0) - 0x60), 0), 2);
const mdhd = (code) => full('mdhd', 0, 0, u(0, 4), u(0, 4), u(48000, 4), u(0, 4), lang(code), u(0, 2));
const hdlr = (handler) => full('hdlr', 0, 0, u(0, 4), text(handler), new Uint8Array(12), text('Handler\0'));
const audioEntry = (type, channels, ...children) =>
  box(type, new Uint8Array(6), u(1, 2), u(0, 8), u(channels, 2), u(16, 2), u(0, 4), u(48000 * 65536, 4), ...children);
const trak = (enabled, handler, code, entry) =>
  box(
    'trak',
    full('tkhd', 0, enabled ? 3 : 2, new Uint8Array(80)),
    box('mdia', mdhd(code), hdlr(handler), box('minf', box('stbl', full('stsd', 0, 0, u(1, 4), entry)))),
  );
// E-AC-3 5.1: dec3 = data_rate 640 | 1 substream; fscod 0, bsid 16; acmod 7 (3/2), lfeon 1.
const dec3 = box('dec3', Uint8Array.of(0x14, 0x00, 0x20, 0x0f, 0x00));
// AAC: an ES descriptor whose DecoderConfig (tag 4) says object type 0x40 (MPEG-4 audio).
const esds = full('esds', 0, 0, Uint8Array.of(0x03, 0x19, 0x00, 0x01, 0x00, 0x04, 0x11, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x05, 0x02, 0x11, 0x90, 0x06, 0x01, 0x02));

test('MP4 with its index at the end: E-AC-3 5.1 (channels from dec3, not the "2" in the entry) and AAC', async () => {
  const moov = box(
    'moov',
    trak(true, 'vide', 'und', box('hvc1', new Uint8Array(78))),
    trak(true, 'soun', 'hin', audioEntry('ec-3', 2, dec3)),
    trak(false, 'soun', 'eng', audioEntry('mp4a', 2, esds)),
  );
  const file = concat(box('ftyp', text('isom'), u(0, 4), text('isommp42')), box('mdat', new Uint8Array(4096)), moov);
  assert.deepEqual(await sniffTracks(reader(file)), {
    container: 'mp4',
    tracks: [
      { order: 0, codec: 'eac3', channels: 6, language: 'hin', title: null, isDefault: true },
      { order: 1, codec: 'aac', channels: 2, language: 'eng', title: null, isDefault: false },
    ],
  });
});

test('files it does not understand give null instead of a guess (or an exception)', async () => {
  assert.equal(await sniffTracks(reader(text('RIFF\x10\x00\x00\x00AVI LIST'))), null, 'AVI');
  assert.equal(await sniffTracks(reader(new Uint8Array(0))), null, 'empty');
  assert.equal(await sniffTracks(reader(concat(ebmlHeader, Uint8Array.of(0x18, 0x53, 0x80, 0x67, 0x10)))), null, 'truncated Matroska');
  assert.equal(await sniffTracks(reader(box('ftyp', text('isom')))), null, 'MP4 without an index');
});
