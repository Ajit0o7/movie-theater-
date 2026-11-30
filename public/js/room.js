// Theater page controller: joins the room, wires media, sync, cameras, chat and HUD.

import { Ambilight } from './ambilight.js';
import { CameraDeck, SpeakingDetector } from './cameras.js';
import { ChatDrawer } from './chat.js';
import { Danmaku } from './danmaku.js';
import { PopOut, canPopOut } from './pip.js';
import {
  DEFAULT_PRESET,
  STREAM_PRESETS,
  applyDisplayPreset,
  canCaptureElement,
  canShareScreen,
  captureDisplay,
  captureElement,
  getCameraTrack,
  getMicTrack,
  resolutionLabel,
} from './media.js';
import { REACTIONS, Reactions } from './reactions.js';
import { PhoneLink } from './phone-link.js';
import { MOVIE_JITTER_BUFFER_MS, PeerManager, meshBudget } from './rtc.js';
import { DEFAULT_SUB_STYLE, setupSubtitles } from './subtitles-ui.js';
import { setupSoundtracks } from './soundtrack-ui.js';
import { TimelineMoments } from './moments.js';
import { SpatialVoices } from './spatial.js';
import { LaserLayer, setupLaserInput } from './laser.js';
import { IDENTITY, containBox, fillTransform, transformBox } from './geometry.js';
import { isTouch, setupTouchGestures } from './gestures.js';
import { CinemaSync, ClockSync } from './sync.js';
import { $, $$, clamp, formatTime, h, icon, storage, toast } from './util.js';
import { checkVideoLink } from './links.js';
import { YouTubeVideo, parseYouTubeUrl, youtubeQualityLabel } from './youtube.js';

const roomId = decodeURIComponent(location.pathname.split('/').filter(Boolean).pop() || '').toLowerCase();
const player = $('#player');
const deck = new CameraDeck($('#cameras'));
const detector = new SpeakingDetector();

// Camera layout is shared by the whole room: whatever this user does to a tile is sent to
// everyone (their own tile is keyed 'self' locally, but by socket id on the wire).
deck.onLayout = (key, { fx, fy, size, final }) => {
  if (!session || !socket?.connected) return;
  socket.emit('cam:layout', { id: key === 'self' ? session.selfId : key, cam: { fx, fy, size } });
};
const ambilight = new Ambilight(player, $('#ambilight'), { getBox: pictureBox, onCrop: () => layoutPicture() });

const settings = {
  movieVolume: 1,
  voiceVolume: 1,
  ambilight: true,
  spatial: false,
  fill: false, // zoom the picture to cover the screen (pinch / Z)
  danmaku: false, // chat messages float across the movie
  brightness: 1, // dimming from a swipe on the left half (0.2–1)
  quality: DEFAULT_PRESET,
  audioLanguage: null, // the audio track language picked last time (e.g. 'hin'), like VLC's preference
  ...storage.get('cinema.settings', {}),
};
settings.subStyle = { ...DEFAULT_SUB_STYLE, ...settings.subStyle };
if (!STREAM_PRESETS[settings.quality]) settings.quality = DEFAULT_PRESET;
const currentPreset = () => STREAM_PRESETS[settings.quality];

// The thing actually playing: the <video> element, or the YouTube adapter.
let yt = null;
const media = () => yt ?? player;
let zoom = IDENTITY; // fill mode's transform of the picture

/**
 * The movie time this viewer is looking at, for subtitles. A guest watching a host's
 * stream sees it after the playout buffer plus encode/network delay, so subtitles lag
 * the room clock by the same amount. A screen share has no timeline.
 */
const STREAM_VIEW_DELAY_S = MOVIE_JITTER_BUFFER_MS / 1000 + 0.2;
function viewerTime() {
  const sync = session?.sync;
  const type = sync?.source.type;
  if (!sync || type === 'none' || type === 'screen' || !type) return null;
  if (type === 'stream' && !sync.isOwner) return Math.max(0, sync.expectedTime() - (sync.state?.playing ? STREAM_VIEW_DELAY_S : 0));
  return sync.localTime();
}


const local = {
  name: '',
  camTrack: null,
  micTrack: null,
  own: null, // media this client is the source of: { key, type, url?, file?, display?, capture?, monitor? }
  localCopy: null, // { key, url, file } for 'local' sources
};

// Movie files whose sound the browser can't play (Dolby, DTS…) get it converted as they play,
// and files with several audio tracks get a picker in the mixer.
const soundtracks = setupSoundtracks({
  player,
  toast,
  getLanguage: () => settings.audioLanguage,
  setLanguage: (lang) => {
    settings.audioLanguage = lang;
    storage.set('cinema.settings', settings);
  },
  onChange: () => {
    applyMovieVolume();
    publishOwnStream();
  },
  onBlocked: () => ($('#unblock').hidden = false),
});

let socket = null;

