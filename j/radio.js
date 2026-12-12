// A Roger member that reaches the host through the internet relay.
// Speaks the same protocol as the Android app (net/MemberClient.kt, net/Protocol.kt, net/SessionCrypto.kt).
// No page code in here, so Node can test it against the Android host.

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const utf8 = new TextEncoder();
const text = new TextDecoder();

export const normalizeCode = (s) => [...s.toUpperCase()]
  .map((c) => ({ O: '0', I: '1', L: '1', U: 'V' })[c] ?? c).filter((c) => ALPHABET.includes(c)).join('');
export const isCode = (c) => c.length === 10;
export const showCode = (c) => (c.length > 5 ? `${c.slice(0, 5)}-${c.slice(5)}` : c);

/** Reads what follows '#' in an invitation link. Null when there is no valid code. */
export function parseInvitation(hash) {
  const q = new URLSearchParams(hash.replace(/^#/, ''));
  const code = normalizeCode(q.get('c') ?? '');
  if (!isCode(code)) return null;
  const relay = (q.get('r') ?? '').replace(/\/+$/, '');
  return {
    code,
    event: (q.get('e') ?? '').slice(0, 40),
    relay: /^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[\w\-./]*)?$|^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(relay) ? relay : null,
  };
}

const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const random = (n) => crypto.getRandomValues(new Uint8Array(n));

async function deriveKeys(code) {
  const secret = await crypto.subtle.importKey('raw', utf8.encode(code), 'PBKDF2', false, ['deriveBits']);
  const master = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: utf8.encode('EventTalk.v2'), iterations: 120000 }, secret, 256);
  const mac = await crypto.subtle.importKey('raw', master, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expand = async (label) => new Uint8Array(await crypto.subtle.sign('HMAC', mac, utf8.encode(label)));
  return {
    key: await crypto.subtle.importKey('raw', await expand('packet-key'), 'AES-GCM', false, ['encrypt', 'decrypt']),
    room: hex((await expand('relay-room')).slice(0, 16)),
  };
}

const PING_MS = 6000, SILENT_MS = 15000, HELLO_MS = 4000;

/**
 * Events, all optional:
 *  link('searching' | 'nohost' | 'waiting' | 'connected' | 'reconnecting'), state(json), grant(talk),
 *  deny(name, reason), voice({talk, seq, id, opus}), text(talk, text), missed(json), code(code), ended(reason)
 */
export class Radio {
  constructor({ code, id, name, relay }, events) {
    Object.assign(this, { code, id, name, relay, events });
    this.link = '';
    this.joined = false;
    this.lastTalk = 0;
    this.request = 0;
    this.open = false; // a talk request without an answer yet
    this.failures = 0;
  }

  async start() {
    this.running = true;
    this.setLink('searching');
    await this.useCode(this.code);
    if (!this.running) return;
    this.connect();
    this.timer = setInterval(() => this.tick(), 500);
  }

  async stop() {
    if (!this.running) return;
    if (this.up) await this.send({ t: 'bye', id: this.id });
    this.close();
  }

  /** The page is visible again or the network changed: check the connection now. */
  wake() {
    if (!this.running || !this.keys) return;
    if (!this.ws || this.ws.readyState > 1 || Date.now() - this.heard > PING_MS + 2000) this.reconnect();
    else if (this.up) this.ping();
  }

  requestTalk() {
    if (!this.up) return this.emit('deny', null, 'Not connected to the host');
    this.open = true;
    this.requestedAt = Date.now();
    this.send({ t: 'req', id: this.id, n: ++this.request });
  }

  releaseTalk() {
    this.open = false;
    if (this.up) this.send({ t: 'rel', id: this.id, n: this.request });
  }

