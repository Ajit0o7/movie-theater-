// Runs ffmpeg (compiled to WebAssembly) off the main thread: lists a movie file's audio tracks
// and converts stretches of one of them to FLAC in fragmented MP4, which MediaSource can play.
// The file is read from disk as ffmpeg needs it, never copied into memory.
//
// ffmpeg.wasm keeps global options (like -copyts) from one run to the next, so every run
// passes exactly the same global flags and nothing else global.

const GLOBAL_FLAGS = ['-hide_banner', '-loglevel', 'error', '-nostats'];
const MAX_RATE = 48000; // 96 kHz studio tracks are halved: twice the data for no audible gain

let core = null;
let stack = null; // { save, restore } for the core's C stack pointer
let input = null;
let stdout = [];
let errors = [];

class ConvertError extends Error {} // ffmpeg refused this job; the worker itself is fine

/**
 * ffmpeg.wasm ends every run by aborting, which never unwinds the C stack: each run strands a
 * little of it, and after 120–130 runs the core dies with "memory access out of bounds" (a
 * two-hour film needs about 250). Putting the stack pointer back after each run fixes that
 * (checked to 400 runs). The two functions aren't exported by name, so their minified names
 * are read from the core's own glue code; without them, a crash just restarts the converter.
 */
function stackFunctions(source) {
  const exportName = (fn) => new RegExp(`var ${fn}=function\\(\\)\\{return\\(${fn}=Module\\["asm"\\]\\["(\\w+)"\\]\\)`).exec(source)?.[1];
  const save = core.asm?.[exportName('stackSave')];
  const restore = core.asm?.[exportName('stackRestore')];
  return typeof save === 'function' && typeof restore === 'function' ? { save, restore } : null;
}

/** Runs ffmpeg or ffprobe once, leaving the core as it found it. */
function run(main, args) {
  const sp = stack?.save();
  try {
    return main(...args);
  } finally {
    core.reset();
    if (stack) stack.restore(sp);
  }
}

const handlers = {
  async load({ coreURL, wasmURL }) {
    const [{ default: createFFmpegCore }, source] = await Promise.all([
      import(coreURL),
      fetch(coreURL).then((res) => res.text()).catch(() => ''), // cached: the import just fetched it
    ]);
    // The core finds its .wasm through this URL fragment (an ffmpeg.wasm convention).
    core = await createFFmpegCore({ mainScriptUrlOrBlob: `${coreURL}#${btoa(JSON.stringify({ wasmURL, workerURL: '' }))}` });
    stack = stackFunctions(source);
    core.setLogger(({ type, message }) => {
      if (type === 'stdout') stdout.push(message);
      else if (message && !message.startsWith('Aborted')) {
        errors.push(message);
        if (errors.length > 12) errors.shift();
      }
    });
    return true;
  },

  open({ file }) {
    if (input) core.FS.unmount('/in');
    else core.FS.mkdir('/in');
    // A fixed ASCII name: real file names can hold anything. The extension helps ffmpeg.
    const extension = /\.[a-z0-9]{1,5}$/i.exec(file.name || '')?.[0].toLowerCase() ?? '';
    const name = `input${extension}`;
    core.FS.mount(core.FS.filesystems.WORKERFS, { blobs: [{ name, data: file }] }, '/in');
    input = `/in/${name}`;
    return true;
  },

  probe() {
    stdout = [];
    errors = [];
    run(core.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', input]);
    try {
      return JSON.parse(stdout.join('\n'));
    } catch {
      throw new ConvertError(errors.join(' ') || 'ffprobe could not read this file');
    }
  },

  convert({ stream, start, duration, sampleRate }) {
    errors = [];
    const out = '/chunk.mp4';
    const ret = run(core.exec, [
      ...GLOBAL_FLAGS,
      '-ss', start.toFixed(6),
      '-i', input,
      '-t', duration.toFixed(6),
      '-map', `0:a:${stream}`,
      '-vn', '-sn', '-dn',
      '-map_metadata', '-1',
      '-ac', '2', // stereo downmix with the standard Dolby/ITU coefficients
      // The chunk starts exactly at `start`: where the sound begins later (a soundtrack that
      // starts after the picture, or a gap), it is padded with silence instead of being
      // pulled early. Mid-stream this changes nothing (checked bit for bit).
      '-af', `aresample=${sampleRate > MAX_RATE ? `${MAX_RATE}:` : ''}async=1:first_pts=0`,
      '-c:a', 'flac', '-compression_level', '0', '-sample_fmt', 's16', // lossless and fast: chunks join seamlessly
      '-f', 'mp4', '-movflags', '+empty_moov+default_base_moof+frag_keyframe', '-strict', '-2',
      out,
    ]);
    let bytes = null;
    try {
      bytes = core.FS.readFile(out);
      core.FS.unlink(out);
    } catch {
      /* nothing written */
    }
    if (ret !== 0) throw new ConvertError(errors.join(' ') || `ffmpeg stopped (${ret})`);
    return bytes ?? new Uint8Array(0); // empty: no sound in this stretch (past the end of the soundtrack)
  },
};

self.onmessage = async ({ data: { id, type, args } }) => {
  try {
    const result = await handlers[type](args ?? {});
    self.postMessage({ id, result }, result instanceof Uint8Array ? [result.buffer] : []);
  } catch (err) {
    // Anything but a refused job (e.g. "memory access out of bounds") leaves ffmpeg unusable.
    self.postMessage({ id, error: String(err?.message || err), fatal: !(err instanceof ConvertError) });
  }
};