// Identifies this browser tab across reconnects, so after a Wi-Fi switch or laptop sleep the
// server can drop our old, not-yet-timed-out connection instead of showing a ghost copy of us.
const makeClientId = () => `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
let clientId = (() => {
  try {
    let id = sessionStorage.getItem('cinema.clientId');
    if (!id) sessionStorage.setItem('cinema.clientId', (id = makeClientId()));
    return id;
  } catch {
    return makeClientId();
  }
})();
// "Duplicate tab" copies sessionStorage. If another open tab already uses this id, take a
// new one, otherwise the two tabs would replace each other's connection.
try {
  const tabs = new BroadcastChannel('cinema-tabs');
  tabs.onmessage = ({ data }) => {
    if (data?.type === 'probe' && data.id === clientId) tabs.postMessage({ type: 'taken', id: clientId });
    else if (data?.type === 'taken' && data.id === clientId) {
      clientId = makeClientId();
      try {
        sessionStorage.setItem('cinema.clientId', clientId);
      } catch {
        /* storage unavailable */
      }
    }
  };
  tabs.postMessage({ type: 'probe', id: clientId });
} catch {
  /* BroadcastChannel unavailable */
}
let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
let relayConfigured = false;

/** Fetched on every (re)connect: TURN credentials from the server are short-lived. */
async function loadIceConfig() {
  try {
    const res = await fetch('/api/config', { cache: 'no-store' });
    const cfg = await res.json();
    if (Array.isArray(cfg.iceServers) && cfg.iceServers.length) iceServers = cfg.iceServers;
    relayConfigured = Boolean(cfg.relay);
  } catch {
    /* keep the previous servers (or the STUN default) */
  }
}
let session = null; // per-connection: { selfId, rtc, sync, chat, reactions, peers, remoteStreams }
let joinedOnce = false;
let statsOpen = false;

// Subtitles (and other overlays) sit just above the control bar, whose height varies.
function measureHud() {
  const hud = $('#hud');
  const height = hud.offsetHeight - parseFloat(getComputedStyle(hud).paddingTop);
  document.documentElement.style.setProperty('--hud-h', `${Math.round(height)}px`);
}
measureHud();
window.addEventListener('resize', () => {
  measureHud();
  layoutPicture();
});
player.addEventListener('resize', layoutPicture); // new video, or a stream changed resolution

// Each friend's voice panned toward their camera tile (opt-in; best with headphones).
const spatial = new SpatialVoices({ getContext: () => detector.ensureContext() });

const videoSize = () => (yt ? [16, 9] : player.videoWidth ? [player.videoWidth, player.videoHeight] : null);

// Fit shows the whole picture; fill zooms it (minus any black bars baked into the file) to
// cover the screen. It's a CSS transform, so the 4K video itself is never re-rendered.
function layoutPicture() {
  const size = videoSize();
  zoom = settings.fill && size ? fillTransform(innerWidth, innerHeight, ...size, yt ? undefined : ambilight.crop) : IDENTITY;
  const transform = zoom === IDENTITY ? '' : `translate(${zoom.tx.toFixed(1)}px, ${zoom.ty.toFixed(1)}px) scale(${zoom.s.toFixed(4)})`;
  player.style.transform = transform;
  $('#yt-host').style.transform = transform;
  ambilight.relayout();
}

// Where the picture is on screen (inside any letterbox bars, zoomed when filling), so a laser
// point lands on the same spot of the movie for everyone, whatever their screen size.
function pictureBox() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const size = videoSize();
  if (!size) return { x: 0, y: 0, w, h };
  return transformBox(containBox(w, h, ...size), zoom, w, h);
}
const laserLayer = new LaserLayer($('#laser-layer'), { getBox: pictureBox });
const laser = setupLaserInput({
  stage: $('#stage'),
  getBox: pictureBox,
  isStageTarget: (target) => Boolean(target.closest?.('#stage')) && !document.querySelector('dialog[open]'),
  onLocal: (pts) => laserLayer.add('self', local.name, pts),
  onPoints: (pts) => socket?.connected && socket.emit('laser', { pts }),
});
function toggleLaser() {
  const on = laser.toggle();
  $('#laser-btn').classList.toggle('on', on);
  toast(on ? 'Laser on: press and drag over the movie (or hold Alt and move the mouse). P to turn off.' : 'Laser off', { duration: on ? 3500 : 1200 });
}

// Reactions stamped with the movie time, shown on the timeline; click a busy spot to jump.
const moments = new TimelineMoments($('#timeline-moments'), {
  onSeek: (t) => session?.sync.controllable && session.sync.seek(t),
});

const subtitles = setupSubtitles({
  getTime: viewerTime,
  getSource: () => session?.sync.source ?? null,
  request: (event, payload) =>
    new Promise((resolve) => {
      if (!socket?.connected) return resolve({ error: 'Not connected.' });
      socket.timeout(8000).emit(event, payload, (err, res) => resolve(err ? { error: 'The server did not respond. Try again.' } : res));
    }),
  send: (event, payload) => socket?.emit(event, payload),
  toast,
  style: settings.subStyle,
  saveStyle: () => storage.set('cinema.settings', settings),
});

// ---------------------------------------------------------------------------
// Join

$('#room-code').textContent = roomId;
$('#join-room-code').textContent = roomId;
$('#join-name').value = storage.get('cinema.name', '');
// Camera, mic and screen capture only exist on secure origins (https or localhost). Say so
// up front instead of failing with a vague error after the user clicks.
const secure = window.isSecureContext;
if (!secure) {
  $('#insecure-note').hidden = false;
  for (const id of ['#join-cam', '#join-mic']) {
    $(id).checked = false;
    $(id).disabled = true;
  }
  $('#share-screen-btn').disabled = true;
  $('#screen-insecure').hidden = false;
} else if (!canShareScreen()) {
  $('#screen-card').hidden = true; // e.g. mobile browsers
}

const joinDialog = $('#join-dialog');
joinDialog.addEventListener('cancel', (e) => e.preventDefault());
joinDialog.showModal();

$('#join-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#join-name').value.trim();
  if (!name) return;
  const submit = $('#join-submit');
  submit.disabled = true;
  submit.textContent = 'Joining…';
  $('#join-error').textContent = '';
  local.name = name;
  storage.set('cinema.name', name);

  // This click is our user gesture: unlock audio playback and the AudioContext now.
  detector.ensureContext();

  await loadIceConfig();

  await Promise.all([
    $('#join-cam').checked ? enableCamera({ quiet: true }) : null,
    $('#join-mic').checked ? enableMic({ quiet: true }) : null,
  ]);

  try {
    await connect();
    joinDialog.close();
  } catch (err) {
    $('#join-error').textContent = err.message || 'Could not join the room.';
    submit.disabled = false;
    submit.textContent = 'Enter theater';
  }
});

const CONNECT_TIMEOUT_MS = 10_000;

function connect() {
  return new Promise((resolve, reject) => {
    // Socket.io's default transport order: start on HTTP long-polling, then upgrade to a
    // WebSocket when one works. Networks that block or break WebSockets (antivirus web
    // shields, corporate/school proxies, some mobile carriers) still connect over polling.
    socket = io();
    let settled = false;
    let replaced = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(giveUp);
      socket.disconnect();
      reject(err);
    };
    // A single failed attempt is not fatal: Socket.io keeps retrying in the background.
    const giveUp = setTimeout(() => fail(new Error('Can’t reach the server. Check the address and your connection.')), CONNECT_TIMEOUT_MS);

    socket.on('connect', async () => {
      try {
        if (!(await joinRoom())) return; // superseded by a newer connection
        if (joinedOnce) toast('Reconnected', { tone: 'success' });
        joinedOnce = true;
        settled = true;
        clearTimeout(giveUp);
        resolve();
      } catch (err) {
        if (!joinedOnce) fail(err);
        else toast(err.message, { tone: 'error' });
      }
    });
    socket.on('session:replaced', () => (replaced = true));
    socket.on('disconnect', (reason) => {
      if (!joinedOnce) return;
      teardownSession();
      if (replaced) releaseOwnMedia();
      if (replaced) toast('You joined this room from another tab or connection. Reload this page to watch here.', { tone: 'warn', duration: 15000 });
      else if (reason !== 'io client disconnect') toast('Connection lost. Reconnecting…', { tone: 'error', duration: 4000 });
    });
  });
}

// Each (re)connect starts a join; on a flapping connection a newer one can start while an
// older one is still calibrating. Only the latest may build the session.
let joinGeneration = 0;

/** Returns false when a newer connection superseded this join attempt. */
async function joinRoom() {
  const generation = ++joinGeneration;
  const socketId = socket.id;
  const stale = () => generation !== joinGeneration || socket.id !== socketId || !socket.connected;
  if (joinedOnce) await loadIceConfig(); // refresh short-lived TURN credentials on reconnect
  const clock = new ClockSync(socket);
  await clock.calibrate();
  if (stale()) return false;

  // Build the session *before* joining so no signal/presence event that follows the
  // join ack can slip past unhandled.
  teardownSession();
  const selfId = socket.id;
  const rtc = new PeerManager({ socket, selfId, iceServers });
  rtc.setMoviePreset(currentPreset());
  const sync = new CinemaSync({ socket, clock, video: player, selfId });
  const chat = new ChatDrawer({ socket, selfId });
  const reactions = new Reactions({ socket });
  session = { selfId, self: { id: selfId, name: local.name }, rtc, sync, chat, reactions, peers: new Map(), remoteStreams: new Map(), handlers: [] };

  rtc.addEventListener('track', ({ detail }) => onRemoteTrack(detail));
  phoneLink.bind(socket, on);
  rtc.addEventListener('state', ({ detail: { peerId, state } }) => {
    if (state !== 'failed') return;
    const name = session?.peers.get(peerId)?.name ?? 'someone';
    toast(
      relayConfigured
        ? `Couldn’t connect to ${name}, even through the relay server. One of you may be offline or behind a very strict firewall; try reloading.`
        : `Couldn’t connect to ${name}: one of your networks (mobile data, campus, hotel or office Wi-Fi) blocks direct connections. The site owner can fix this by adding a free TURN relay (README → “TURN relay”).`,
      { tone: 'error', duration: 12000 },
    );
  });
  sync.addEventListener('state', ({ detail }) => onSyncState(detail));
  sync.addEventListener('struggling', () => {
    const src = session?.sync.source;
    toast(
      src?.type === 'youtube'
        ? 'Your connection is struggling with this video, so it keeps pausing to load. YouTube lowers the quality automatically; closing other downloads or moving closer to the Wi-Fi helps.'
        : 'Your connection is slower than this video needs, so it keeps pausing to load, and jumping ahead can’t fix that. Closing other downloads helps. Otherwise ask the host for a smaller file, or use “Same file everywhere” with your own copy.',
      { tone: 'warn', duration: 14000 },
    );
    socket.emit('sync:struggling');
  });
  sync.addEventListener('blocked', ({ detail }) => ($('#unblock').hidden = !detail.blocked));

  on('peer:joined', (p) => {
    addPeer(p);
    if (session.sync.source.ownerId !== p.id) toast(`${p.name} joined`); // a returning host gets "is back"
  });
  on('peer:left', ({ id, name }) => {
    removePeer(id);
    if (name && !session.sync.source.ownerAway) toast(`${name} left`); // a dropped host gets "lost connection"
  });
  on('peer:struggling', ({ name }) => {
    toast(`${name}’s connection can’t keep up with this video, so it keeps buffering for them. A smaller file, or “Same file everywhere”, would help.`, { tone: 'warn', duration: 9000 });
  });
  on('subs:state', ({ subs, actor }) => subtitles.applyState(subs, { actor }));
  on('laser', ({ from, name, pts }) => laserLayer.add(from, name, pts));
  on('reaction', ({ emoji, t }) => moments.add(t, emoji));
  on('cam:layout', ({ id, cam }) => {
    deck.get(id === session.selfId ? 'self' : id)?.applyLayout(cam, { remote: true });
  });
  on('peer:status', ({ id, status }) => {
    const p = session.peers.get(id);
    if (!p) return;
    p.status = status;
    deck.get(id)?.setStatus(status);
  });
  on('media:announce', ({ peerId, streamId, kind }) => {
    const p = session.peers.get(peerId);
    if (!p) return;
    if (kind) p.media[streamId] = kind;
    else delete p.media[streamId];
    reconcilePeer(peerId);
  });

  const res = await new Promise((resolve) => socket.timeout(8000).emit('room:join', { roomId, name: local.name, clientId }, (err, r) => resolve(err ? { error: 'Server did not respond.' } : r)));
  if (stale()) return false;
  if (res.error) {
    teardownSession();
    throw new Error(res.error);
  }

  session.self = res.self;
  local.name = res.self.name;
  const hadSelfTile = deck.get('self') !== undefined;
  const selfTile = deck.ensure('self', { name: local.name, isSelf: true, cam: res.self.cam });
  // After a reconnect the server only knows a default spot for us. If we had arranged our
  // tile, tell the room where it is; if it was never moved, just take the new default.
  if (hadSelfTile && !selfTile.slot && selfTile.slot !== 0) deck.announce('self');
  else if (hadSelfTile) selfTile.applyLayout(res.self.cam);
  selfTile.setStatus(localStatus());
  refreshSelfTile();

  for (const p of res.peers) addPeer(p);
  await rtc.setTrack('camVideo', local.camTrack);
  await rtc.setTrack('micAudio', local.micTrack);
  const own = ownMovieTracks(); // still hosting after a reconnect: keep sending
  if (own.video || own.audio) {
    await rtc.setTrack('movieVideo', own.video);
    await rtc.setTrack('movieAudio', own.audio);
  }
  socket.emit('media:announce', { streamId: rtc.cameraStreamId, kind: 'camera' });
  socket.emit('media:announce', { streamId: rtc.movieStreamId, kind: 'movie' });
  socket.emit('peer:status', localStatus());

  chat.load(res.chat);
  sync.setInitialState(res.playback);
  subtitles.applyState(res.subtitles, { quiet: true });
  moments.set(res.moments);
  renderPeople();
  return true;
}

function on(event, handler) {
  socket.on(event, handler);
  session.handlers.push([event, handler]);
}

function teardownSession() {
  if (!session) return;
  for (const [event, handler] of session.handlers) socket.off(event, handler);
  for (const id of session.peers.keys()) {
    deck.remove(id);
    detector.unwatch(`peer:${id}`);
    spatial.detach(`peer:${id}`);
  }
  session.rtc.destroy();
  session.sync.destroy();
  session.chat.destroy();
  session.reactions.destroy();
  // A stream or screen share we host survives a dropped connection: the server keeps the
  // source for a grace period and joinRoom() re-attaches our tracks to the new connection.
  session = null;
}

/** The movie tracks this client is broadcasting, if any (screen capture or captured file). */
function ownMovieTracks() {
  const media = local.own?.display ?? local.own?.capture ?? null;
  const converted = local.own?.type === 'stream' ? soundtracks.captureTrack() : null;
  return { video: media?.getVideoTracks()[0] ?? null, audio: converted ?? media?.getAudioTracks()[0] ?? null };
}

// ---------------------------------------------------------------------------
// Peers & remote media

function addPeer(p) {
  if (session.peers.has(p.id)) return;
  session.peers.set(p.id, { ...p, media: { ...p.media }, status: p.status ?? { camera: false, mic: false } });
  session.rtc.addPeer(p.id);
  const tile = deck.ensure(p.id, { name: p.name, cam: p.cam });
  tile.setStatus(session.peers.get(p.id).status);
  reconcilePeer(p.id);
  renderPeople();
}

function removePeer(id) {
  session.peers.delete(id);
  session.remoteStreams.delete(id);
  session.rtc.removePeer(id);
  detector.unwatch(`peer:${id}`);
  spatial.detach(`peer:${id}`);
  deck.remove(id);
  renderPeople();
  renderSource();
}

function onRemoteTrack({ peerId, stream }) {
  if (!session.remoteStreams.has(peerId)) session.remoteStreams.set(peerId, new Map());
  session.remoteStreams.get(peerId).set(stream.id, stream);
  stream.onaddtrack = () => reconcilePeer(peerId);
  reconcilePeer(peerId);
}

function streamOfKind(peerId, kind) {
  const peer = session?.peers.get(peerId);
  const streams = session?.remoteStreams.get(peerId);
  if (!peer || !streams) return null;
  for (const [streamId, k] of Object.entries(peer.media)) {
    if (k === kind && streams.has(streamId)) return streams.get(streamId);
  }
  return null;
}

function reconcilePeer(peerId) {
  const camera = streamOfKind(peerId, 'camera');
  const tile = deck.get(peerId);
  if (tile && camera) {
    tile.setStream(camera);
    const audio = camera.getAudioTracks()[0];
    const watched = detector.sources.get(`peer:${peerId}`);
    if (audio && watched?.track !== audio) detector.watch(`peer:${peerId}`, audio, (level) => tile.setSpeaking(level > 0.08));
    if (audio) spatial.attach(`peer:${peerId}`, audio, tile.el);
  }
  if (session.sync.source.ownerId === peerId) renderSource();
}

function renderPeople() {
  if (!session) return;
  const everyone = [{ ...session.self, name: local.name }, ...session.peers.values()];
  session.chat.renderPeople(everyone);
  $('#people-count').textContent = String(everyone.length);
}

// ---------------------------------------------------------------------------
// Local camera / mic

function localStatus() {
  return { camera: Boolean(local.camTrack), mic: Boolean(local.micTrack?.enabled) };
}

function publishStatus() {
  deck.get('self')?.setStatus(localStatus());
  socket?.emit('peer:status', localStatus());
  $('#mic-btn use').setAttribute('href', local.micTrack?.enabled ? '#i-mic' : '#i-mic-off');
  $('#cam-btn use').setAttribute('href', local.camTrack ? '#i-cam' : '#i-cam-off');
  $('#mic-btn').classList.toggle('on', Boolean(local.micTrack?.enabled));
  $('#cam-btn').classList.toggle('on', Boolean(local.camTrack));
}

function refreshSelfTile() {
  const tile = deck.get('self');
  if (!tile) return;
  tile.setStream(local.camTrack ? new MediaStream([local.camTrack]) : null);
}

// One getUserMedia at a time per device: a double-click on the camera button, or retrying
// the join after an error, used to open a second camera track and leak the first (the
// camera light stayed on after turning the camera off).
let cameraPending = null;
let micPending = null;

function enableCamera(opts) {
  cameraPending ??= startCamera(opts).finally(() => (cameraPending = null));
  return cameraPending;
}

async function startCamera({ quiet = false } = {}) {
  if (local.camTrack?.readyState === 'live') return;
  try {
    const track = await getCameraTrack();
    track.addEventListener('ended', () => {
      if (local.camTrack === track) disableCamera(); // e.g. camera unplugged
    });
    local.camTrack = track;
  } catch (err) {
    if (!quiet) toast(mediaError(err, 'camera'), { tone: 'error' });
    local.camTrack = null;
  }
  await session?.rtc.setTrack('camVideo', local.camTrack);
  refreshSelfTile();
  publishStatus();
}

async function disableCamera() {
  if (phoneCamera) {
    phoneLink.stopCamera(phoneCamera); // and the phone hears it
    phoneCamera = null;
    setSelfMirror(true);
  }
  local.camTrack?.stop();
  local.camTrack = null;
  await session?.rtc.setTrack('camVideo', null);
  refreshSelfTile();
  publishStatus();
}

function enableMic(opts) {
  micPending ??= startMic(opts).finally(() => (micPending = null));
  return micPending;
}

async function startMic({ quiet = false } = {}) {
  if (local.micTrack?.readyState === 'live') return;
  try {
    const track = await getMicTrack();
    // A Bluetooth headset dying or a USB mic being unplugged ends the track; without this the
    // mic button stayed "on" while nothing was sent.
    track.addEventListener('ended', () => onMicEnded(track));
    local.micTrack = track;
    detector.watch('self', local.micTrack, (level) => {
      $('#mic-meter').style.setProperty('--level', level.toFixed(2));
      deck.get('self')?.setSpeaking(level > 0.08);
    });
  } catch (err) {
    if (!quiet) toast(mediaError(err, 'microphone'), { tone: 'error' });
    local.micTrack = null;
  }
  await session?.rtc.setTrack('micAudio', local.micTrack);
  publishStatus();
}

async function onMicEnded(track) {
  if (local.micTrack !== track) return;
  const wasMuted = !track.enabled;
  local.micTrack = null;
  detector.unwatch('self');
  await session?.rtc.setTrack('micAudio', null);
  publishStatus();
  // Fall back to whatever microphone the system now uses (e.g. the laptop's), keeping the
  // user's mute state; if there is none, the mic is shown as off.
  await new Promise((r) => setTimeout(r, 500));
  if (local.micTrack) return;
  await enableMic({ quiet: true });
  if (local.micTrack) {
    if (wasMuted) {
      local.micTrack.enabled = false;
      publishStatus();
    }
    toast(`Microphone disconnected. Switched to “${local.micTrack.label || 'the default microphone'}”.`, { tone: 'warn', duration: 6000 });
  } else {
    toast('Microphone disconnected. Your mic is off; click the mic button to turn it back on.', { tone: 'warn', duration: 6000 });
  }
}

function toggleMic() {
  if (!local.micTrack) return enableMic();
  // Mute by disabling the track: no new permission prompt when unmuting.
  local.micTrack.enabled = !local.micTrack.enabled;
  publishStatus();
}

function toggleCam() {
  if (cameraPending) return cameraPending; // still starting: ignore the extra click
  return local.camTrack ? disableCamera() : enableCamera();
}

function mediaError(err, what) {
  if (!navigator.mediaDevices) return `The ${what} needs an https:// address (or localhost). Ask the host to run “npm run start:https”.`;
  if (err?.name === 'NotAllowedError') return `Permission to use the ${what} was denied.`;
  if (err?.name === 'NotFoundError') return `No ${what} found.`;
  return `Couldn’t start the ${what}.`;
}

