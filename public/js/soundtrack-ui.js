// Sound for movie files whose audio the browser can't play, and the audio track picker.
//
// When a file is opened, its header is read (a few KB, instantly) to list the audio tracks.
// The track VLC would play (the language picked last time, else the file's default) is played
// by the browser when it can; otherwise it is converted as the movie plays (soundtrack.js).
// If the header can't be read, the first few seconds of playback tell: no decoded audio means
// it needs converting.

import { fileSource, sniffTracks } from './media-sniff.js';
import { captureElement } from './media.js';
import { Soundtrack, canConvertSoundtracks } from './soundtrack.js';
import { chooseTrack, codecName, describeTrack } from './soundtrack-plan.js';
import { $, h } from './util.js';

// What to ask canPlayType about each codec (the container doesn't matter for this question).
const PLAYABLE_TYPES = {
  aac: 'audio/mp4; codecs="mp4a.40.2"',
  mp3: 'audio/mpeg',
  opus: 'audio/webm; codecs="opus"',
  vorbis: 'audio/webm; codecs="vorbis"',
  flac: 'audio/flac',
  alac: 'audio/mp4; codecs="alac"',
  ac3: 'audio/mp4; codecs="ac-3"',
  eac3: 'audio/mp4; codecs="ec-3"',
  dts: 'audio/mp4; codecs="dtsc"',
  truehd: 'audio/mp4; codecs="mlpa"',
  pcm: 'audio/wav; codecs="1"',
  pcm_s16le: 'audio/wav; codecs="1"',
  pcm_f32le: 'audio/wav; codecs="3"',
};
const LOADING_NOTICE_MS = 2000;

/**
 * @param {object} ctx
 * @param {HTMLVideoElement} ctx.player
 * @param {(msg: string, opts?: object) => void} ctx.toast
 * @param {() => string|null} ctx.getLanguage   language the viewer picked last time
 * @param {(lang: string) => void} ctx.setLanguage
 * @param {() => void} ctx.onChange             which sound plays (or its stream track) changed
 * @param {() => void} ctx.onBlocked            the browser wants a tap before playing sound
 */
