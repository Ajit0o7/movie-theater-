// Policy for playing soundtracks the browser can't decode (Dolby, DTS…): which audio to convert
// next, what to drop, how to keep it on the picture, which track to play, and how to name it.
// Pure functions, unit-tested; soundtrack.js does the browser work.

const SLIVER = 0.05; // seconds: gaps this small count as continuous

/** The buffered range the playhead is in (a seek landing a sliver before one counts). */
function rangeAt(ranges, position) {
  return ranges.find(([start, end]) => position >= start - SLIVER && position < end - SLIVER) ?? null;
}

/**
 * The next stretch of audio to convert, or null when enough is ready.
 * @param ranges    converted audio, [[start, end]] sorted (SourceBuffer.buffered)
 * @param position  the movie's playhead (or seek target)
 * @param duration  movie length; NaN/Infinity when unknown
 * @param ahead     seconds to keep ready past the playhead
 * @param chunk     length of a regular chunk
 * @param first     length of the chunk that starts playback (short, so sound starts quickly)
 */
export function planChunk({ ranges, position, duration, ahead, chunk, first }) {
  const end = Number.isFinite(duration) ? duration : Infinity;
  let start = position;
  let length = first;
  let current = rangeAt(ranges, position);
  // Ranges separated by slivers play as one: follow them to the real end of what's ready.
  while (current) {
    const reach = current[1];
    const next = ranges.find(([s, e]) => Math.abs(s - reach) < SLIVER && e > reach);
    if (!next) break;
    current = [current[0], next[1]];
  }
  if (current) {
    if (current[1] - position >= ahead) return null;
    start = current[1];
    length = chunk;
  }
  if (start >= end - SLIVER) return null;
  const following = ranges.find(([s]) => s > start + SLIVER);
  length = Math.min(length, end - start, following ? following[0] - start : Infinity);
  return { start, duration: length };
}

/** Converted audio far from the playhead, to free the browser's audio buffer (about 12 MB). */
export function planEviction({ ranges, position, behind, ahead }) {
  const keepFrom = position - behind;
  const keepTo = position + ahead;
  const out = [];
  for (const [start, end] of ranges) {
    if (start < keepFrom) out.push([start, Math.min(end, keepFrom)]);
    if (end > keepTo) out.push([Math.max(start, keepTo), end]);
  }
  return out;
}

const HARD_DRIFT = 0.3; // seconds: jump
const SOFT_DRIFT = 0.015; // below this, leave it (the two clocks jitter by a few ms)
const RATE_GAIN = 0.4; // rate change per second of drift
const MAX_RATE_STEER = 0.04; // ±4%, pitch-preserved: inaudible

/** How the converted soundtrack catches up with the picture. */
export function syncAction({ audioTime, videoTime, videoRate }) {
  const drift = audioTime - videoTime;
  if (Math.abs(drift) >= HARD_DRIFT) return { seek: videoTime };
  if (Math.abs(drift) < SOFT_DRIFT) return { rate: videoRate };
  const steer = Math.max(-MAX_RATE_STEER, Math.min(MAX_RATE_STEER, drift * RATE_GAIN));
  return { rate: Math.round(videoRate * (1 - steer) * 1e4) / 1e4 };
}

/**
 * The track to play, like VLC: the language the viewer picked last time if the file has it,
 * otherwise the file's default track. Browsers instead silently play the first track they can
 * decode (often a dub, or nothing at all), so the choice needs converting whenever it isn't
 * that track.
 */
export function chooseTrack(tracks, { canPlay, preferredLanguage = null }) {
  if (!tracks.length) return null;
  const chosen =
    (preferredLanguage && tracks.find((t) => t.language === preferredLanguage)) || tracks.find((t) => t.isDefault) || tracks[0];
  const native = tracks.find((t) => canPlay(t.codec)) ?? null;
  return { track: chosen, convert: chosen !== native };
}

/** Audio tracks from `ffprobe -print_format json -show_streams -show_format`. */
export function tracksFromProbe(probe) {
  const audio = (probe?.streams ?? []).filter((s) => s.codec_type === 'audio');
  return {
    duration: Number(probe?.format?.duration) || NaN,
    tracks: audio.map((s, order) => ({
      index: s.index,
      order,
      codec: s.codec_name ?? 'unknown',
      profile: s.profile || null,
      channels: s.channels ?? null,
      sampleRate: Number(s.sample_rate) || null,
      language: s.tags?.language || null,
      title: s.tags?.title || null,
      isDefault: s.disposition?.default === 1,
    })),
  };
}

const CODEC_NAMES = {
  eac3: 'Dolby Digital Plus',
  ac3: 'Dolby Digital',
  truehd: 'Dolby TrueHD',
  mlp: 'Dolby TrueHD',
  dts: 'DTS',
  aac: 'AAC',
  opus: 'Opus',
  vorbis: 'Vorbis',
  flac: 'FLAC',
  mp3: 'MP3',
  mp2: 'MP2',
  alac: 'ALAC',
};
const CHANNELS = { 1: 'mono', 2: 'stereo', 6: '5.1', 7: '6.1', 8: '7.1' };

let languageNames = null;
function languageName(code) {
  if (!code || code === 'und' || code === 'zxx' || code === 'mis' || code === 'mul') return null;
  try {
    languageNames ??= new Intl.DisplayNames(['en'], { type: 'language' });
    return languageNames.of(code) || code;
  } catch {
    return code;
  }
}

export function codecName({ codec, profile }) {
  if (codec === 'dts' && profile && /^DTS/.test(profile)) return profile; // DTS-HD MA, DTS:X…
  if (codec?.startsWith('pcm_')) return 'PCM';
  return CODEC_NAMES[codec] ?? String(codec || 'Unknown').toUpperCase();
}

/** "Hindi · Dolby Digital Plus 5.1" */
export function describeTrack(t) {
  const channels = t.channels ? (CHANNELS[t.channels] ?? `${t.channels} ch`) : '';
  const format = [codecName(t), channels].filter(Boolean).join(' ');
  return [languageName(t.language), t.title, format].filter(Boolean).join(' · ');
}