// ---------------------------------------------------------------------------
// Sources

const sourceKey = (s) => `${s.type}|${s.id}`;
// crypto.randomUUID only exists on secure origins; plain-http LAN guests need ids too.
const newSourceId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
const sourceDialog = $('#source-dialog');

async function setSource(input) {
  if (!session) return false;
  const res = await new Promise((resolve) => socket.timeout(5000).emit('sync:source', input, (err, r) => resolve(err ? { error: 'Server did not respond.' } : r)));
  if (res.error) {
    toast(res.error, { tone: 'error' });
    return false;
  }
  sourceDialog.close();
  return true;
}

/** The key our own media will have once the server confirms the source with this id. */
function plannedKey(type, id) {
  return sourceKey({ type, id });
}

$('#url-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = $('#url-input').value.trim();
  const youtube = parseYouTubeUrl(url);
  if (youtube) {
    releaseOwnMedia();
    if (await setSource({ type: 'youtube', id: newSourceId(), videoId: youtube.videoId, name: 'YouTube video' })) {
      $('#url-input').value = '';
      if (youtube.start) session.sync.seek(youtube.start);
    }
    return;
  }
  const link = checkVideoLink(url, location.protocol);
  if (link.error) {
    toast(link.error, { tone: 'error', duration: 10000 });
    return;
  }
  if (link.note) toast(link.note);
  let name = link.url;
  try {
    name = decodeURIComponent(new URL(link.url).pathname.split('/').pop()) || link.url;
  } catch {
    /* keep raw url */
  }
  releaseOwnMedia();
  if (await setSource({ type: 'url', id: newSourceId(), url: link.url, name })) $('#url-input').value = '';
});

