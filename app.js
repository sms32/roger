// Push-to-talk demo. The static is made here in the browser, the same way the app makes it.
const demo = document.querySelector('.demo'), stage = document.querySelector('.stage');
const ptt = demo.querySelector('.ptt'), soundButton = demo.querySelector('.sound');
const [label, title] = demo.querySelector('.status').children, word = ptt.querySelector('span');
let sound = true, audio, held = false, clock, replies = [], turn = 0;
const ANSWERS = [['Ben', 'Copy, camera two is ready.'], ['Cara', 'Doors open at six.'], ['David', 'Sound check in five.']];
const voices = {}; // decoded radio voice clips, loaded on the first press

function burst(ms, click) {
  if (!sound) return;
  audio ??= new (window.AudioContext || window.webkitAudioContext)();
  audio.resume();
  const rate = audio.sampleRate, n = rate * ms / 1000 | 0, buffer = audio.createBuffer(1, n, rate), out = buffer.getChannelData(0);
  for (let i = 0, flutter = 1; i < n; i++) {
    if (i % 140 === 0) flutter = .7 + Math.random() * .6;
    out[i] = (Math.random() * 2 - 1) * flutter * Math.min(1, i / 90) * Math.min(1, (n - i) / 180) * (1 - .45 * i / n);
    if (click && i < rate / 125) out[i] += Math.sin(2 * Math.PI * 180 * i / rate) * .5;
  }
  const source = audio.createBufferSource(), band = audio.createBiquadFilter(), gain = audio.createGain();
  source.buffer = buffer; band.type = 'bandpass'; band.frequency.value = 2100; band.Q.value = .7; gain.gain.value = .22;
  source.connect(band).connect(gain).connect(audio.destination);
  source.start();
}

function loadVoices() {
  if (!audio || voices.loading) return;
  voices.loading = true;
  for (const [name] of ANSWERS) {
    fetch(`audio/${name.toLowerCase()}.mp3`).then(r => r.arrayBuffer()).then(b => audio.decodeAudioData(b))
      .then(buffer => { voices[name] = buffer; }).catch(() => {});
  }
}

function speak(name) {
  if (!sound) return;
  if (!voices[name]) { loadVoices(); return; }
  const source = audio.createBufferSource(), gain = audio.createGain();
  source.buffer = voices[name]; gain.gain.value = .9;
  source.connect(gain).connect(audio.destination);
  source.start();
  replies.push(source);
}

function show(state, small, strong, button) {
  demo.dataset.state = state;
  label.textContent = small; title.textContent = strong; word.textContent = button;
  stage.classList.toggle('on', state !== 'ready');
}

function press() {
  if (held) return;
  held = true;
  replies.forEach(r => typeof r === 'number' ? clearTimeout(r) : r.stop());
  const start = Date.now();
  show('live', 'ON AIR', 'You are speaking', 'RELEASE TO STOP');
  burst(320, true);
  loadVoices();
  clock = setInterval(() => { word.textContent = `${((Date.now() - start) / 1000).toFixed(1)} s`; }, 100);
}

function release() {
  if (!held) return;
  held = false;
  clearInterval(clock);
  burst(200, false);
  show('ready', 'LINE FREE', 'The crew heard you', 'HOLD TO TALK');
  const [name, text] = ANSWERS[turn++ % ANSWERS.length];
  replies = [
    setTimeout(() => { show('busy', 'LINE BUSY', `${name} is speaking`, 'LINE BUSY'); burst(320, true); }, 1400),
    setTimeout(() => speak(name), 1750),
    setTimeout(() => { show('ready', `${name.toUpperCase()} SAID`, text, 'HOLD TO TALK'); burst(200, false); }, 3900),
  ];
}

ptt.addEventListener('pointerdown', e => { if (e.button) return; ptt.setPointerCapture(e.pointerId); press(); });
for (const t of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) ptt.addEventListener(t, release);
ptt.addEventListener('contextmenu', e => e.preventDefault());
ptt.addEventListener('keydown', e => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); press(); } });
ptt.addEventListener('keyup', e => { if (e.key === ' ' || e.key === 'Enter') release(); });
soundButton.addEventListener('click', () => {
  sound = !sound;
  soundButton.textContent = sound ? 'Sound on' : 'Sound off';
  soundButton.setAttribute('aria-pressed', sound);
});

