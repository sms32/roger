// Opus voice codec (libopus as WebAssembly), same settings as the Android app: 16 kHz mono, 40 ms, 24 kbit/s.
export const RATE = 16000;
export const FRAME = 640;

const OK = (code) => { if (code < 0) throw new Error(`opus error ${code}`); return code; };

/** @param {BufferSource} bytes content of opus.wasm */
export async function loadOpus(bytes) {
  const nothing = () => 0;
  const { instance } = await WebAssembly.instantiate(bytes, {
    wasi_snapshot_preview1: { fd_seek: nothing, fd_write: nothing, fd_close: nothing, proc_exit: nothing },
    env: { emscripten_notify_memory_growth: nothing },
  });
  const w = instance.exports;
  w._initialize();
  const packet = w.malloc(4000);
  const pcm = w.malloc(FRAME * 2);
  // Looked up every time: the memory moves when it grows.
  const samples = () => new Int16Array(w.memory.buffer, pcm, FRAME);
  const bytesAt = (n) => new Uint8Array(w.memory.buffer, packet, n);

  const encoder = w.malloc(w.opus_encoder_get_size(1));
  const decoder = w.malloc(w.opus_decoder_get_size(1));

  const resetEncoder = () => {
    OK(w.opus_encoder_init(encoder, RATE, 1, 2048)); // VOIP
    w.opus_encoder_ctl_set(encoder, 4002, 40000); // bitrate
    w.opus_encoder_ctl_set(encoder, 4010, 5); // complexity
    w.opus_encoder_ctl_set(encoder, 4012, 1); // each packet can repair the one before it
    w.opus_encoder_ctl_set(encoder, 4014, 8); // expected loss, percent
    w.opus_encoder_ctl_set(encoder, 4024, 3001); // voice
  };
  const resetDecoder = () => OK(w.opus_decoder_init(decoder, RATE, 1));
  resetEncoder();
  resetDecoder();

  const decode = (data, fec) => {
    const out = new Float32Array(FRAME);
    if (data && data.length > 4000) return out;
    if (data) bytesAt(data.length).set(data);
    const n = w.opus_decode(decoder, data ? packet : 0, data ? data.length : 0, pcm, FRAME, fec ? 1 : 0);
    const s = samples();
    for (let i = 0; i < n; i++) out[i] = s[i] / 32768; // a damaged packet stays silent
    return out;
  };

  return {
    resetEncoder,
    resetDecoder,
    /** @param {Float32Array} voice 640 samples */
    encode(voice) {
      const s = samples();
      for (let i = 0; i < FRAME; i++) s[i] = Math.max(-1, Math.min(1, voice[i])) * 32767;
      return bytesAt(OK(w.opus_encode(encoder, pcm, FRAME, packet, 1275))).slice();
    },
    decode: (data) => decode(data, false),
    /** Rebuilds a lost frame from the packet after it. */
    recover: (next) => decode(next, true),
    conceal: () => decode(null, false),
  };
}