$('#stream-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file || !session) return;
  if (!canCaptureElement()) {
    toast('This browser (e.g. Safari) can’t stream a file. Use “Same file everywhere” instead (each person opens their own copy), or host from Chrome, Edge or Firefox.', { tone: 'error', duration: 9000 });
    return;
  }
  releaseOwnMedia();
  const id = newSourceId();
  local.own = { key: plannedKey('stream', id), type: 'stream', url: URL.createObjectURL(file), file, pending: true };
  if (!(await setSource({ type: 'stream', id, name: file.name }))) releaseOwnMedia();
  else warnIfBigRoom();
});

$('#local-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file || !session) return;
  releaseOwnMedia();
  const id = newSourceId();
  setLocalCopy(plannedKey('local', id), file, true);
  if (!(await setSource({ type: 'local', id, name: file.name })) && local.localCopy?.pending) {
    URL.revokeObjectURL(local.localCopy.url);
    local.localCopy = null;
  }
});

$('#local-pick-input').addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  const source = session?.sync.source;
  if (!file || source?.type !== 'local') return;
  if (file.name !== source.name) toast(`Heads up: “${file.name}” has a different name than “${source.name}”.`, { tone: 'warn', duration: 5000 });
  setLocalCopy(sourceKey(source), file);
  renderSource();
});

function setLocalCopy(key, file, pending = false) {
  if (local.localCopy) URL.revokeObjectURL(local.localCopy.url);
  local.localCopy = { key, url: URL.createObjectURL(file), file, pending };
}

async function shareScreen() {
  if (!session) return;
  let display;
  try {
    display = await captureDisplay(currentPreset());
  } catch (err) {
    if (err?.name !== 'NotAllowedError') toast('Screen sharing failed.', { tone: 'error' });
    return;
  }
  releaseOwnMedia();
  const video = display.getVideoTracks()[0];
  const name = video?.label || 'Screen share';
  const id = newSourceId();
  local.own = { key: plannedKey('screen', id), type: 'screen', display, pending: true };
  video?.addEventListener('ended', () => {
    if (local.own?.display === display) setSource({ type: 'none' });
  });
  if (!display.getAudioTracks().length) {
    // Only Chromium tabs (and, on Windows, the whole screen) can share sound; on macOS and
    // Linux a window or the screen never includes audio.
    const surface = video?.getSettings?.().displaySurface;
    toast(
      surface === 'browser'
        ? 'No sound is being shared. Share again and tick “Share tab audio” in the browser’s prompt.'
        : 'No sound is being shared. Browsers can only share sound from a browser tab (or, on Windows, the entire screen with “Share system audio”). To include the soundtrack, play the movie in a browser tab and share that tab.',
      { tone: 'warn', duration: 12000 },
    );
  }
  await session.rtc.setTrack('movieVideo', video ?? null);
  await session.rtc.setTrack('movieAudio', display.getAudioTracks()[0] ?? null);
  if (!(await setSource({ type: 'screen', id, name }))) releaseOwnMedia();
  else warnIfBigRoom();
}

/**
 * Streaming and screen sharing send a separate copy to every viewer from the host's upload.
 * Quality per viewer is already reduced in big rooms; tell the host what remains, and which
 * modes cost them nothing.
 */
function warnIfBigRoom() {
  const viewers = session?.peers.size ?? 0;
  if (viewers < 3) return;
  const budget = meshBudget(currentPreset(), viewers);
  const total = ((budget.movieBitrate * viewers) / 1e6).toFixed(0);
  toast(
    `Streaming to ${viewers} people uses about ${total} Mbps of your upload (${budget.movieHeight}p each). If it stutters, pick Eco, or use “Video link” or “Same file everywhere”, which send no video from you.`,
    { tone: 'warn', duration: 12000 },
  );
}

/** Stops whatever this client was broadcasting (screen or streamed file). */
function releaseOwnMedia() {
  const own = local.own;
  if (!own) return;
  local.own = null;
  own.display?.getTracks().forEach((t) => t.stop());
  own.capture?.getTracks().forEach((t) => t.stop());
  if (own.monitor) {
    own.monitor.srcObject = null;
    own.monitor.remove();
  }
  if (own.url) URL.revokeObjectURL(own.url);
  session?.rtc.setTrack('movieVideo', null);
  session?.rtc.setTrack('movieAudio', null);
  if (player.src === own.url || player.srcObject === own.display) clearPlayer();
}

function clearPlayer() {
  soundtracks.clear();
  $('#unblock').hidden = true;
  player.pause();
  player.srcObject = null;
  player.removeAttribute('src');
  player.load();
  player.dataset.key = '';
}

function loadPlayer(key, { src = null, srcObject = null, muted = false }) {
  player.dataset.forceMuted = muted ? '1' : '';
  player.muted = muted || settings.movieVolume === 0;
  if (player.dataset.key === key && (srcObject ? player.srcObject === srcObject : true)) return;
  player.dataset.key = key;
  player.pause();
  if (srcObject) {
    player.removeAttribute('src');
    player.srcObject = srcObject;
    // Only an autoplay block needs the tap-to-play overlay; an AbortError just means the
    // stream was replaced or torn down while starting (e.g. the host left).
    player.play().catch((err) => {
      if (err?.name === 'NotAllowedError' && player.srcObject === srcObject) $('#unblock').hidden = false;
    });
  } else {
    player.srcObject = null;
    player.src = src;
    player.load();
  }
}

let waitingTimer = null;

/** Points the <video> at the right thing for the current room source. */
function renderSource() {
  if (!session) return;
  const { sync } = session;
  const source = sync.source;
  const key = sourceKey(source);
  const isOwner = source.ownerId === session.selfId;
  const show = (id) => {
    for (const panel of ['#empty-state', '#local-pick', '#waiting-stream']) $(panel).hidden = panel !== id;
  };

  // Media we just picked is "pending" until the server confirms it as the room source.
  if (local.own?.key === key) local.own.pending = false;
  else if (local.own && !local.own.pending) releaseOwnMedia();
  if (local.localCopy?.key === key) local.localCopy.pending = false;
  else if (local.localCopy && !local.localCopy.pending) {
    URL.revokeObjectURL(local.localCopy.url);
    local.localCopy = null;
  }

  if (source.type !== 'youtube') unmountYouTube();
  let playerFile = null; // the local file the <video> plays, if any

  switch (source.type) {
    case 'url':
      show(null);
      loadPlayer(key, { src: source.url });
      break;
    case 'youtube':
      show(null);
      clearPlayer();
      mountYouTube(source.videoId);
      break;
    case 'local':
      if (local.localCopy) {
        show(null);
        loadPlayer(key, { src: local.localCopy.url });
        playerFile = local.localCopy.file;
      } else {
        clearPlayer();
        $('#local-pick-title').textContent = `Open your copy of “${source.name}”`;
        show('#local-pick');
      }
      break;
    case 'stream':
    case 'screen':
      if (isOwner && !local.own) {
        // The server handed us back a stream we can no longer send (the page was reloaded
        // or the media was lost), so end it rather than leave everyone waiting.
        clearPlayer();
        show('#empty-state');
        setSource({ type: 'none' });
        toast('Your stream stopped when the page reloaded. Choose it again to keep watching.', { tone: 'warn', duration: 8000 });
      } else if (isOwner && local.own) {
        show(null);
        if (source.type === 'stream') {
          loadPlayer(key, { src: local.own.url });
          playerFile = local.own.file;
        } else {
          // Preview your own capture silently; you already hear the tab itself.
          loadPlayer(key, { srcObject: local.own.display, muted: true });
        }
      } else {
        const stream = streamOfKind(source.ownerId, 'movie');
        if (stream && stream.getVideoTracks().length) {
          show(null);
          session.rtc.setPlayoutBuffer(source.ownerId, stream.getTracks());
          loadPlayer(`${key}|${stream.id}`, { srcObject: stream });
        } else {
          clearPlayer();
          const title = $('#waiting-stream-title');
          const host = source.ownerName || ownerName(source.ownerId);
          title.textContent = source.ownerAway
            ? `${host} lost their connection. Waiting up to a minute for them to come back…`
            : `Connecting to ${host}’s stream…`;
          show('#waiting-stream');
          clearTimeout(waitingTimer);
          waitingTimer = setTimeout(() => {
            if ($('#waiting-stream').hidden || session?.sync.source.id !== source.id) return;
            if (session?.sync.source.ownerAway) return;
            title.textContent = relayConfigured
              ? `Still connecting to ${host}’s stream…`
              : `Still connecting to ${host}’s stream. If this doesn’t change, a network is blocking direct connections; a TURN relay fixes it (README → “TURN relay”).`;
          }, 15000);
        }
      }
      break;
    default:
      clearPlayer();
      show('#empty-state');
  }
  if (playerFile) soundtracks.load(key, playerFile);
  else soundtracks.clear();
  applyMovieVolume();
  $('#stop-source').hidden = source.type === 'none';
  $('#now-playing').textContent = source.type === 'none' ? '' : (source.type === 'youtube' && yt?.title) || source.name || '';
  document.body.classList.toggle('has-source', source.type !== 'none');
}