  sendVoice(talk, seq, opus) {
    // The connection can't keep up: skip voice instead of falling behind.
    if (!this.up || this.ws.bufferedAmount > 16000) return;
    const id = utf8.encode(this.id);
    const b = new Uint8Array(10 + id.length + opus.length);
    const v = new DataView(b.buffer);
    b[0] = 0x56; // 'V'
    v.setInt32(1, talk);
    v.setInt32(5, seq);
    b[9] = id.length;
    b.set(id, 10);
    b.set(opus, 10 + id.length);
    return this.sendBytes(b);
  }

  // ---- connection

  async useCode(code) {
    this.code = code;
    this.keys = await deriveKeys(code);
    this.stream = random(8);
    this.counter = 0;
    this.nonce = hex(random(8));
    this.hostStream = null;
    this.seen = new Map();
    this.sending = Promise.resolve();
    this.receiving = Promise.resolve();
  }

  connect() {
    clearTimeout(this.retry);
    const ws = new WebSocket(`${this.relay.replace(/^http/, 'ws')}/v1/room/${this.keys.room}?role=member`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.heard = Date.now();
    ws.onopen = () => { this.failures = 0; this.heard = Date.now(); };
    ws.onmessage = (m) => {
      if (this.ws !== ws || typeof m.data === 'string') return;
      // Decryption takes a moment: keep packets in order.
      this.receiving = this.receiving.then(() => (this.ws === ws ? this.onRelay(new Uint8Array(m.data)) : null))
        .catch((e) => console.warn('Roger packet:', e));
    };
    ws.onclose = () => {
      if (this.ws !== ws || !this.running) return;
      this.ws = null;
      this.lost();
      const wait = Math.min(500 * 2 ** Math.min(++this.failures, 5), 10000);
      this.retry = setTimeout(() => this.connect(), wait);
    };
  }

  reconnect() {
    const old = this.ws;
    this.ws = null;
    old?.close();
    this.lost();
    this.failures = 0;
    this.connect();
  }

  lost() {
    if (this.up) this.lostAt = Date.now();
    this.up = false;
    this.open = false;
  }

  async onRelay(m) {
    this.heard = Date.now();
    if (m[0] === 6) { this.hostHere = true; return this.hello(); }
    if (m[0] === 7) {
      this.hostHere = false;
      this.lost();
      if (!this.joined) this.setLink('nohost');
      return;
    }
    if (m[0] === 1) return this.onPacket(m.subarray(1));
  }

  async onPacket(data) {
    if (data.length <= 28) return;
    let plain;
    try {
      plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(0, 12) }, this.keys.key, data.slice(12)));
    } catch { return; } // not from this event
    // Each packet counts once, so a recorded one can't be sent again.
    const stream = hex(data.subarray(0, 8));
    const counter = new DataView(data.buffer, data.byteOffset + 8, 4).getUint32(0);
    if (counter <= (this.seen.get(stream) ?? 0)) return;
    this.seen.set(stream, counter);

    const fromHost = stream === this.hostStream;
    if (plain[0] === 0x56) {
      if (!fromHost || !this.up || plain.length < 11) return;
      const v = new DataView(plain.buffer);
      const end = 10 + plain[9];
      if (plain.length <= end) return;
      this.emit('voice', { talk: v.getInt32(1), seq: v.getInt32(5), id: text.decode(plain.subarray(10, end)), opus: plain.slice(end) });
    } else if (plain[0] === 0x43) {
      await this.onControl(JSON.parse(text.decode(plain.subarray(1))), stream, fromHost);
    }
  }

  async onControl(j, stream, fromHost) {
    // The host repeats our random number, which proves that its answer is fresh.
    const answersMe = j.hn === this.nonce;
    if (j.t === 'pending' && answersMe) {
      this.hostStream = stream;
      this.waiting = true;
      this.setLink('waiting');
    } else if (j.t === 'welcome' && answersMe) {
      const back = this.joined && !this.up;
      const known = this.lastTalk;
      this.hostStream = stream;
      this.waiting = false;
      this.up = true;
      this.joined = true;
      this.setLink('connected');
      this.onState(j);
      if (back) this.send({ t: 'missed?', id: this.id, after: known });
    } else if (j.t === 'rejected' && answersMe) {
      if (j.reason === 'rejoin') return this.hello();
      this.end(j.reason || 'The host declined');
    } else if (fromHost) {
      switch (j.t) {
        case 'state': if (this.up) this.onState(j); break;
        case 'grant':
          if (this.open && j.n === this.request) { this.open = false; this.emit('grant', j.talk); }
          break;
        case 'deny':
          if (this.open) { this.open = false; this.emit('deny', j.speaker || null, j.reason || null); }
          break;
        case 'text': this.emit('text', j.talk, j.text); break;
        case 'missed': this.emit('missed', j); break;
        case 'kick': this.end(j.reason || 'You were removed by the host'); break;
        case 'end': this.end(j.reason || 'The host ended the event'); break;
        case 'rekey': await this.moveTo(j.code); break;
      }
    }
  }

  onState(j) {
    this.lastTalk = Math.max(this.lastTalk, j.talk || 0);
    this.emit('state', {
      event: j.event || '', session: j.sess || '', talk: j.talk || 0, speaker: j.speaker || null,
      members: (j.members || []).map((m) => ({ id: m.id, name: m.name, role: m.role, host: !!m.host, online: m.online !== false, muted: !!m.muted })),
    });
  }

  /** The host replaced the event code: follow it to the new room. */
  async moveTo(code) {
    if (typeof code !== 'string' || !isCode(code) || code === this.code) return;
    const old = this.ws;
    this.ws = null;
    old?.close();
    this.lost();
    await this.useCode(code);
    if (!this.running) return;
    this.emit('code', code);
    this.connect();
  }

  hello() {
    this.helloAt = Date.now();
    return this.send({ t: 'hello', id: this.id, name: this.name, hn: this.nonce, n: this.open ? this.request - 1 : this.request });
  }

  ping() {
    this.pingAt = Date.now();
    return this.send({ t: 'ping', id: this.id, hn: this.nonce });
  }

  tick() {
    const now = Date.now();
    if (!this.up && this.joined && !this.waiting && now - this.lostAt > 1500) this.setLink('reconnecting');
    if (this.open && now - this.requestedAt > 3000) {
      this.releaseTalk();
      this.emit('deny', null, 'The host did not answer');
    }
    if (this.ws?.readyState !== 1) {
      if (this.ws && now - this.heard > SILENT_MS) this.reconnect(); // stuck while connecting
      return;
    }
    if (this.up || this.waiting) {
      if (now - this.heard > SILENT_MS) return this.reconnect();
      if (now - (this.pingAt ?? 0) > PING_MS) this.ping();
    } else if (this.hostHere && now - (this.helloAt ?? 0) > HELLO_MS) {
      this.hello();
    }
  }

  // ---- sending

  send(json) {
    return this.sendBytes(utf8.encode('C' + JSON.stringify(json)));
  }

  /** Encrypts in order and sends. Resolves when the packet was handed to the browser. */
  sendBytes(plain) {
    const { ws, keys } = this;
    const iv = new Uint8Array(12);
    iv.set(this.stream);
    new DataView(iv.buffer).setUint32(8, ++this.counter);
    return (this.sending = this.sending.then(async () => {
      const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, keys.key, plain));
      if (ws?.readyState !== 1) return;
      const out = new Uint8Array(13 + sealed.length);
      out[0] = 1;
      out.set(iv, 1);
      out.set(sealed, 13);
      ws.send(out);
    }).catch((e) => console.warn('Roger send:', e)));
  }

  setLink(link) {
    if (this.link === link) return;
    this.link = link;
    this.emit('link', link);
  }

  emit(name, ...args) {
    this.events[name]?.(...args);
  }

  end(reason) {
    if (!this.running) return;
    this.close();
    this.emit('ended', reason);
  }

  close() {
    this.running = false;
    this.up = false;
    clearInterval(this.timer);
    clearTimeout(this.retry);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }
}