export function setupSoundtracks(ctx) {
  const { player } = ctx;
  let current = null; // { key, file, tracks, choice, soundtrack, capture, monitor, announced, unplayable }

  const browserPlays = (codec) => {
    const type = PLAYABLE_TYPES[codec] ?? (codec?.startsWith('pcm_') ? PLAYABLE_TYPES.pcm : null);
    return Boolean(type) && player.canPlayType(type) !== '';
  };
  /** The track the browser itself plays: the first one it can decode. */
  const nativeTrack = () => current?.tracks?.find((t) => browserPlays(t.codec)) ?? null;

  function load(key, file) {
    if (current?.key === key) return;
    clear();
    const entry = { key, file, tracks: null, choice: null, soundtrack: null, capture: null, monitor: null, announced: false, unplayable: false };
    current = entry;
    render();
    sniffTracks(fileSource(file)).then((result) => {
      if (current !== entry) return;
      entry.tracks = result?.tracks ?? null;
      if (!entry.tracks?.length) return render(); // unreadable header: playback will tell
      const choice = chooseTrack(entry.tracks, { canPlay: browserPlays, preferredLanguage: ctx.getLanguage() });
      select(choice.track, { convert: choice.convert });
    });
  }

  function clear() {
    if (!current) return;
    stopSoundtrack();
    current = null;
    render();
    ctx.onChange();
  }

  function stopSoundtrack() {
    if (!current?.soundtrack) return;
    current.soundtrack.destroy();
    current.capture?.stream.getTracks().forEach((t) => t.stop());
    if (current.monitor) current.monitor.srcObject = null;
    Object.assign(current, { soundtrack: null, capture: null, monitor: null });
  }

  function select(track, { convert }) {
    const entry = current;
    entry.choice = track;
    entry.unplayable = false;
    stopSoundtrack();
    if (convert) {
      if (!canConvertSoundtracks()) {
        entry.unplayable = true;
        ctx.toast(
          `This movie’s sound (${describeTrack(track)}) can’t play in this browser, and it can’t convert it either. Chrome, Edge or Firefox on a computer or Android can.`,
          { tone: 'warn', duration: 12000 },
        );
      } else {
        const soundtrack = new Soundtrack({ video: player, file: entry.file, track });
        entry.soundtrack = soundtrack;
        const loadingTimer = setTimeout(() => {
          if (soundtrack.state === 'loading') ctx.toast('Getting the sound converter ready (about 10 MB, only the first time)…', { duration: 5000 });
        }, LOADING_NOTICE_MS);
        soundtrack.addEventListener('status', ({ detail }) => {
          if (current?.soundtrack !== soundtrack) return;
          if (detail.state !== 'loading') clearTimeout(loadingTimer);
          if (detail.state === 'error') {
            ctx.toast(`Couldn’t play this movie’s sound: ${detail.message}`, { tone: 'error', duration: 12000 });
            ctx.onChange(); // fall back to the browser's own sound, if any
          }
          render();
        });
        soundtrack.addEventListener('blocked', () => ctx.onBlocked());
        soundtrack.start();
        if (!entry.announced && !browserPlays(track.codec) && track.codec !== 'unknown') {
          entry.announced = true;
          ctx.toast(`This movie’s sound is ${codecName(track)}, which browsers can’t play, so it’s converted as you watch.`, { duration: 7000 });
        }
      }
    }
    ctx.onChange();
    render();
  }

  /** The viewer picked a track in the mixer. */
  function pick(order) {
    const track = current?.tracks?.find((t) => t.order === order);
    if (!track || track === current.choice) return;
    if (track.language && track.language !== 'und') ctx.setLanguage(track.language);
    select(track, { convert: track !== nativeTrack() });
  }

  /**
   * Playback showed no decoded audio. When the header couldn't be read (or the browser
   * claimed a codec it then didn't play), convert the first audio track.
   * @returns true when that's being handled here
   */
  function noSoundDetected() {
    if (!current) return false;
    if (current.soundtrack || current.unplayable) return true; // being converted, or already explained
    if (current.tracks && !current.tracks.length) {
      ctx.toast('This file has no sound track.', { duration: 5000 });
      return true;
    }
    if (!canConvertSoundtracks()) return false;
    const track = current.choice ?? { order: 0, codec: 'unknown', channels: null, language: null, title: null, isDefault: true };
    select(track, { convert: true });
    return true;
  }

  // ---- what room.js needs -------------------------------------------------------------

  /** A converted soundtrack plays instead of the video's own sound. */
  const active = () => Boolean(current?.soundtrack) && current.soundtrack.state !== 'error';

  function applyVolume(volume, muted) {
    const audio = active() ? current.soundtrack.audio : null;
    if (!audio) return;
    audio.volume = volume;
    audio.muted = muted;
    if (current.monitor) current.monitor.volume = volume;
  }

  /** The converted sound as a track to stream to the room ("Stream a file"). */
  function captureTrack() {
    if (!active()) return null;
    if (!current.capture) {
      const entry = current;
      entry.capture = captureElement(entry.soundtrack.audio);
      if (!entry.capture) return null;
      entry.capture.stream.addEventListener('addtrack', () => current === entry && ctx.onChange());
      if (entry.capture.needsMonitor) {
        // Firefox silences an element it captures: play the captured sound back here.
        entry.monitor = new Audio();
        entry.monitor.srcObject = entry.capture.stream;
        entry.monitor.play().catch(() => {});
      }
    }
    return current.capture.stream.getAudioTracks()[0] ?? null;
  }

  function unblock() {
    current?.soundtrack?.unblock();
  }

  function statsLine() {
    if (!current?.choice) return null;
    const label = describeTrack(current.choice);
    if (!current.soundtrack) return `${label} (played by the browser)`;
    const s = current.soundtrack;
    if (s.state === 'error') return `${label}: conversion failed`;
    if (s.state === 'loading') return `${label}: starting the converter…`;
    return `${label} → converted here · ${Math.floor(s.readyAhead)} s ready`;
  }

  // ---- mixer UI -----------------------------------------------------------------------

  const block = $('#audio-tracks-block');
  const list = $('#audio-tracks');
  const status = $('#audio-track-status');
  list.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-order]');
    if (btn) pick(Number(btn.dataset.order));
  });

  function statusText() {
    const choice = current.choice;
    if (current.unplayable) return 'This browser can’t play or convert this track.';
    if (!current.soundtrack) return 'Played by the browser.';
    const state = current.soundtrack.state;
    if (state === 'error') return 'This track couldn’t be converted.';
    if (state === 'loading') return 'Starting the converter…';
    if (state === 'converting') return 'Converting the sound for this browser…';
    if (choice && !browserPlays(choice.codec) && choice.codec !== 'unknown') return `${codecName(choice)} isn’t built into browsers, so it’s converted here as you watch.`;
    return 'Browsers only play a file’s first audio track, so this one is converted here as you watch.';
  }

  function render() {
    const tracks = current?.tracks ?? (current?.soundtrack ? [current.choice] : []);
    block.hidden = !(tracks.length > 1 || current?.soundtrack || current?.unplayable);
    if (block.hidden) return;
    list.replaceChildren(
      ...tracks.map((t) =>
        h('button', {
          type: 'button',
          role: 'radio',
          'aria-checked': String(t === current.choice),
          'data-order': String(t.order),
          text: t.codec === 'unknown' ? 'Main audio track' : describeTrack(t),
        }),
      ),
    );
    status.textContent = statusText();
  }

  return { load, clear, noSoundDetected, applyVolume, captureTrack, unblock, statsLine, get active() { return active(); } };
}