function mountYouTube(videoId) {
  if (yt?.videoId !== videoId) {
    unmountYouTube();
    const host = $('#yt-host');
    yt = new YouTubeVideo(host, videoId);
    host.hidden = false;
    player.hidden = true;
    yt.volume = settings.movieVolume;
    yt.addEventListener('error', ({ detail }) => toast(detail.message, { tone: 'error', duration: 6000 }));
    yt.addEventListener('loadedmetadata', () => {
      if (yt?.title && session?.sync.source.type === 'youtube') $('#now-playing').textContent = yt.title;
    });
    layoutPicture();
  }
  session?.sync.setVideo(yt);
}

function unmountYouTube() {
  if (!yt) return;
  yt.destroy();
  yt = null;
  $('#yt-host').hidden = true;
  player.hidden = false;
  session?.sync.setVideo(player);
  layoutPicture();
}

/**
 * Files that "play" but are silent or black. Browsers have no decoders for Dolby (AC-3/E-AC-3)
 * or DTS audio, and often none for HEVC/H.265 video, which are common in .mkv files; the
 * player then runs without sound or picture and no error is raised. Local files with such
 * sound are normally spotted from their header and converted (soundtrack-ui.js); a few
 * seconds into playback this checks that sound and a picture really arrive, converts the
 * sound when it didn't, and explains what can't be fixed here.
 */
const decodeChecked = new Set(); // keys checked, or with a check scheduled
function checkDecodability() {
  const source = session?.sync.source;
  const key = player.dataset.key;
  if (!source || !key || decodeChecked.has(key) || player.srcObject) return;
  if (!['url', 'local', 'stream'].includes(source.type) || (source.type === 'stream' && source.ownerId !== session.selfId)) return;
  // Several 'playing' events can fire in quick succession (buffering, sync seeks): one check.
  decodeChecked.add(key);
  const startedAt = player.currentTime;
  setTimeout(() => {
    if (player.dataset.key !== key || player.paused || player.currentTime - startedAt < 2) {
      decodeChecked.delete(key); // not enough playback to judge yet: check again on the next play
      return;
    }
    const noPicture = player.videoWidth === 0;
    // Chrome/Edge count decoded audio bytes; Firefox says whether there is audio at all.
    // A converted soundtrack plays from its own element, so the <video> stays silent then.
    const noSound =
      !soundtracks.active &&
      (('webkitAudioDecodedByteCount' in player && player.webkitAudioDecodedByteCount === 0) ||
        ('mozHasAudio' in player && player.mozHasAudio === false));
    const name = /\.(mkv|mp4|m4v|mov|avi|webm)$/i.test(source.name || '') ? source.name : 'movie.mkv';
    const out = name.replace(/\.[^.]+$/, '') + '-web.mp4';
    if (noPicture) {
      toast(
        `This file plays without a picture: its video format (probably HEVC/H.265) isn’t supported by this browser. Convert it once with: ffmpeg -i "${name}" -c:v libx264 -crf 20 -c:a aac -b:a 192k "${out}"`,
        { tone: 'warn', duration: 20000 },
      );
    } else if (noSound && soundtracks.noSoundDetected()) {
      // Converting it now; soundtrack-ui says so.
    } else if (noSound && source.type === 'url') {
      toast(
        'No sound is coming from this link. Its audio is probably Dolby (AC-3) or DTS, which browsers can’t play. Use “Same file everywhere” or “Stream a file” with the downloaded file instead: the app converts that sound as it plays.',
        { tone: 'warn', duration: 15000 },
      );
    } else if (noSound) {
      toast(
        `No sound is coming from this file, and this browser can’t convert it. If it should have sound, its audio is probably Dolby (AC-3) or DTS. Open it in Chrome or Edge, or convert just the audio once (fast, picture untouched): ffmpeg -i "${name}" -c:v copy -c:a aac -b:a 192k "${out}"`,
        { tone: 'warn', duration: 20000 },
      );
    }
  }, 3000);
}
player.addEventListener('playing', checkDecodability);

// Links whose host doesn't support range requests can play but not seek: say so up front.
player.addEventListener('loadedmetadata', () => {
  const source = session?.sync.source;
  if (source?.type !== 'url' || !Number.isFinite(player.duration)) return;
  const seekable = player.seekable.length ? player.seekable.end(player.seekable.length - 1) : 0;
  if (seekable < player.duration - 5) {
    toast('This video’s host doesn’t support jumping to a time, so seeking may not work for everyone. Hosts that support “range requests” (most file hosts and CDNs) fix this.', { tone: 'warn', duration: 10000 });
  }
});

// A file or link that can't play used to leave a silent black screen.
player.addEventListener('error', () => {
  const source = session?.sync.source;
  if (!player.currentSrc || !source || !['url', 'local', 'stream'].includes(source.type)) return;
  const code = player.error?.code;
  // Chrome reports a 404 link as "format not supported", so links get one message for both.
  const message =
    source.type === 'url'
      ? 'Couldn’t play that link. It must be a direct, public link to a video file (.mp4 or .webm) in a format this browser supports. For YouTube, paste the YouTube link.'
      : code === MediaError.MEDIA_ERR_NETWORK
        ? 'Reading the video file failed.'
        : 'This browser can’t play that video (unsupported format or codec). MP4 with H.264 + AAC, or WebM, plays everywhere; MKV files often have audio this browser can’t decode.';
  toast(message, { tone: 'error', duration: 9000 });
});

/** When we are streaming a file, capture the player as soon as media is ready. */
player.addEventListener('loadedmetadata', () => {
  const own = local.own;
  if (!own || own.type !== 'stream' || player.src !== own.url || own.capture) return;
  const captured = captureElement(player);
  if (!captured) return;
  own.capture = captured.stream;
  own.needsMonitor = captured.needsMonitor;
  captured.stream.addEventListener('addtrack', publishOwnStream);
  publishOwnStream();
});

/**
 * Sends the file we stream to the room: its picture, and its sound, which is the converted
 * soundtrack when the browser couldn't play the file's own (a Dolby or DTS track).
 */
function publishOwnStream() {
  const own = local.own;
  if (!own?.capture || own.type !== 'stream') return;
  const video = own.capture.getVideoTracks()[0] ?? null;
  const converted = soundtracks.captureTrack();
  const audio = converted ?? own.capture.getAudioTracks()[0] ?? null;
  if (video) video.contentHint = 'motion';
  if (audio) audio.contentHint = 'music';
  session?.rtc.setTrack('movieVideo', video);
  session?.rtc.setTrack('movieAudio', audio);
  if (own.needsMonitor && audio && !converted && !own.monitor) {
    // Firefox silences an element it captures: play the captured sound back here.
    own.monitor = new Audio();
    own.monitor.srcObject = new MediaStream([audio]);
    own.monitor.play().catch(() => {});
    applyMovieVolume();
  }
}

function ownerName(id) {
  if (id === session?.selfId) return 'your';
  return session?.peers.get(id)?.name ?? 'the host';
}

function onSyncState({ playback, prev, actor, actorId, action, sourceChanged, optimistic }) {
  if (sourceChanged) {
    renderSource();
    subtitles.onSourceChanged(playback.source);
    if (prev) moments.clear(); // moments belong to the previous movie
  }
  if (optimistic || action === 'INIT' || action === 'HEARTBEAT' || action === 'DURATION' || actorId === session.selfId) return;
  const who = actor || 'Someone';
  if (action === 'SOURCE' && sourceChanged) {
    if (playback.source.type === 'none') {
      if (prev && prev.source.type !== 'none') toast(`${who} stopped playback`);
    } else {
      toast(`${who} started “${playback.source.name}”`);
    }
  } else if (action === 'OWNER_AWAY') toast(`${who} lost their connection. Waiting up to a minute for them to come back.`, { tone: 'warn', duration: 6000 });
  else if (action === 'OWNER_BACK') toast(`${who} is back`, { tone: 'success' });
  else if (action === 'PLAY') toast(`▶ ${who} pressed play`);
  else if (action === 'PAUSE') toast(`❚❚ ${who} paused at ${formatTime(playback.time)}`);
  else if (action === 'SEEK') toast(`⇆ ${who} jumped to ${formatTime(playback.time)}`);
  wake();
}

// ---------------------------------------------------------------------------
// HUD

const seek = $('#seek');
const fill = $('#timeline-fill');
const thumb = $('#timeline-thumb');
const buffer = $('#timeline-buffer');
const tooltip = $('#timeline-tooltip');
let scrubbing = false;