// iPads say they are a Mac, but a Mac has no touch screen.
if (/iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)) {
  document.body.classList.add('on-iphone');
}

// ---- Scroll effects. Everything is readable without them; reduced motion turns them off.
const root = document.documentElement, still = matchMedia('(prefers-reduced-motion: reduce)').matches;
root.classList.add('js');
document.querySelectorAll('[data-reveal=stagger]').forEach(g => [...g.children].forEach((c, i) => c.style.setProperty('--i', i)));
document.querySelectorAll('[data-reveal=words]').forEach(el => {
  el.innerHTML = el.textContent.trim().split(/\s+/).map((w, i) => `<span class="w" style="--i:${i}">${w}</span>`).join(' ');
});
const seen = new IntersectionObserver(entries => entries.forEach(e => {
  if (e.isIntersecting) { e.target.classList.add('in'); seen.unobserve(e.target); }
}), { rootMargin: '0px 0px -8% 0px', threshold: .12 });
document.querySelectorAll('[data-reveal]').forEach(el => seen.observe(el));

const head = document.querySelector('.head'), bar = document.querySelector('.progress');
const pitch = document.querySelector('.pitch'), screen = document.querySelector('.screen');
const shots = [...document.querySelectorAll('.shot')], steps = [...document.querySelectorAll('.steps li')];
let queued = false;
function onScroll() {
  queued = false;
  const y = scrollY, h = innerHeight;
  bar.style.setProperty('--p', Math.min(1, y / Math.max(1, root.scrollHeight - h)));
  head.classList.toggle('stuck', y > 8);
  steps.forEach(li => li.classList.toggle('seen', li.getBoundingClientRect().top < h * .72));
  if (still) return;
  if (y < h * 1.2) {
    pitch.style.transform = `translateY(${y * .22}px)`;
    pitch.style.opacity = Math.max(0, 1 - y / (h * .9));
    demo.style.transform = `translateY(${y * -.06}px)`;
    stage.style.setProperty('--lift', `${y * .3}px`);
  }
  const r = screen.getBoundingClientRect(), k = Math.min(1, Math.max(0, (h - r.top) / (h * .75)));
  screen.style.setProperty('--s', .86 + .14 * k);
  screen.style.setProperty('--r', 1.6 - .6 * k);
  for (const shot of shots) {
    const img = shot.firstElementChild, b = shot.getBoundingClientRect();
    const p = Math.min(1, Math.max(0, (h - b.top) / (h + b.height)));
    img.style.setProperty('--drift', `${-p * Math.max(0, img.offsetHeight - shot.clientHeight)}px`);
  }
}
addEventListener('scroll', () => { if (!queued) { queued = true; requestAnimationFrame(onScroll); } }, { passive: true });
addEventListener('resize', onScroll);
onScroll();

// ---- The film plays while it is on screen, silent until the visitor turns the sound on.
const film = document.querySelector('.film'), clip = film.querySelector('video');
const playButton = film.querySelector('.film-play'), soundToggle = film.querySelector('.film-sound');
let stopped = still, visible = false;
function sync() {
  const run = visible && !stopped;
  if (run && clip.paused) clip.play().catch(() => { stopped = true; sync(); });
  if (!run && !clip.paused) clip.pause();
  film.classList.toggle('paused', !run);
  playButton.setAttribute('aria-label', run ? 'Pause video' : 'Play video');
}
new IntersectionObserver(([e]) => { visible = e.isIntersecting; sync(); }, { threshold: .4 }).observe(clip);
playButton.addEventListener('click', () => { stopped = !stopped; sync(); });
soundToggle.addEventListener('click', () => {
  clip.muted = !clip.muted;
  soundToggle.setAttribute('aria-pressed', !clip.muted);
  soundToggle.querySelector('span').textContent = clip.muted ? 'Sound off' : 'Sound on';
  if (!clip.muted) { stopped = false; sync(); }
});
sync();
