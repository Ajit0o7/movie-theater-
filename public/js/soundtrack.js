// Plays a movie's soundtrack when the browser can't: Dolby Digital (AC-3), Dolby Digital Plus
// (E-AC-3), DTS, TrueHD… Browsers silently drop those tracks and play the picture alone, while
// VLC has its own decoders. Here ffmpeg (WebAssembly, in a worker) converts the track to
// lossless FLAC in short chunks just ahead of the playhead, and a hidden <audio> element plays
// them through MediaSource, locked to the <video>: play, pause, seeks, buffering and the
// room's ±5% sync nudges are all followed. It also plays tracks the browser won't switch to
// (a second language).

import { planChunk, planEviction, syncAction, tracksFromProbe } from './soundtrack-plan.js';

const FLAC_MP4 = 'audio/mp4; codecs="flac"';
const CORE = {
  coreURL: new URL('/vendor/ffmpeg/ffmpeg-core.js', location.origin).href,
  wasmURL: new URL('/vendor/ffmpeg/ffmpeg-core.wasm', location.origin).href,
};
const FIRST_CHUNK = 6; // seconds: sound within about half a second of opening or seeking
const CHUNK = 30;
const AHEAD = 60;
const BEHIND = 15; // kept for jumping back a little
const BUFFER_BUDGET = 9 * 1024 * 1024; // Chrome keeps about 12 MB of audio per MediaSource
const TICK_MS = 250;
const SETTLE_MS = 1200; // Chrome corrects a starting <audio>'s clock by ~25 ms after about a second
const RELAND = 0.05; // seconds off after a start or jump that are worth a second jump
const MAX_FAILURES = 3; // refused chunks in a row before giving up
const CALL_TIMEOUT_MS = 90_000; // a chunk takes well under a second
const LOAD_TIMEOUT_MS = 300_000; // the first load downloads 10 MB

export function canConvertSoundtracks() {
  return typeof Worker === 'function' && typeof WebAssembly === 'object' && Boolean(globalThis.MediaSource?.isTypeSupported?.(FLAC_MP4));
}

/** Request/response over a module worker running soundtrack-worker.js. */
class Converter {
  #worker = new Worker(new URL('./soundtrack-worker.js', import.meta.url), { type: 'module' });
  #calls = new Map();
  #next = 1;
  constructor() {
    this.#worker.onmessage = ({ data: { id, result, error, fatal } }) => {
      const call = this.#calls.get(id);
      this.#calls.delete(id);
      if (!call) return;
      if (error) call.reject(Object.assign(new Error(error), { fatal }));
      else call.resolve(result);
    };
    this.#worker.onerror = (event) => {
      event.preventDefault();
      this.#failAll(new Error(event.message || 'The sound converter stopped'));
    };
  }
  call(type, args, timeout = CALL_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const id = this.#next++;
      // A worker the browser killed (out of memory, say) never answers: count that as a crash.
      const watchdog = setTimeout(() => {
        if (!this.#calls.delete(id)) return;
        reject(Object.assign(new Error('the sound converter stopped responding.'), { fatal: true }));
      }, timeout);
      this.#calls.set(id, {
        resolve: (value) => (clearTimeout(watchdog), resolve(value)),
        reject: (err) => (clearTimeout(watchdog), reject(err)),
      });
      this.#worker.postMessage({ id, type, args });
    });
  }
  terminate() {
    this.#worker.terminate();
    this.#failAll(new Error('stopped'));
  }
  #failAll(err) {
    for (const call of this.#calls.values()) call.reject(Object.assign(err, { fatal: true }));
    this.#calls.clear();
  }
}

