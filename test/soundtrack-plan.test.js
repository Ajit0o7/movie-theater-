import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseTrack, describeTrack, planChunk, planEviction, syncAction, tracksFromProbe } from '../public/js/soundtrack-plan.js';

const opts = { ahead: 60, chunk: 30, first: 8 };

test('nothing converted yet: a short first chunk from the playhead, so sound starts quickly', () => {
  assert.deepEqual(planChunk({ ranges: [], position: 0, duration: 1800, ...opts }), { start: 0, duration: 8 });
  assert.deepEqual(planChunk({ ranges: [], position: 734.5, duration: 1800, ...opts }), { start: 734.5, duration: 8 });
});

test('playing inside converted audio: the next chunk continues exactly where it ends', () => {
  assert.deepEqual(planChunk({ ranges: [[100, 108]], position: 101, duration: 1800, ...opts }), { start: 108, duration: 30 });
});

test('enough audio ahead of the playhead: nothing to do', () => {
  assert.equal(planChunk({ ranges: [[95, 170]], position: 100, duration: 1800, ...opts }), null);
});

test('a hole before later audio is filled exactly, without overlapping it', () => {
  assert.deepEqual(planChunk({ ranges: [[95, 130], [140, 300]], position: 100, duration: 1800, ...opts }), { start: 130, duration: 10 });
  assert.deepEqual(planChunk({ ranges: [[103, 200]], position: 100, duration: 1800, ...opts }), { start: 100, duration: 3 });
});

test('slivers between ranges count as continuous (no 20 ms conversions)', () => {
  assert.equal(planChunk({ ranges: [[95, 130], [130.02, 300]], position: 100, duration: 1800, ...opts }), null);
  assert.equal(planChunk({ ranges: [[130, 300]], position: 129.98, duration: 1800, ...opts }), null, 'a seek landing just before converted audio');
});

test('stops at the end of the movie', () => {
  assert.deepEqual(planChunk({ ranges: [[1785, 1795]], position: 1790, duration: 1800, ...opts }), { start: 1795, duration: 5 });
  assert.equal(planChunk({ ranges: [[1785, 1800]], position: 1790, duration: 1800, ...opts }), null);
  assert.equal(planChunk({ ranges: [], position: 1800, duration: 1800, ...opts }), null);
});

test('an unknown duration does not stop conversion', () => {
  assert.deepEqual(planChunk({ ranges: [[0, 8]], position: 2, duration: NaN, ...opts }), { start: 8, duration: 30 });
  assert.deepEqual(planChunk({ ranges: [], position: 5, duration: Infinity, ...opts }), { start: 5, duration: 8 });
});

test('eviction keeps a window around the playhead and drops the rest', () => {
  assert.deepEqual(planEviction({ ranges: [[0, 500]], position: 300, behind: 30, ahead: 90 }), [[0, 270], [390, 500]]);
  assert.deepEqual(planEviction({ ranges: [[280, 320]], position: 300, behind: 30, ahead: 90 }), [], 'all inside the window');
  assert.deepEqual(planEviction({ ranges: [[250, 320]], position: 300, behind: 30, ahead: 90 }), [[250, 270]]);
  assert.deepEqual(
    planEviction({ ranges: [[0, 50], [280, 330], [1000, 1100]], position: 300, behind: 30, ahead: 90 }),
    [[0, 50], [1000, 1100]],
  );
});

test('audio follows the video: big drift jumps, small drift is steered by rate, tiny drift is left alone', () => {
  assert.deepEqual(syncAction({ audioTime: 100.5, videoTime: 100, videoRate: 1 }), { seek: 100 });
  assert.deepEqual(syncAction({ audioTime: 99.5, videoTime: 100, videoRate: 1 }), { seek: 100 });
  assert.deepEqual(syncAction({ audioTime: 100.1, videoTime: 100, videoRate: 1 }), { rate: 0.96 }, 'ahead: slow down');
  assert.deepEqual(syncAction({ audioTime: 99.9, videoTime: 100, videoRate: 1 }), { rate: 1.04 }, 'behind: speed up');
  assert.deepEqual(syncAction({ audioTime: 100.2, videoTime: 100, videoRate: 1 }), { rate: 0.96 }, 'correction is capped');
  assert.deepEqual(syncAction({ audioTime: 99.975, videoTime: 100, videoRate: 1 }), { rate: 1.01 }, 'a lag you could still notice is steered away');
  assert.deepEqual(syncAction({ audioTime: 100.01, videoTime: 100, videoRate: 1 }), { rate: 1 }, 'clock jitter is not chased');
  assert.deepEqual(syncAction({ audioTime: 100, videoTime: 100, videoRate: 1.05 }), { rate: 1.05 }, 'mirrors the room sync nudging the video');
});

