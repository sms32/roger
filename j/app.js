import { Radio, isCode, normalizeCode, parseInvitation, showCode } from './radio.js';
import { PhoneAudio } from './audio.js';

const $ = (id) => document.getElementById(id);
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private window */ } },
};
const builtInRelay = document.querySelector('meta[name=roger-relay]').content;
const isAndroid = /Android/i.test(navigator.userAgent);

let myId = store.get('et-id');
if (!myId) store.set('et-id', (myId = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('')));

let invite, radio, audio, line, talks, hasMic, pressed, talking, asking, link, flash, flashTimer, wakeLock;

// ---------------------------------------------------------------- join

function readInvitation() {
  invite = parseInvitation(location.hash);
  if (invite) {
    $('code').value = showCode(invite.code);
    if (invite.event) $('title').textContent = `Join “${invite.event}”`;
  }
  $('android').hidden = !(isAndroid && invite);
  $('openapp').href = `roger://join?${location.hash.slice(1)}`;
}
readInvitation();
addEventListener('hashchange', () => { if (!radio) readInvitation(); });
$('name').value = store.get('et-name') ?? '';

// Events joined before, on this phone only: [{ code, event, relay }], newest first.
const pastEvents = () => { try { return JSON.parse(store.get('et-past') ?? '[]').filter((p) => isCode(p.code)); } catch { return []; } };
let lastCode = '', remembered = '';

function rememberEvent(code, event, relay) {
  if (remembered === code + event) return;
  remembered = code + event;
  store.set('et-past', JSON.stringify([{ code, event, relay }, ...pastEvents().filter((p) => p.code !== code && p.code !== lastCode)].slice(0, 5)));
  lastCode = code; // a revoked code is replaced by the new one
}

function showPast() {
  // An invitation was opened: that one is meant.
  const list = invite ? [] : pastEvents();
  $('past').hidden = !list.length;
  $('pastlist').replaceChildren(...list.map((p) => {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = p.event || showCode(p.code);
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'small';
    b.textContent = 'Join';
    b.setAttribute('aria-label', `Join ${name.textContent}`);
    b.onclick = () => {
      location.hash = `c=${p.code}&e=${encodeURIComponent(p.event)}&r=${encodeURIComponent(p.relay)}`;
      readInvitation();
      $('form').requestSubmit();
    };
    li.append(name, b);
    return li;
  }));
}
showPast();
addEventListener('hashchange', () => { if (!radio) showPast(); });

const supported = window.AudioWorkletNode && window.WebAssembly && window.WebSocket && crypto.subtle;
if (!supported) {
  $('problem').textContent = 'This browser is too old for Roger. Update iOS, or use Safari.';
  $('go').disabled = true;
}

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = normalizeCode($('code').value);
  const name = $('name').value.trim();
  const problem = (text, field) => { $('problem').textContent = text; field?.focus(); };
  if (!isCode(code)) return problem('The event code has 10 letters and numbers.', $('code'));
  if (!name) return problem('Enter your name, so the others know who is talking.', $('name'));
  problem('');
  store.set('et-name', name);
  $('go').disabled = true;
  $('go').textContent = 'Starting…';
  try {
    audio = new PhoneAudio();
    const ready = audio.open();
    [hasMic] = await Promise.all([audio.openMic(), ready]);
    audio.setVolume($('volume').value / 100);
    begin(code, name);
  } catch (err) {
    console.error(err);
    audio?.shut();
    audio = null;
    problem('Sound could not be started. Reload the page and try again.');
  }
  $('go').disabled = false;
  $('go').textContent = 'Join';
});

function begin(code, name) {
  lastCode = remembered = '';
  line = { event: invite?.code === code ? invite.event : '', session: '', talk: 0, speaker: null, members: [] };
  talks = [];
  pressed = talking = asking = false;
  flash = null;
  link = 'searching';
  $('join').hidden = true;
  $('talk').hidden = false;
  // Only the relay from the invitation itself, not one left over from another code.
  const relay = (invite?.code === code && invite.relay) || builtInRelay;
  radio = new Radio({ code, id: myId, name, relay }, {
    link: (l) => { link = l; if (l !== 'connected') stopTalking(); draw(); },
    state: onState,
    grant: onGrant,
    deny: (who, why) => { asking = false; audio.busy(); show(who ? `${who} is talking` : why || 'The line is busy'); },
    voice: (v) => { if (!talking) audio.voice(v.talk, v.seq, v.opus); },
    text: (talk, text) => { const t = talks.find((x) => x.talk === talk); if (t) { t.text = text; draw(); } },
    missed: (m) => {
      if (talks.some((t) => t.talk === m.talk)) return;
      talks.push({ talk: m.talk, name: m.name, at: Date.now() - m.ago, text: m.text || 'Said while you were away' });
      talks.sort((a, b) => a.talk - b.talk);
      draw();
    },
    code: (c) => { if (location.hash) history.replaceState(null, '', `#c=${c}&e=${encodeURIComponent(line.event)}&r=${encodeURIComponent(relay)}`); readInvitation(); },
    ended: (reason) => finish(reason),
  });
  radio.start();
  keepScreenOn();
  draw();
}

function finish(reason) {
  audio?.shut();
  radio = audio = null;
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  $('talk').hidden = true;
  $('join').hidden = false;
  $('problem').textContent = reason;
  showPast();
}

$('leave').addEventListener('click', async () => {
  const r = radio;
  finish('You left the event.');
  await r?.stop();
});

// ---------------------------------------------------------------- the line