export class Soundtrack extends EventTarget {
  #video;
  #file;
  #track; // { order, codec, channels, … } from the header sniffer (order = index among audio tracks)
  #audio = new Audio();
  #mediaSource = null;
  #objectUrl = null;
  #buffer = null; // SourceBuffer
  #converter = null;
  #info = null; // the track as ffprobe sees it (sample rate)
  #timer = null;
  #busy = false;
  #destroyed = false;
  #restarts = 0;
  #convertedSinceRestart = 0;
  #failures = 0;
  #audioEnd = Infinity; // learned when the soundtrack stops before the picture does
  #bytesPerSecond = 90_000; // FLAC stereo, refined as chunks arrive
  #lead = 0.1; // seconds the <audio> takes to start sounding, learned from each start or jump
  #settleUntil = 0;
  #relanded = false;
  #state = 'idle';
  #listeners = [];

  constructor({ video, file, track }) {
    super();
    this.#video = video;
    this.#file = file;
    this.#track = track;
    this.#audio.preload = 'auto';
  }

  /** The <audio> element playing the converted sound (for volume and for streaming it). */
  get audio() {
    return this.#audio;
  }
  /** 'loading' | 'converting' (no sound at the playhead yet) | 'ready' | 'error' */
  get state() {
    return this.#state;
  }
  /** Seconds of converted sound ready past the playhead. */
  get readyAhead() {
    const t = this.#video.currentTime;
    const range = this.#ranges().find(([s, e]) => t >= s - 0.05 && t < e);
    return range ? range[1] - t : 0;
  }

