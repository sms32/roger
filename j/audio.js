// Microphone, loudspeaker and radio static.
import { RATE, loadOpus } from './opus.js';

/** "Kshhhk" when someone keys their radio, "ksht" when they let go. Same recipe as the Android app. */
function staticBurst(ctx, ms, click) {
  const n = (RATE * ms) / 1000;
  const buffer = ctx.createBuffer(1, n, RATE);
  const out = buffer.getChannelData(0);
  let low = 0, band = 0, flutter = 1;
  for (let i = 0; i < n; i++) {
    low += 0.75 * (Math.random() * 2 - 1 - low);
    band += 0.18 * (low - band);
    if (i % 48 === 0) flutter = 0.7 + Math.random() * 0.6;
    const env = Math.min(1, i / 30) * Math.min(1, (n - i) / 60) * (1 - (0.45 * i) / n);
    out[i] = (low - band) * flutter * env * 0.75;
    if (click && i < RATE / 125) out[i] += Math.sin((2 * Math.PI * 180 * i) / RATE) * (1 - i / (RATE / 125)) * 0.5;
  }
  return buffer;
}

export class PhoneAudio {
  /** Call directly from a tap: browsers only allow sound and the microphone then. */
  constructor() {
    const Context = window.AudioContext || window.webkitAudioContext;
    this.ctx = new Context({ latencyHint: 'interactive' });
    this.ctx.resume();
    this.talk = 0;
    this.sending = null;
  }

  async open() {
    const { ctx } = this;
    const [wasm] = await Promise.all([
      fetch(new URL('opus.wasm', import.meta.url)).then((r) => { if (!r.ok) throw new Error('opus.wasm'); return r.arrayBuffer(); }),
      ctx.audioWorklet.addModule(new URL('worklet.js', import.meta.url)),
    ]);
    this.opus = await loadOpus(wasm);

    // voice -> no rumble -> clearer words -> louder -> limiter
    const filter = (type, frequency, gain = 0, Q = 0.7) => new BiquadFilterNode(ctx, { type, frequency, gain, Q });
    this.speaker = new AudioWorkletNode(ctx, 'speaker', { numberOfInputs: 0, outputChannelCount: [1] });
    this.speaker.port.onmessage = () => this.fx(this.close); // the talk has finished playing
    this.volume = new GainNode(ctx);
    const limiter = new DynamicsCompressorNode(ctx, { threshold: -14, knee: 6, ratio: 12, attack: 0.003, release: 0.12 });
    // For very noisy places: rounds off the tips of the waves, which makes room for more (as in the app's VoiceDsp.kt).
    this.drive = new GainNode(ctx);
    this.round = new WaveShaperNode(ctx);
    this.curve = Float32Array.from({ length: 1025 }, (_, i) => { const x = ((i - 512) / 512) * 1.5; return 0.97 * (x - (x ** 3 * 4) / 27); });
    [this.speaker, filter('lowpass', 7500), filter('highpass', 180), filter('peaking', 2800, 5, 0.9), this.volume, limiter, this.drive, this.round, ctx.destination]
      .reduce((a, b) => a.connect(b));
    this.setVolume(1);
    this.open320 = staticBurst(ctx, 320, true);
    this.close = staticBurst(ctx, 200, false);
  }

  /** Asks for the microphone. False when it was refused: listening still works. */
  async openMic() {
    const { ctx } = this;
    this.setSession('play-and-record');
    try {
      // No echo cancelling: nobody hears and talks at once, and on iPhones it makes the loudspeaker quiet.
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
    } catch {
      this.setSession('playback'); // plays even when the iPhone is switched to silent
      return false;
    }
    this.micNodes?.forEach((n) => n.disconnect());
    const source = ctx.createMediaStreamSource(this.stream);
    const mic = new AudioWorkletNode(ctx, 'mic', { channelCount: 1, channelCountMode: 'explicit' });
    const chain = [
      source,
      new BiquadFilterNode(ctx, { type: 'highpass', frequency: 100 }),
      new BiquadFilterNode(ctx, { type: 'lowpass', frequency: 7000 }),
      new BiquadFilterNode(ctx, { type: 'lowpass', frequency: 7000 }),
      mic,
      new GainNode(ctx, { gain: 0 }), // keeps the microphone part running, silently
      ctx.destination,
    ];
    chain.reduce((a, b) => a.connect(b));
    this.micNodes = chain.slice(0, -1);
    this.mic = mic;
    mic.port.onmessage = ({ data }) => {
      const s = this.sending;
      if (!s) return;
      if (data === 'done') { this.sending = null; s.done(); } else s.frame(this.opus.encode(data));
    };
    return true;
  }

  setSession(type) {
    try { if (navigator.audioSession) navigator.audioSession.type = type; } catch { /* older iPhone */ }
  }

  /** After a phone call or another app took the sound. True when the microphone can be used. */
  async wake() {
    if (this.ctx.state !== 'running') await Promise.race([this.ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 1000))]);
    if (this.stream && !this.stream.getTracks().every((t) => t.readyState === 'live')) return this.openMic();
    return !!this.stream;
  }

  startMic(frame, done) {
    this.opus.resetEncoder();
    this.sending = { frame, done };
    this.mic.port.postMessage('on');
  }

  stopMic() {
    this.mic?.port.postMessage('off');
  }

  // ---- listening

  /** 0..4. Above 1 it gets louder in even steps, up to +15 dB; the limiter catches the peaks. 2..4 is denser on top. */
  setVolume(v) {
    this.volume.gain.value = v <= 1 ? v : 10 ** (((Math.min(v, 2) - 1) * 15) / 20);
    const loud = v > 2;
    this.drive.gain.value = loud ? 10 ** (((v - 2) / 2) * (11 / 20)) / 1.5 : 1;
    this.round.curve = loud ? this.curve : null;
    this.level = v;
  }

  talkStarted(talk) {
    this.talk = talk;
    this.next = -1;
    this.opus.resetDecoder();
    this.fx(this.open320);
  }

  voice(talk, seq, data) {
    if (talk !== this.talk || seq < this.next) return;
    const play = (pcm) => this.speaker.port.postMessage(pcm, [pcm.buffer]);
    const lost = this.next < 0 ? 0 : seq - this.next;
    if (lost > 0 && lost < 5) {
      for (let i = 1; i < lost; i++) play(this.opus.conceal());
      play(this.opus.recover(data));
    }
    play(this.opus.decode(data));
    this.next = seq + 1;
  }

  talkEnded() {
    this.speaker.port.postMessage('end');
  }

  clear() {
    this.speaker.port.postMessage('clear');
  }

  fx(buffer) {
    const source = new AudioBufferSourceNode(this.ctx, { buffer });
    source.connect(new GainNode(this.ctx, { gain: 0.5 * Math.min(1, this.level ?? 1) })).connect(this.ctx.destination);
    source.start();
  }

  beep(hz, ms, at = 0) {
    const t = this.ctx.currentTime + at;
    const tone = new OscillatorNode(this.ctx, { frequency: hz });
    const gain = new GainNode(this.ctx, { gain: 0.15 });
    gain.gain.setTargetAtTime(0, t + ms / 1000 - 0.02, 0.006);
    tone.connect(gain).connect(this.ctx.destination);
    tone.start(t);
    tone.stop(t + ms / 1000 + 0.03);
  }

  busy() {
    this.beep(420, 110);
    this.beep(420, 110, 0.18);
  }

  shut() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.ctx.close();
  }
}