const track = (order, codec, extra = {}) => ({ order, index: order + 1, codec, channels: 6, language: null, title: null, isDefault: true, ...extra });
const playsAac = (codec) => codec === 'aac';

test('a Dolby-only file needs its soundtrack converted', () => {
  const tracks = [track(0, 'eac3', { language: 'hin' })];
  assert.deepEqual(chooseTrack(tracks, { canPlay: playsAac }), { track: tracks[0], convert: true });
});

test('a file whose sound the browser plays is left alone', () => {
  const tracks = [track(0, 'aac')];
  assert.deepEqual(chooseTrack(tracks, { canPlay: playsAac }), { track: tracks[0], convert: false });
});

test('like VLC, the default track plays even when the browser would pick another', () => {
  // Browsers silently skip the Dolby track and play the first one they can decode: English.
  const tracks = [track(0, 'eac3', { language: 'hin' }), track(1, 'aac', { language: 'eng' })];
  assert.deepEqual(chooseTrack(tracks, { canPlay: playsAac }), { track: tracks[0], convert: true });
  const flagged = [track(0, 'aac', { language: 'hin', isDefault: false }), track(1, 'aac', { language: 'eng' })];
  assert.deepEqual(chooseTrack(flagged, { canPlay: playsAac }), { track: flagged[1], convert: true });
});

test('the language picked last time wins when the file has it', () => {
  const tracks = [track(0, 'aac', { language: 'hin' }), track(1, 'aac', { language: 'tam' })];
  assert.deepEqual(chooseTrack(tracks, { canPlay: playsAac, preferredLanguage: 'tam' }), { track: tracks[1], convert: true });
  assert.deepEqual(chooseTrack(tracks, { canPlay: playsAac, preferredLanguage: 'jpn' }), { track: tracks[0], convert: false });
});

test('no audio tracks: nothing to choose', () => {
  assert.equal(chooseTrack([], { canPlay: playsAac }), null);
});

test('tracks read from ffprobe keep their stream index for -map and their order among audio tracks', () => {
  const probe = {
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'hevc', start_time: '0.000000', disposition: { default: 1 } },
      { index: 1, codec_type: 'audio', codec_name: 'eac3', channels: 6, sample_rate: '48000', start_time: '0.032000', tags: { language: 'hin', title: '' }, disposition: { default: 1 } },
      { index: 2, codec_type: 'subtitle', codec_name: 'subrip' },
      { index: 3, codec_type: 'audio', codec_name: 'dts', profile: 'DTS-HD MA', channels: 8, sample_rate: '96000', tags: { language: 'eng', title: 'Commentary' }, disposition: { default: 0 } },
    ],
    format: { duration: '12675.680000', start_time: '0.000000' },
  };
  assert.deepEqual(tracksFromProbe(probe), {
    duration: 12675.68,
    tracks: [
      { index: 1, order: 0, codec: 'eac3', profile: null, channels: 6, sampleRate: 48000, language: 'hin', title: null, isDefault: true },
      { index: 3, order: 1, codec: 'dts', profile: 'DTS-HD MA', channels: 8, sampleRate: 96000, language: 'eng', title: 'Commentary', isDefault: false },
    ],
  });
});

test('track labels say the language, format and channels in words', () => {
  assert.equal(describeTrack({ codec: 'eac3', channels: 6, language: 'hin' }), 'Hindi · Dolby Digital Plus 5.1');
  assert.equal(describeTrack({ codec: 'ac3', channels: 2, language: 'eng', title: 'Director’s commentary' }), 'English · Director’s commentary · Dolby Digital stereo');
  assert.equal(describeTrack({ codec: 'dts', profile: 'DTS-HD MA', channels: 8, language: 'und' }), 'DTS-HD MA 7.1', '"und" is no language at all');
  assert.equal(describeTrack({ codec: 'truehd', channels: 8 }), 'Dolby TrueHD 7.1');
  assert.equal(describeTrack({ codec: 'aac', channels: 1, language: 'tam' }), 'Tamil · AAC mono');
  assert.equal(describeTrack({ codec: 'pcm_s24le', channels: 2 }), 'PCM stereo');
  assert.equal(describeTrack({ codec: 'wmapro', channels: 3 }), 'WMAPRO 3 ch');
});