function onState(s) {
  const before = line;
  const sameRun = s.session === before.session;
  if (!sameRun) talks = [];
  const ended = before.speaker && (!s.speaker || s.talk !== before.talk);
  const started = s.speaker && (!before.speaker || s.talk !== before.talk);
  line = { ...s, event: s.event || before.event };
  rememberEvent(radio.code, line.event, radio.relay);
  if (ended && before.speaker !== myId) audio.talkEnded();
  if (started) {
    const mine = s.speaker === myId;
    talks.push({ talk: s.talk, name: mine ? 'You' : nameOf(s.speaker), at: Date.now() });
    if (talks.length > 50) talks.shift();
    if (!mine) audio.talkStarted(s.talk);
  }
  if (talking && s.speaker !== myId) { // the host freed the line: time limit or muted
    stopTalking();
    audio.busy();
  }
  draw();
}

const nameOf = (id) => line.members.find((m) => m.id === id)?.name ?? 'Someone';

// ---------------------------------------------------------------- talking

async function press() {
  if (pressed || !radio) return;
  pressed = true;
  if (!hasMic) {
    hasMic = await audio.openMic();
    if (!hasMic) show('The microphone is blocked. Allow it in the browser settings for this page');
    pressed = false; // the question took the finger off the button
    return draw();
  }
  hasMic = await audio.wake();
  if (!pressed || !radio || !hasMic) return draw();
  if (link !== 'connected') { audio.busy(); return; }
  asking = true;
  radio.requestTalk();
  draw();
}

function release() {
  if (!pressed) return;
  pressed = false;
  if (asking) radio?.releaseTalk();
  asking = false;
  stopTalking();
  draw();
}

function onGrant(talk) {
  asking = false;
  if (!pressed) return radio.releaseTalk();
  talking = true;
  const r = radio;
  let seq = 0;
  audio.clear();
  audio.beep(1100, 70);
  // The line is freed after the last word was sent.
  audio.startMic((opus) => r.sendVoice(talk, seq++, opus), () => r.releaseTalk());
  draw();
}

function stopTalking() {
  if (!talking) return;
  talking = false;
  audio?.stopMic();
}

const ptt = $('ptt');
ptt.addEventListener('pointerdown', (e) => {
  if (e.button) return;
  e.preventDefault();
  try { ptt.setPointerCapture(e.pointerId); } catch { /* not needed */ }
  press();
});
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) ptt.addEventListener(type, release);
// iPhones would show a magnifier or a menu on a long press.
ptt.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
ptt.addEventListener('contextmenu', (e) => e.preventDefault());
ptt.addEventListener('keydown', (e) => { if ([' ', 'Enter'].includes(e.key)) { e.preventDefault(); if (!e.repeat) press(); } });
ptt.addEventListener('keyup', (e) => { if ([' ', 'Enter'].includes(e.key)) release(); });
ptt.addEventListener('blur', release);

$('volume').addEventListener('input', (e) => { audio?.setVolume(e.target.value / 100); $('percent').textContent = `${e.target.value}%`; });

// ---------------------------------------------------------------- staying awake

async function keepScreenOn() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* low battery: the screen may turn off */ }
}
document.addEventListener('visibilitychange', () => {
  if (!radio) return;
  if (document.hidden) return release();
  keepScreenOn();
  audio.wake();
  radio.wake();
});
addEventListener('online', () => radio?.wake());
// After a phone call iPhones keep the sound paused until the next tap.
addEventListener('pointerdown', () => { if (audio && audio.ctx.state !== 'running') audio.wake(); });

// ---------------------------------------------------------------- drawing

function show(message) {
  flash = message;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { flash = null; draw(); }, 2500);
  draw();
}

function draw() {
  if (!radio) return;
  const other = line.speaker && line.speaker !== myId ? nameOf(line.speaker) : null;
  const [state, label, who] =
    link === 'searching' ? ['off', 'CONNECTING', 'Looking for the host…']
    : link === 'nohost' ? ['off', 'NOT FOUND YET', 'No host with this code is online. Check the code and that the host allows internet']
    : link === 'waiting' ? ['off', 'WAITING', 'The host has to let you in']
    : link === 'reconnecting' ? ['off', 'CONNECTION LOST', 'Reconnecting…']
    : talking ? ['live', 'ON AIR', 'You are talking']
    : flash ? ['busy', 'NOT SENT', flash]
    : other ? ['busy', 'TALKING NOW', other]
    : asking ? ['asking', 'ONE MOMENT', 'Asking for the line…']
    : ['ready', 'LINE FREE', hasMic ? 'Ready to talk' : 'Listening only. Tap the button to allow the microphone'];
  $('talk').dataset.state = state;
  $('label').textContent = label;
  if ($('who').textContent !== who) $('who').textContent = who;
  $('pttlabel').textContent = talking ? 'RELEASE TO END' : hasMic ? 'HOLD TO TALK' : 'ALLOW MIC';
  $('event').textContent = line.event || 'Roger';
  const online = line.members.filter((m) => m.online).length;
  $('people').textContent = online ? `${online} ${online === 1 ? 'person' : 'people'} in the event` : '';
  $('none').hidden = talks.length > 0;
  $('recent').replaceChildren(...talks.slice().reverse().map((t) => {
    const li = document.createElement('li');
    const name = document.createElement('b');
    const time = document.createElement('time');
    name.textContent = t.name;
    time.textContent = new Date(t.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    li.append(name, time);
    if (t.text) { const p = document.createElement('p'); p.textContent = t.text; li.append(p); }
    return li;
  }));
}