// The HUD updates 4×/second and writes only what changed, so it never competes with video
// playback for main-thread time. While idle (HUD hidden) the timeline isn't touched at all.
const hudCache = new Map();
function write(key, value, apply) {
  if (hudCache.get(key) === value) return;
  hudCache.set(key, value);
  apply(value);
}

function renderHud() {
  const sync = session?.sync;
  if (!sync) return;
  const m = media();
  const playing = Boolean(sync.state?.playing);
  const live = sync.source.type === 'screen';
  moments.setDuration(sync.controllable ? sync.duration() : 0);

  write('icon', playing || live ? '#i-pause' : '#i-play', (v) => $('#play-btn use').setAttribute('href', v));
  write('playing', playing || (live && !m.paused), (v) => document.body.classList.toggle('is-playing', v));
  write('controllable', sync.controllable, (v) => document.body.classList.toggle('not-controllable', !v));
  write('live', live, (v) => {
    $('#live-badge').hidden = !v;
    $('#time-label').hidden = v;
  });
  if (document.body.classList.contains('idle')) return;

  const duration = sync.duration();
  const position = sync.localTime();
  if (!scrubbing) {
    const ratio = duration > 0 ? Math.min(1, position / duration) : 0;
    write('ratio', ratio.toFixed(4), (v) => {
      fill.style.transform = `scaleX(${v})`;
      thumb.style.left = `${v * 100}%`;
      seek.value = String(Math.round(v * 1000));
    });
    write('time', `${formatTime(position)} / ${formatTime(duration)}`, (v) => ($('#time-label').textContent = v));
  }
  let end = 0;
  if (sync.isController && duration > 0 && m.buffered.length) {
    for (let i = 0; i < m.buffered.length; i++) {
      if (m.buffered.start(i) <= position + 1) end = Math.max(end, m.buffered.end(i));
    }
  }
  write('buffer', duration > 0 ? Math.min(1, end / duration).toFixed(3) : '0', (v) => (buffer.style.transform = `scaleX(${v})`));
}
setInterval(renderHud, 250);

seek.addEventListener('input', () => {
  scrubbing = true;
  const ratio = Number(seek.value) / 1000;
  fill.style.transform = `scaleX(${ratio})`;
  thumb.style.left = `${ratio * 100}%`;
  const duration = session?.sync.duration() ?? 0;
  $('#time-label').textContent = `${formatTime(ratio * duration)} / ${formatTime(duration)}`;
});
seek.addEventListener('change', () => {
  scrubbing = false;
  hudCache.delete('ratio');
  hudCache.delete('time');
  const duration = session?.sync.duration() ?? 0;
  if (duration > 0) session.sync.seek((Number(seek.value) / 1000) * duration);
});
$('#timeline').addEventListener('pointermove', (e) => {
  const duration = session?.sync.duration() ?? 0;
  if (!duration) return;
  if (e.target.closest('.moment-badge')) {
    tooltip.hidden = true; // the badge has its own label
    return;
  }
  const rect = seek.getBoundingClientRect();
  const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
  tooltip.hidden = false;
  tooltip.textContent = formatTime(ratio * duration);
  tooltip.style.left = `${ratio * 100}%`;
});
$('#timeline').addEventListener('pointerleave', () => (tooltip.hidden = true));

// Auto-hiding HUD + cursor on idle.
let idleTimer = null;
function wake() {
  document.body.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    const busy = session?.chat.open || document.querySelector('dialog[open]') || $('.hud:hover') || !$('#reaction-tray').hidden;
    if (!busy && document.body.classList.contains('is-playing')) document.body.classList.add('idle');
    else wake();
  }, 3000);
}
for (const evt of ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart']) {
  window.addEventListener(evt, wake, { passive: true });
}
wake();
function hideHud() {
  clearTimeout(idleTimer);
  if (document.body.classList.contains('is-playing')) document.body.classList.add('idle');
}

// Pop-out (Document Picture-in-Picture): movie, webcams and controls in an always-on-top
// window while you use other apps. Browsers without it get their own picture-in-picture.
const popout = new PopOut({
  player,
  getCams: () => deck.list(),
  getState: () => {
    const sync = session?.sync;
    const type = sync?.source.type ?? 'none';
    return {
      available: Boolean(sync) && type !== 'none' && type !== 'youtube',
      playing: type === 'screen' ? !player.paused : Boolean(sync?.state?.playing),
      time: sync?.localTime() ?? 0,
      duration: sync?.controllable ? sync.duration() : 0,
      controllable: Boolean(sync?.controllable),
      title: $('#now-playing').textContent || 'Cinema',
    };
  },
  control: {
    toggle: () => session?.sync.toggle(),
    seekBy: (s) => session?.sync.seekBy(s),
    seek: (t) => session?.sync.seek(t),
  },
  onChange: (open) => {
    $('#pip-placeholder').hidden = !open;
    $('#pip-btn').classList.toggle('on', open);
    if (!open) layoutPicture();
  },
});
$('#pip-btn').hidden = !canPopOut();

async function togglePopOut() {
  if (!canPopOut()) return;
  const type = session?.sync.source.type ?? 'none';
  if (!popout.active && type === 'none') return toast('Start a movie first, then pop it out.');
  if (!popout.active && type === 'youtube') {
    return toast('YouTube videos can’t be popped out (their player can’t leave the page). Files, links, streams and screen shares can.', { tone: 'warn', duration: 6000 });
  }
  try {
    await popout.toggle();
  } catch (err) {
    toast(`Couldn’t open the pop-out window: ${err.message}`, { tone: 'error' });
  }
}

// ---------------------------------------------------------------------------
// Phone: scan a QR code and the phone becomes a remote for this screen, and optionally this
// person's webcam. Its commands run through this tab's own controls.

let phoneCamera = null; // the paired phone whose camera is ours right now

const phoneLink = new PhoneLink({
  run: runPhoneCommand,
  getState: phoneState,
  getIceServers: () => iceServers,
  onCamera: usePhoneCamera,
  onCameraEnd: endPhoneCamera,
  onCameraFacing: (facing) => setSelfMirror(facing === 'user'),
  onPhones: (phones, change) => {
    $('#phone-btn').classList.toggle('on', phones > 0);
    renderPhoneStatus();
    if (change === 'joined') toast('Phone connected: it’s a remote for this screen now.', { tone: 'success' });
    if (change === 'left') toast('Phone disconnected.');
  },
});

function phoneState() {
  const sync = session?.sync;
  const type = sync?.source.type ?? 'none';
  return {
    title: type === 'none' ? '' : $('#now-playing').textContent || 'Now playing',
    type,
    playing: type === 'screen' ? !player.paused : Boolean(sync?.state?.playing),
    time: sync && type !== 'none' ? Math.round(sync.localTime() * 10) / 10 : 0,
    duration: sync?.controllable ? Math.round(sync.duration() * 10) / 10 : 0,
    controllable: Boolean(sync?.controllable),
    volume: settings.movieVolume,
    reactions: REACTIONS,
  };
}

function runPhoneCommand(cmd, value) {
  const sync = session?.sync;
  if (!sync) return;
  if (cmd === 'toggle' && sync.controllable) sync.toggle();
  else if (cmd === 'seekBy' && sync.controllable) sync.seekBy(value);
  else if (cmd === 'seek' && sync.controllable) sync.seek(value);
  else if (cmd === 'reaction') session.reactions.send(value);
  else if (cmd === 'volume') {
    settings.movieVolume = value;
    movieVol.value = String(Math.round(value * 100));
    applySettings();
  }
}

const setSelfMirror = (on) => deck.get('self')?.video.classList.toggle('mirrored', on);

async function usePhoneCamera(track, facing, phoneId) {
  if (phoneCamera && phoneCamera !== phoneId) phoneLink.stopCamera(phoneCamera); // one phone at a time
  else if (!phoneCamera) local.camTrack?.stop(); // the laptop camera hands over
  phoneCamera = phoneId;
  local.camTrack = track;
  setSelfMirror(facing === 'user'); // a selfie is mirrored for you; the back camera isn't
  await session?.rtc.setTrack('camVideo', track);
  refreshSelfTile();
  publishStatus();
  renderPhoneStatus();
  toast('Your phone is your camera now.', { tone: 'success' });
}

async function endPhoneCamera(phoneId) {
  if (phoneCamera !== phoneId) return;
  phoneCamera = null;
  local.camTrack = null;
  setSelfMirror(true);
  await session?.rtc.setTrack('camVideo', null);
  refreshSelfTile();
  publishStatus();
  renderPhoneStatus();
  toast('Phone camera stopped.');
}

function renderPhoneStatus() {
  const n = phoneLink.phones;
  $('#phone-status').textContent = n
    ? `${n === 1 ? 'Phone' : `${n} phones`} connected${phoneCamera ? ' · its camera is live' : ''}`
    : 'Waiting for your phone…';
  $('#phone-status').classList.toggle('on', n > 0);
  $('#phone-unpair').hidden = !n;
}

async function openPhoneDialog() {
  $('#phone-dialog').showModal();
  $('#phone-qr').replaceChildren(h('span', { class: 'phone-qr-wait', text: 'Making a code…' }));
  renderPhoneStatus();
  const res = await phoneLink.pair();
  if (res.error) {
    $('#phone-qr').replaceChildren(h('span', { class: 'phone-qr-wait', text: res.error }));
    return;
  }
  phoneLink.phones = res.phones;
  renderPhoneStatus();
  $('#phone-qr').innerHTML = res.qr; // an SVG made by the server's QR encoder
  $('#phone-url').value = res.url;
  // Phones only allow the camera on https:// (a LAN IP over plain http is "insecure").
  $('#phone-https-note').hidden = !res.url.startsWith('http://');
}

