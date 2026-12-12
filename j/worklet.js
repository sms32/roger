// Runs on the browser's audio thread. Voice is 16 kHz everywhere else; the phone's own rate is usually 48 kHz.
const RATE = 16000, FRAME = 640;

/** Microphone -> 40 ms pieces, only while talking. */
class Mic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.port.onmessage = ({ data }) => {
      if (data === 'on') Object.assign(this, { on: true, frame: new Float32Array(FRAME), n: 0, pos: 0, last: 0 });
      if (data === 'off' && this.on) {
        this.on = false;
        if (this.n > 0) this.port.postMessage(this.frame); // the rest of the last word
        this.port.postMessage('done');
      }
    };
  }

  process([input]) {
    const x = input?.[0];
    if (!this.on || !x) return true;
    const step = sampleRate / RATE;
    // pos is where the next sample falls; -1 is the last sample of the block before.
    let p = this.pos;
    for (; p < x.length - 1; p += step) {
      const i = Math.floor(p);
      const a = i < 0 ? this.last : x[i];
      this.frame[this.n++] = a + (x[i + 1] - a) * (p - i);
      if (this.n === FRAME) {
        this.port.postMessage(this.frame);
        this.frame = new Float32Array(FRAME);
        this.n = 0;
      }
    }
    this.pos = p - x.length;
    this.last = x[x.length - 1];
    return true;
  }
}

/**
 * Plays voice without gaps. Waits until a little is stored; the wait grows when the connection is uneven,
 * and a piece is skipped when playback has fallen behind.
 */
class Speaker extends AudioWorkletProcessor {
  constructor() {
    super();
    this.delay = 2; // pieces of 40 ms
    this.clear();
    this.port.onmessage = ({ data }) => {
      if (data === 'clear') this.clear();
      else if (data === 'end') this.ended = true;
      else {
        this.ended = false;
        this.queue.push(data);
        if (this.queue.length > this.delay + 6) this.queue.shift();
      }
    };
  }

  clear() {
    Object.assign(this, { queue: [], pos: 0, a: 0, b: 0, buffering: true, waited: 0, ended: false, piece: null });
  }

  next() {
    if (!this.piece || this.at >= FRAME) {
      this.piece = this.queue.shift();
      this.at = 0;
      if (!this.piece) return null;
    }
    return this.piece[this.at++];
  }

  process(_, [output]) {
    const out = output[0];
    if (this.buffering) {
      if (!this.queue.length) {
        if (this.ended) { this.ended = false; this.port.postMessage('idle'); }
        return true;
      }
      this.waited += out.length / sampleRate;
      if (!this.ended && this.queue.length < this.delay && this.waited < this.delay * 0.04) return true;
      this.buffering = false;
    }
    const step = RATE / sampleRate;
    for (let i = 0; i < out.length; i++) {
      this.pos += step;
      while (this.pos >= 1) {
        this.pos -= 1;
        this.a = this.b;
        const s = this.next();
        if (s === null) {
          // Ran dry. In the middle of a talk: wait a little longer from now on.
          this.buffering = true;
          this.waited = 0;
          this.b = 0;
          if (!this.ended) this.delay = Math.min(this.delay + 1, 10);
          return true;
        }
        this.b = s;
      }
      out[i] = this.a + (this.b - this.a) * this.pos;
    }
    return true;
  }
}

registerProcessor('mic', Mic);
registerProcessor('speaker', Speaker);