  async start() {
    try {
      this.#setState('loading');
      this.#mediaSource = new MediaSource();
      this.#objectUrl = URL.createObjectURL(this.#mediaSource);
      this.#audio.src = this.#objectUrl;
      await new Promise((resolve) => this.#mediaSource.addEventListener('sourceopen', resolve, { once: true }));
      if (this.#destroyed) return;
      this.#buffer = this.#mediaSource.addSourceBuffer(FLAC_MP4);
      await this.#startConverter();
      if (this.#destroyed) return;
      for (const type of ['play', 'pause', 'playing', 'waiting', 'seeking', 'seeked', 'ratechange', 'durationchange', 'loadedmetadata']) {
        const handler = () => this.#tick();
        this.#video.addEventListener(type, handler);
        this.#listeners.push([type, handler]);
      }
      this.#timer = setInterval(() => this.#tick(), TICK_MS);
      this.#setState('converting');
      this.#tick();
    } catch (err) {
      if (!this.#destroyed) this.#fail(err);
    }
  }

  destroy() {
    this.#destroyed = true;
    clearInterval(this.#timer);
    for (const [type, handler] of this.#listeners) this.#video.removeEventListener(type, handler);
    this.#converter?.terminate();
    this.#audio.pause();
    this.#audio.removeAttribute('src');
    this.#audio.load();
    if (this.#objectUrl) URL.revokeObjectURL(this.#objectUrl);
  }

  /** After the viewer taps "start playback" (autoplay was blocked). */
  unblock() {
    if (!this.#video.paused) this.#audio.play().catch(() => {});
  }

  async #startConverter() {
    this.#converter?.terminate();
    this.#converter = new Converter();
    await this.#converter.call('load', CORE, LOAD_TIMEOUT_MS);
    await this.#converter.call('open', { file: this.#file });
    const { tracks } = tracksFromProbe(await this.#converter.call('probe'));
    // The header sniffer and ffmpeg list tracks in the same order; trust ffmpeg's details.
    const info = tracks[this.#track.order];
    if (!info) throw Object.assign(new Error(tracks.length ? 'this file has no such audio track.' : 'this file has no sound track.'), { final: true });
    this.#info = info;
  }

  #setState(state, message = '') {
    if (this.#state === state && !message) return;
    this.#state = state;
    this.dispatchEvent(new CustomEvent('status', { detail: { state, message } }));
  }

  #fail(err) {
    this.#setState('error', err?.message || 'The sound could not be converted.');
    clearInterval(this.#timer);
    this.#audio.pause();
    this.#converter?.terminate(); // frees ffmpeg's memory; nothing more will be converted
    this.#converter = null;
  }

  #ranges() {
    try {
      const b = this.#buffer?.buffered;
      return b ? Array.from({ length: b.length }, (_, i) => [b.start(i), b.end(i)]) : [];
    } catch {
      return []; // the MediaSource closed (the audio element was reset)
    }
  }

  #covers(t, length) {
    return this.#ranges().some(([s, e]) => t >= s - 0.05 && t + length <= e + 0.02);
  }

  /** Seconds to keep converted ahead: at most what fits the browser's audio buffer. */
  #ahead() {
    const fits = BUFFER_BUDGET / this.#bytesPerSecond - BEHIND - CHUNK;
    return Math.max(FIRST_CHUNK * 2, Math.min(AHEAD, fits));
  }

  #end() {
    const d = this.#video.duration;
    return Math.min(Number.isFinite(d) ? d : Infinity, this.#audioEnd);
  }

  #tick() {
    if (this.#destroyed || !this.#buffer || this.#state === 'error') return;
    const d = this.#video.duration;
    if (Number.isFinite(d) && this.#mediaSource.readyState === 'open' && !this.#buffer.updating && !(this.#mediaSource.duration >= d)) {
      try {
        this.#mediaSource.duration = d; // lets the audio element seek anywhere in the film
      } catch {
        /* buffered audio runs past the picture: keep the longer duration */
      }
    }
    this.#follow();
    this.#pump();
  }

  /** Keeps the <audio> on the <video>'s clock. */
  #follow() {
    const video = this.#video;
    const audio = this.#audio;
    const t = video.currentTime;
    const moving = !video.paused && !video.ended && !video.seeking && video.readyState >= 3;
    const end = this.#end();
    const ready = this.#covers(t, Math.max(0, Math.min(0.3, end - t - 0.05)));
    if (ready) this.#setState('ready');
    else if (t < end - 0.1) this.#setState('converting');
    if (!moving || !ready) {
      if (!audio.paused) audio.pause();
      this.#settleUntil = 0;
      this.#relanded = false;
      // Parked on the picture, so playback restarts in place.
      if (ready && !audio.seeking && Math.abs(audio.currentTime - t) > 0.05) audio.currentTime = t;
      return;
    }
    if (audio.paused) {
      this.#jump(t);
      audio.playbackRate = video.playbackRate;
      audio.play().catch((err) => {
        if (err?.name === 'NotAllowedError') this.dispatchEvent(new Event('blocked'));
      });
      return;
    }
    if (audio.seeking) return;
    if (this.#settleUntil) {
      // Just started or jumped: let it settle, then learn how far off it landed. Far off (the
      // first start on a device, say): jump again with what was learned instead of steering
      // for seconds; once only, so a jittery clock can't make it hop.
      if (performance.now() < this.#settleUntil) return;
      this.#settleUntil = 0;
      const missed = audio.currentTime - t; // negative: the sound started late
      this.#lead = Math.max(0, Math.min(0.5, this.#lead - missed));
      if (Math.abs(missed) > RELAND && !this.#relanded) {
        this.#relanded = true;
        return this.#jump(t);
      }
      this.#relanded = false;
    }
    const action = syncAction({ audioTime: audio.currentTime, videoTime: t, videoRate: video.playbackRate });
    if ('seek' in action) this.#jump(action.seek);
    else if (Math.abs(audio.playbackRate - action.rate) > 0.001) audio.playbackRate = action.rate;
  }

  /**
   * Puts the sound at movie time `t`. A starting or seeking <audio> needs a moment before it
   * sounds (~0.2 s), while the picture keeps moving, so it aims that far ahead.
   */
  #jump(t) {
    this.#audio.currentTime = Math.min(t + this.#lead, Math.max(t, this.#end() - 0.05));
    this.#settleUntil = performance.now() + SETTLE_MS;
  }

  /** Converts the next stretch of sound the playhead needs, one chunk at a time. */
  async #pump() {
    if (this.#busy || !this.#info || this.#video.readyState < 1) return;
    const plan = planChunk({ ranges: this.#ranges(), position: this.#video.currentTime, duration: this.#end(), ahead: this.#ahead(), chunk: CHUNK, first: FIRST_CHUNK });
    if (!plan) return;
    // ffmpeg seeks Matroska to the millisecond: whole-millisecond boundaries (48 samples at
    // 48 kHz) keep consecutive chunks sample-exact.
    const start = Math.round(plan.start * 1000) / 1000;
    const duration = Math.round((plan.start + plan.duration) * 1000) / 1000 - start;
    if (duration < 0.001) return;
    this.#busy = true;
    try {
      const bytes = await this.#converter.call('convert', { stream: this.#track.order, start, duration, sampleRate: this.#info.sampleRate });
      if (this.#destroyed) return;
      if (bytes.length > 1024) {
        this.#bytesPerSecond = 0.7 * this.#bytesPerSecond + 0.3 * (bytes.length / duration);
        await this.#evict(this.#video.currentTime);
        await this.#append(bytes, start);
      }
      if (!this.#covers(start, Math.min(0.5, duration / 2))) {
        this.#audioEnd = start; // nothing came back: the soundtrack ends here
      }
      this.#failures = 0;
      this.#convertedSinceRestart++;
    } catch (err) {
      if (this.#destroyed) return;
      await this.#recover(err);
    } finally {
      this.#busy = false;
    }
    if (!this.#destroyed) setTimeout(() => this.#tick(), 0);
  }

  async #recover(err) {
    this.#failures++;
    if (err?.final) return this.#fail(err);
    if (err?.fatal) {
      // The converter crashed: start a fresh one, unless a fresh one crashed before converting
      // anything (then this file breaks it every time).
      if (this.#restarts > 0 && this.#convertedSinceRestart === 0) return this.#fail(new Error('the sound converter keeps stopping on this file.'));
      this.#restarts++;
      this.#convertedSinceRestart = 0;
      try {
        await this.#startConverter();
      } catch (restartError) {
        return this.#fail(restartError);
      }
      return;
    }
    if (this.#failures >= MAX_FAILURES) return this.#fail(new Error(`The sound couldn’t be converted: ${err.message}`));
    await new Promise((resolve) => setTimeout(resolve, 1000 * this.#failures));
  }

  #bufferOp(run) {
    return new Promise((resolve, reject) => {
      const buffer = this.#buffer;
      const done = () => {
        buffer.removeEventListener('updateend', done);
        buffer.removeEventListener('error', failed);
        resolve();
      };
      const failed = () => {
        buffer.removeEventListener('updateend', done);
        buffer.removeEventListener('error', failed);
        reject(new Error('The browser rejected a piece of converted sound.'));
      };
      buffer.addEventListener('updateend', done);
      buffer.addEventListener('error', failed);
      try {
        run(buffer);
      } catch (err) {
        buffer.removeEventListener('updateend', done);
        buffer.removeEventListener('error', failed);
        reject(err);
      }
    });
  }

  async #evict(position, { behind = BEHIND, ahead = this.#ahead() + CHUNK } = {}) {
    for (const [start, end] of planEviction({ ranges: this.#ranges(), position, behind, ahead })) {
      if (end - start > 0.01) await this.#bufferOp((b) => b.remove(start, end));
    }
  }

  async #append(bytes, offset) {
    const write = () =>
      this.#bufferOp((b) => {
        b.timestampOffset = offset;
        b.appendBuffer(bytes);
      });
    try {
      await write();
    } catch (err) {
      if (err?.name !== 'QuotaExceededError') throw Object.assign(err, { fatal: false });
      // Full: keep only what is right around the playhead, then try once more.
      this.#bytesPerSecond *= 1.5;
      await this.#evict(this.#video.currentTime, { behind: 2, ahead: CHUNK });
      await write();
    }
  }
}