function toggleFullscreen() {
  if (document.fullscreenElement) return document.exitFullscreen();
  // Fullscreen the whole app (not just <video>) so cameras, chat and reactions stay visible.
  const root = document.documentElement;
  if (root.requestFullscreen) return root.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
  if (player.webkitEnterFullscreen) player.webkitEnterFullscreen(); // iOS Safari fallback
}
document.addEventListener('fullscreenchange', () => {
  $('#fs-btn use').setAttribute('href', document.fullscreenElement ? '#i-shrink' : '#i-expand');
  requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
});

async function copyInvite() {
  const url = `${location.origin}/room/${roomId}`;
  try {
    await navigator.clipboard.writeText(url);
    toast('Invite link copied', { tone: 'success' });
  } catch {
    prompt('Copy this invite link:', url);
  }
}

// Mixer
const movieVol = $('#movie-vol');
const voiceVol = $('#voice-vol');
const ambToggle = $('#ambilight-toggle');
movieVol.value = String(Math.round(settings.movieVolume * 100));
voiceVol.value = String(Math.round(settings.voiceVolume * 100));
ambToggle.checked = settings.ambilight;

// iOS/iPadOS ignore media element volume (it stays at 1; only the hardware buttons change
// loudness), but `muted` works. Detect it so the sliders still act as mute at zero and say so.
const volumeLocked = (() => {
  const probe = document.createElement('video');
  probe.volume = 0.5;
  return probe.volume !== 0.5;
})();
if (volumeLocked) $('#volume-locked-note').hidden = false;

function applyMovieVolume() {
  const muted = player.dataset.forceMuted === '1' || settings.movieVolume === 0;
  player.volume = settings.movieVolume;
  // With a converted soundtrack, the file's own sound (if the browser plays any) is the
  // wrong track: only the soundtrack is heard.
  player.muted = muted || soundtracks.active;
  soundtracks.applyVolume(settings.movieVolume, muted);
  if (yt) yt.volume = settings.movieVolume;
  if (local.own?.monitor) local.own.monitor.volume = settings.movieVolume;
}
function applySettings() {
  applyMovieVolume();
  deck.setVoiceVolume(settings.voiceVolume);
  deck.setExternalVoices(settings.spatial);
  spatial.setVolume(settings.voiceVolume);
  spatial.setEnabled(settings.spatial);
  ambilight.setEnabled(settings.ambilight);
  $('#ambilight').hidden = !settings.ambilight;
  $('#dimmer').style.opacity = (1 - settings.brightness).toFixed(3);
  $('#dimmer').hidden = settings.brightness >= 1; // not even an empty layer over the video
  $('#movie-vol-out').textContent = `${movieVol.value}%`;
  $('#voice-vol-out').textContent = `${voiceVol.value}%`;
  storage.set('cinema.settings', settings);
}
movieVol.addEventListener('input', () => {
  settings.movieVolume = Number(movieVol.value) / 100;
  applySettings();
});
voiceVol.addEventListener('input', () => {
  settings.voiceVolume = Number(voiceVol.value) / 100;
  applySettings();
});
ambToggle.addEventListener('change', () => {
  settings.ambilight = ambToggle.checked;
  applySettings();
});
$('#fill-toggle').checked = settings.fill;
$('#fill-toggle').addEventListener('change', (e) => setFill(e.target.checked));
$('#spatial-toggle').checked = settings.spatial;
$('#spatial-toggle').addEventListener('change', (e) => {
  settings.spatial = e.target.checked;
  applySettings();
  if (settings.spatial) toast('Spatial voices on: each friend sounds from where their camera is. Best with headphones.', { duration: 4000 });
});
applySettings();

// Stats / quality chip
let lastStats = null;
async function updateStats() {
  const sync = session?.sync;
  const chip = $('#quality-chip');
  const panel = $('#stats');
  if (!sync || sync.source.type === 'none') {
    chip.hidden = true;
    panel.hidden = true;
    return;
  }
  const lines = [];
  let label = resolutionLabel(player.videoHeight);
  if (player.videoWidth) lines.push(['Display', `${player.videoWidth}×${player.videoHeight}`]);

  if (sync.source.type === 'stream' || sync.source.type === 'screen') {
    const remoteTrack = streamOfKind(sync.source.ownerId, 'movie')?.getVideoTracks()[0] ?? null;
    const stats = await session.rtc.movieStats(sync.source.ownerId, remoteTrack);
    const now = performance.now();
    if (stats.inbound) {
      const s = stats.inbound;
      const prev = lastStats?.inbound;
      const mbps = prev ? ((s.bytes - prev.bytes) * 8) / ((s.timestamp - prev.timestamp) * 1000) : 0;
      label = `${resolutionLabel(s.frameHeight || player.videoHeight)} · ${mbps.toFixed(1)} Mbps`;
      lines.push(['Receiving', `${s.frameWidth ?? '?'}×${s.frameHeight ?? '?'} @ ${Math.round(s.fps || 0)}fps`], ['Bitrate', `${mbps.toFixed(2)} Mbps`]);
      if (s.codec) lines.push(['Codec', s.codec]);
      if (s.decoder) lines.push(['Decoder', `${s.decoder}${s.powerEfficient ? ' (hardware)' : ''}`]);
      if (s.bufferMs != null) lines.push(['Buffer', `${Math.round(s.bufferMs)} ms`]);
      lines.push(['Dropped / freezes', `${s.framesDropped ?? 0} / ${s.freezeCount ?? 0}`]);
    }
    if (stats.outbound.length) {
      let total = 0;
      for (const s of stats.outbound) {
        const prev = lastStats?.outbound?.find((p) => p.peerId === s.peerId);
        const mbps = prev ? ((s.bytes - prev.bytes) * 8) / ((s.timestamp - prev.timestamp) * 1000) : 0;
        total += mbps;
        lines.push([`→ ${session.peers.get(s.peerId)?.name ?? 'peer'}`, `${s.frameWidth ?? '?'}×${s.frameHeight ?? '?'} · ${mbps.toFixed(1)} Mbps${s.limitation && s.limitation !== 'none' ? ` (limited: ${s.limitation})` : ''}`]);
      }
      const first = stats.outbound[0];
      if (first.codec) lines.push(['Codec', first.codec]);
      if (first.encoder) lines.push(['Encoder', `${first.encoder}${first.powerEfficient ? ' (hardware)' : ' (software)'}`]);
      const uploads = stats.outbound.map((o) => o.availableBps).filter(Boolean);
      if (uploads.length) {
        const worst = Math.min(...uploads) / 1e6;
        lines.push(['Upload estimate', `${worst.toFixed(1)} Mbps per viewer`]);
        if (worst * 1e6 < currentPreset().bitrate * 0.8) lines.push(['Tip', 'Connection is below this preset; try Eco']);
      }
      lines.push(['Quality preset', `${currentPreset().label} · ${currentPreset().detail}`]);
      label = `${resolutionLabel(first.frameHeight)} · ↑${total.toFixed(1)} Mbps`;
    }
    lastStats = { ...stats, at: now };
  } else if (sync.source.type === 'youtube') {
    label = yt ? youtubeQualityLabel(yt.quality) : '';
    lines.push(['Mode', 'YouTube (each viewer streams from YouTube)']);
    if (label) lines.push(['YouTube quality', label]);
  } else {
    lines.push(['Mode', sync.source.type === 'url' ? 'Direct link (each viewer streams the source)' : 'Local copy (nothing sent over the network)']);
  }
  const sound = soundtracks.statsLine();
  if (sound) lines.push(['Sound', sound]);
  const m = media();
  if (sync.isController && sync.state?.playing) lines.push(['Buffering (30 s)', `${Math.round(sync.bufferingShare * 100)}%`]);
  lines.push(['Drift', sync.isController && m.readyState ? `${((m.currentTime - sync.expectedTime()) * 1000).toFixed(0)} ms` : '—']);

  chip.hidden = !label;
  chip.textContent = label;
  panel.hidden = !statsOpen;
  if (statsOpen) {
    panel.replaceChildren(
      ...lines.map(([k, v]) => {
        const row = document.createElement('div');
        const dt = document.createElement('span');
        const dd = document.createElement('strong');
        dt.textContent = k;
        dd.textContent = v;
        row.append(dt, dd);
        return row;
      }),
    );
  }
}
setInterval(() => updateStats().catch(() => {}), 1000);

// ---------------------------------------------------------------------------
// Actions & keyboard

const actions = {
  'toggle-play': () => session?.sync.toggle(),
  back: () => session?.sync.seekBy(-10),
  forward: () => session?.sync.seekBy(10),
  'toggle-mic': toggleMic,
  'toggle-cam': toggleCam,
  'open-source': () => sourceDialog.showModal(),
  'open-mixer': () => $('#mixer-dialog').showModal(),
  'open-phone': openPhoneDialog,
  'copy-phone-url': async () => {
    try {
      await navigator.clipboard.writeText($('#phone-url').value);
      toast('Link copied', { tone: 'success' });
    } catch {
      $('#phone-url').select();
    }
  },
  'unpair-phones': () => {
    phoneLink.unpair();
    $('#phone-dialog').close();
    toast('Phones disconnected. Open the phone panel again for a new code.');
  },
  'close-dialog': (btn) => btn.closest('dialog')?.close(),
  'share-screen': shareScreen,
  'stop-source': () => setSource({ type: 'none' }),
  'toggle-chat': () => session?.chat.toggle(),
  'toggle-fullscreen': toggleFullscreen,
  'toggle-reactions': () => session?.reactions.toggleTray(),
  'toggle-laser': toggleLaser,
  'toggle-danmaku': () => setDanmaku(!settings.danmaku),
  'toggle-pip': togglePopOut,
  'copy-invite': copyInvite,
  'open-subs': () => $('#subs-dialog').showModal(),
  'remove-subs': () => subtitles.remove(),
  'subs-earlier': () => subtitles.earlier(),
  'subs-later': () => subtitles.later(),
  'subs-reset': () => subtitles.resetOffset(),
  'toggle-stats': () => {
    statsOpen = !statsOpen;
    updateStats();
  },
};

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action]');
  if (btn && actions[btn.dataset.action]) {
    actions[btn.dataset.action](btn);
  }
  if (!e.target.closest('#reaction-picker')) session?.reactions.toggleTray(false);
});

// Clicking the movie itself toggles play/pause, like a normal player. The shield covers the
// <video> and the YouTube iframe alike, so YouTube's own UI can never desync the room.
const shield = $('#click-shield');
let clickTimer = null;
let shieldTouch = false; // the last press on the movie was a finger or pen (gestures handle it)
let hudWasHidden = false;
shield.addEventListener('pointerdown', (e) => {
  shieldTouch = isTouch(e);
  hudWasHidden = document.body.classList.contains('idle'); // before the window's wake() shows it
});
shield.addEventListener('click', () => {
  if (laser.active || shieldTouch) return; // drawing with the laser, or a tap (see gestures)
  // Wait briefly so a double-click (fullscreen) doesn't also toggle playback twice.
  clearTimeout(clickTimer);
  clickTimer = setTimeout(() => session?.sync.controllable && session.sync.toggle(), 220);
});
shield.addEventListener('dblclick', () => {
  clearTimeout(clickTimer);
  if (!shieldTouch) toggleFullscreen();
});

// A pill in the middle (or on the side being tapped) saying what a gesture or key just did.
const gestureHint = $('#gesture-hint');
let gestureHintTimer = null;
function showHint(side, iconName, text, level = null) {
  gestureHint.dataset.side = side;
  gestureHint.replaceChildren(
    icon(iconName),
    h('span', { text }),
    ...(level === null ? [] : [h('span', { class: 'gesture-meter', style: `--v:${level.toFixed(3)}` }, [h('i')])]),
  );
  gestureHint.classList.add('show');
  clearTimeout(gestureHintTimer);
  gestureHintTimer = setTimeout(() => gestureHint.classList.remove('show'), 800);
}

function setFill(fill) {
  if (settings.fill !== fill) {
    settings.fill = fill;
    $('#fill-toggle').checked = fill;
    storage.set('cinema.settings', settings);
    layoutPicture();
  }
  showHint('center', fill ? 'expand' : 'shrink', fill ? 'Fill screen' : 'Whole picture');
}

function adjustBrightness(delta) {
  settings.brightness = clamp(settings.brightness + delta, 0.2, 1);
  applySettings();
  showHint('left', 'sun', `Brightness ${Math.round(settings.brightness * 100)}%`, (settings.brightness - 0.2) / 0.8);
}

function adjustVolume(delta) {
  if (volumeLocked) return showHint('right', 'volume', 'Use the volume buttons');
  settings.movieVolume = clamp(settings.movieVolume + delta, 0, 1);
  movieVol.value = String(Math.round(settings.movieVolume * 100));
  applySettings();
  showHint('right', 'volume', `Volume ${movieVol.value}%`, settings.movieVolume);
}

// Phones and tablets: tap shows/hides the controls, double-tap a side skips 10 s (keep tapping
// for more), double-tap the middle plays/pauses, swipe up/down for brightness (left) or volume
// (right), pinch to fill the screen or fit the whole picture.
setupTouchGestures(shield, {
  enabled: () => Boolean(session) && !laser.active,
  tap: () => !hudWasHidden && hideHud(),
  togglePlay: () => {
    if (!session.sync.controllable) return;
    const wasPlaying = document.body.classList.contains('is-playing');
    session.sync.toggle();
    showHint('center', wasPlaying ? 'pause' : 'play', wasPlaying ? 'Pause' : 'Play');
  },
  seekPreview: (total) => {
    if (!session?.sync.controllable) return false;
    showHint(total < 0 ? 'left' : 'right', total < 0 ? 'rewind' : 'ffwd', `${total < 0 ? '−' : '+'}${Math.abs(total)} s`);
    return true;
  },
  seek: (total) => session?.sync.seekBy(total),
  swipe: (side, delta) => (side === 'left' ? adjustBrightness(delta) : adjustVolume(delta)),
  pinch: (intent) => setFill(intent === 'fill'),
});

// Streaming quality picker (applies live to an ongoing share/stream).
function renderQualityPicker() {
  $('#quality-picker').replaceChildren(
    ...Object.entries(STREAM_PRESETS).map(([id, p]) =>
      h('button', { type: 'button', role: 'radio', 'aria-checked': String(id === settings.quality), 'data-preset': id, title: p.note }, [
        p.label,
        h('small', { text: p.detail }),
        h('small', { text: p.note }),
      ]),
    ),
  );
}
$('#quality-picker').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-preset]');
  if (!btn) return;
  settings.quality = btn.dataset.preset;
  storage.set('cinema.settings', settings);
  renderQualityPicker();
  session?.rtc.setMoviePreset(currentPreset());
  if (local.own?.display) applyDisplayPreset(local.own.display.getVideoTracks()[0], currentPreset());
  toast(`Streaming quality: ${currentPreset().label} (${currentPreset().detail})`);
});
renderQualityPicker();

$('#unblock').addEventListener('click', () => {
  $('#unblock').hidden = true;
  session?.sync.unblock();
  soundtracks.unblock();
  if (player.srcObject) player.play().catch(() => {});
});

// Close dialogs by clicking the backdrop.
for (const dialog of $$('dialog')) {
  if (dialog.id === 'join-dialog') continue;
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });
}

// Floating chat (danmaku): new messages glide across the top of the movie instead of popping
// up as toasts. Each viewer's own choice (D, or the button in the chat panel).
const danmaku = new Danmaku($('#danmaku-layer'), {
  getTop: () => {
    const bar = $('#topbar');
    return bar.offsetTop + bar.offsetHeight + 6; // its height, ignoring the slide-away animation
  },
});
function setDanmaku(on, { announce = true } = {}) {
  settings.danmaku = on;
  storage.set('cinema.settings', settings);
  danmaku.setEnabled(on);
  $('#danmaku-btn').setAttribute('aria-pressed', String(on));
  $('#danmaku-btn').classList.toggle('on', on);
  if (announce) toast(on ? 'Floating chat on: new messages fly across the movie (D)' : 'Floating chat off', { duration: 2200 });
}
setDanmaku(settings.danmaku, { announce: false });
document.addEventListener('chat:new', ({ detail }) => danmaku.add(detail));
document.addEventListener('chat:peek', ({ detail }) => {
  if (!settings.danmaku) toast(`${detail.name}: ${detail.text}`, { tone: 'chat', duration: 4000 });
});

document.addEventListener('keydown', (e) => {
  if (!session || e.target.closest('input, textarea, select, [contenteditable]') || document.querySelector('dialog[open]')) {
    if (e.key === 'Escape' && session?.chat.open) session.chat.toggle(false);
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const key = e.key.toLowerCase();
  const handled = {
    ' ': () => session.sync.toggle(),
    k: () => session.sync.toggle(),
    arrowleft: () => session.sync.seekBy(-10),
    arrowright: () => session.sync.seekBy(10),
    j: () => session.sync.seekBy(-10),
    l: () => session.sync.seekBy(10),
    f: toggleFullscreen,
    c: () => session.chat.toggle(),
    m: toggleMic,
    v: toggleCam,
    r: () => session.reactions.toggleTray(),
    p: toggleLaser,
    z: () => setFill(!settings.fill),
    d: () => setDanmaku(!settings.danmaku),
    o: togglePopOut,
    i: actions['toggle-stats'],
    s: () => subtitles.toggleVisible() || $('#subs-dialog').showModal(),
    '[': () => subtitles.earlier(),
    ']': () => subtitles.later(),
    escape: () => session.chat.open && session.chat.toggle(false),
  }[key];
  if (handled) {
    e.preventDefault();
    handled();
  } else if (/^[1-8]$/.test(key)) {
    session.reactions.sendByIndex(Number(key) - 1);
  }
});

// Closing or reloading the page is deliberate: tell the server so a stream we host ends now
// instead of after the reconnect grace period.
window.addEventListener('pagehide', () => {
  if (socket?.connected && session) socket.emit('room:leave');
});

window.addEventListener('beforeunload', () => {
  local.camTrack?.stop();
  local.micTrack?.stop();
  releaseOwnMedia();
});
