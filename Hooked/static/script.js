/* Hooked: a four-part arrangement mixer, dealt as a hand of cards.
 *
 * Every part is decoded into an AudioBuffer and started on one AudioContext clock,
 * so the parts stay sample-locked. Section changes are scheduled as gain automation
 * at exact song positions, and the song loops by scheduling the next pass ahead of time
 * (the parts have different lengths, so native per-buffer looping would drift).
 */
(() => {
  'use strict';

  const SONG_END = 66.715588; // loop length in seconds (longest part plus ring-out)
  const SECTIONS = [
    { name: 'Verse',  start: 0,     rank: 'A' },
    { name: 'Chorus', start: 19.5,  rank: '2' },
    { name: 'Bridge', start: 41.22, rank: '3' },
  ];
  SECTIONS.forEach((s, j) => { s.end = j + 1 < SECTIONS.length ? SECTIONS[j + 1].start : SONG_END; });
  const STEMS = [
    { id: 'cr', name: 'Clean rhythm',     suit: 'spade',   file: 'static/media/cr.mp3', vol: 0.98 },
    { id: 'cl', name: 'Clean lead',       suit: 'club',    file: 'static/media/cl.mp3', vol: 1.00 },
    { id: 'dr', name: 'Distorted rhythm', suit: 'diamond', file: 'static/media/dr.mp3', vol: 0.94 },
    { id: 'dl', name: 'Distorted lead',   suit: 'heart',   file: 'static/media/dl.mp3', vol: 0.97 },
  ];
  const PRESETS = {
    full:   [[1, 1, 1], [1, 1, 1], [1, 1, 1], [1, 1, 1]],
    build:  [[1, 1, 1], [0, 1, 1], [0, 1, 1], [0, 0, 1]],
    clean:  [[1, 1, 1], [1, 1, 1], [0, 0, 0], [0, 0, 0]],
    dirty:  [[0, 0, 0], [0, 0, 0], [1, 1, 1], [1, 1, 1]],
    rhythm: [[1, 1, 1], [0, 0, 0], [1, 1, 1], [0, 0, 0]],
  };
  const LOOKAHEAD = 1.5;   // seconds: schedule the next loop pass this far ahead
  const START_LEAD = 0.06; // seconds between "play" and the first sample, so all parts start together
  const RAMP = 0.006;      // gain smoothing time constant, avoids clicks at section changes
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  // grid[stem][section] -> part plays in that section (card is face up)
  let grid = PRESETS.full.map(r => r.map(Boolean));

  /* ---------------- audio engine ---------------- */
  let ctx = null, buffers = [], gains = [], analysers = [], sources = [];
  let state = 'loading';        // loading | stopped | playing | paused
  let t0 = 0;                   // context time corresponding to song position 0 of the current pass chain
  let startWhen = 0, startOffset = 0;
  let nextPass = 0;             // context time at which the next loop pass begins
  let stoppedPos = 0;

  const secAt = p => { for (let k = SECTIONS.length - 1; k > 0; k--) if (p >= SECTIONS[k].start) return k; return 0; };
  const target = (i, j) => (grid[i][j] ? STEMS[i].vol : 0);

  function pos() {
    if (state !== 'playing' && state !== 'paused') return stoppedPos;
    if (ctx.currentTime < startWhen) return startOffset;
    return (ctx.currentTime - t0) % SONG_END;
  }

  function makeSource(i, when, offset) {
    const src = ctx.createBufferSource();
    src.buffer = buffers[i];
    src.connect(gains[i]);
    src.onended = () => { sources = sources.filter(s => s !== src); src.disconnect(); };
    src.start(when, offset);
    sources.push(src);
  }

  function killSources() {
    sources.forEach(s => { s.onended = null; try { s.stop(); } catch (e) { /* not started */ } s.disconnect(); });
    sources = [];
  }

  function startAt(offset) {
    killSources();
    startWhen = ctx.currentTime + START_LEAD;
    startOffset = offset;
    t0 = startWhen - offset;
    STEMS.forEach((s, i) => { if (offset < buffers[i].duration) makeSource(i, startWhen, offset); });
    nextPass = t0 + SONG_END;
    scheduleGains();
  }

  // Lay out gain automation from "now" through the last scheduled pass.
  function scheduleGains() {
    if (!ctx) return;
    const now = ctx.currentTime;
    const cur = secAt(pos());
    const silentNow = state === 'stopped' || state === 'loading' || now < startWhen; // nothing audible yet: set exactly
    STEMS.forEach((s, i) => {
      const g = gains[i].gain;
      g.cancelScheduledValues(now);
      if (silentNow) g.setValueAtTime(target(i, cur), now);
      else g.setTargetAtTime(target(i, cur), now, RAMP * 2);
    });
    if (state !== 'playing' && state !== 'paused') return;
    for (let k = Math.max(0, Math.floor((now - t0) / SONG_END)); t0 + k * SONG_END < nextPass; k++) {
      const base = t0 + k * SONG_END;
      SECTIONS.forEach((sec, j) => {
        const at = base + sec.start;
        if (at <= now + 0.005 || at < startWhen) return;
        STEMS.forEach((s, i) => gains[i].gain.setTargetAtTime(target(i, j), at - 0.004, RAMP));
      });
    }
  }

  // Lookahead: queue the next loop pass on the audio clock before the current one ends.
  setInterval(() => {
    if (state !== 'playing' || !ctx) return;
    if (ctx.currentTime > nextPass - LOOKAHEAD) {
      STEMS.forEach((s, i) => makeSource(i, nextPass, 0));
      nextPass += SONG_END;
      scheduleGains();
    }
  }, 200);

  function play() {
    if (!buffers.length) return;
    if (navigator.audioSession) { try { navigator.audioSession.type = 'playback'; } catch (e) { /* older Safari */ } }
    const wasStopped = state === 'stopped';
    state = 'playing';
    if (wasStopped) startAt(stoppedPos);
    ctx.resume();
    syncTransport();
  }
  function pause() { state = 'paused'; ctx.suspend(); syncTransport(); }
  function stop() { killSources(); state = 'stopped'; stoppedPos = 0; ctx.suspend(); scheduleGains(); syncTransport(); }
  function togglePlay() { if (state === 'playing') pause(); else play(); }
  function restart() {
    if (!buffers.length) return;
    if (state === 'stopped') { stoppedPos = 0; play(); return; }
    startAt(0);
    if (state === 'paused') play();
  }
  function seek(p) {
    p = Math.min(Math.max(0, p), SONG_END - 0.05);
    if (state === 'playing' || state === 'paused') startAt(p);
    else { stoppedPos = p; scheduleGains(); }
  }

  async function load() {
    try { ctx = new AudioContext({ sampleRate: 44100, latencyHint: 'interactive' }); }
    catch (e) { ctx = new AudioContext(); }
    const master = ctx.createGain();
    master.connect(ctx.destination);
    STEMS.forEach((s, i) => {
      const g = ctx.createGain();
      g.gain.value = target(i, 0);
      const a = ctx.createAnalyser();
      a.fftSize = 512;
      g.connect(a);
      a.connect(master);
      gains[i] = g;
      analysers[i] = a;
    });

    const got = STEMS.map(() => 0), total = STEMS.map(() => 2.6e6);
    const showProgress = () => {
      const pct = Math.min(99, Math.round(got.reduce((a, b) => a + b) / total.reduce((a, b) => a + b) * 100));
      status.textContent = `Shuffling the deck… ${pct}%`;
    };
    try {
      buffers = await Promise.all(STEMS.map(async (s, i) => {
        const res = await fetch(s.file);
        if (!res.ok) throw new Error(`${s.file}: HTTP ${res.status}`);
        total[i] = +res.headers.get('content-length') || total[i];
        let bytes;
        if (res.body && res.body.getReader) {
          const reader = res.body.getReader(), chunks = [];
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value); got[i] += value.length; showProgress();
          }
          bytes = await new Blob(chunks).arrayBuffer();
        } else {
          bytes = await res.arrayBuffer();
        }
        return ctx.decodeAudioData(bytes);
      }));
    } catch (err) {
      status.textContent = location.protocol === 'file:'
        ? 'Open this page through a web server (browsers block audio loading from file://).'
        : `Couldn't load the audio (${err.message}).`;
      status.classList.add('err');
      return;
    }
    state = 'stopped';
    status.textContent = '';
    playBtn.disabled = false;
    scheduleGains();
    syncTransport();
  }

  /* ---------------- card sounds ---------------- */
  let sfx = null, noise = null, sfxOn = true;
  function ensureSfx() {
    if (sfx) return;
    try {
      sfx = new AudioContext();
      const len = Math.floor(sfx.sampleRate * 0.12);
      noise = sfx.createBuffer(1, len, sfx.sampleRate);
      const d = noise.getChannelData(0);
      for (let k = 0; k < len; k++) d[k] = (Math.random() * 2 - 1) * Math.pow(1 - k / len, 2.5);
    } catch (e) { sfx = null; }
  }
  // a short filtered-noise "fwip" like a card snapping over
  function flipSound(delaySec = 0) {
    if (!sfx || !sfxOn) return;
    if (sfx.state !== 'running') sfx.resume();
    const t = sfx.currentTime + 0.01 + delaySec;
    const src = sfx.createBufferSource();
    src.buffer = noise;
    src.playbackRate.value = 0.9 + Math.random() * 0.25;
    const bp = sfx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 0.8;
    bp.frequency.setValueAtTime(3600, t);
    bp.frequency.exponentialRampToValueAtTime(900, t + 0.09);
    const g = sfx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.28, t + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.11);
    src.connect(bp).connect(g).connect(sfx.destination);
    src.start(t);
    src.stop(t + 0.13);
  }
  addEventListener('pointerdown', ensureSfx, { capture: true });
  addEventListener('keydown', ensureSfx, { capture: true });

  /* ---------------- the table ---------------- */
  const $ = id => document.getElementById(id);
  const mixer = $('mixer'), playBtn = $('play'), playLab = $('playLab'), status = $('status'), timeEl = $('time');
  const deck = $('deck'), timeline = $('timeline'), tlFill = $('tlFill'), tlChip = $('tlChip');
  const fmt = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const icon = suit => `<svg aria-hidden="true"><use href="#s-${suit}"/></svg>`;
  const pip = (cls, suit) => `<svg class="pip ${cls}" aria-hidden="true"><use href="#s-${suit}"/></svg>`;
  const node = (tag, cls, html, area) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    if (area) e.style.gridArea = area;
    if (tag === 'button') e.type = 'button';
    mixer.append(e);
    return e;
  };

  function cardFace(stem, j) {
    const { rank } = SECTIONS[j], s = stem.suit;
    const pips = j === 0
      ? pip('ace', s) + (s === 'spade' ? '<span class="mark">The Poet Coder</span>' : '')
      : j === 1 ? pip('top', s) + pip('bot', s)
      : pip('top', s) + pip('mid', s) + pip('bot', s);
    return `<span class="lift"><span class="card">` +
      `<span class="face front"><span class="idx tl"><b>${rank}</b>${icon(s)}</span>${pips}<span class="idx br"><b>${rank}</b>${icon(s)}</span></span>` +
      `<span class="face reverse"><i></i></span></span></span>`;
  }

  const secBtns = SECTIONS.map((s, j) => {
    const b = node('button', 'sec', `${s.name}<span>${fmt(s.start)}</span>`, `1 / ${j + 2}`);
    b.title = `Flip every card in the ${s.name.toLowerCase()}`;
    b.onclick = () => setAll((i, jj) => jj === j, !grid.every(r => r[j]));
    return b;
  });

  const rowBtns = [], pads = [], cards = [];
  STEMS.forEach((s, i) => {
    const r = node('button', `row ${s.id}`,
      `<span class="chip">${icon(s.suit)}</span><span class="nm">${s.name}<small>key ${i + 1}</small></span>`, `${i + 2} / 1`);
    r.title = `Flip ${s.name.toLowerCase()} in every section`;
    r.onclick = () => setAll(ii => ii === i, !grid[i].every(Boolean));
    rowBtns.push(r);
    cards[i] = [];
    pads[i] = SECTIONS.map((sec, j) => {
      const red = s.suit === 'heart' || s.suit === 'diamond';
      const p = node('button', `pad ${s.id}${red ? ' red' : ''}`, cardFace(s, j), `${i + 2} / ${j + 2}`);
      p.setAttribute('aria-label', `${s.name} in the ${sec.name.toLowerCase()}`);
      p.onclick = () => { grid[i][j] = !grid[i][j]; changed(); };
      cards[i][j] = p.querySelector('.card');
      return p;
    });
  });

  // timeline: section labels and ticks printed along the track
  const tlLabs = SECTIONS.map(s => {
    const lab = document.createElement('span');
    lab.className = 'tl-lab';
    lab.textContent = s.name;
    lab.style.left = `${((s.start + s.end) / 2 / SONG_END) * 100}%`;
    timeline.append(lab);
    if (s.start > 0) {
      const tick = document.createElement('span');
      tick.className = 'tl-tick';
      tick.style.left = `${(s.start / SONG_END) * 100}%`;
      timeline.append(tick);
    }
    return lab;
  });

  function setAll(match, value) {
    grid.forEach((r, i) => r.forEach((_, j) => { if (match(i, j)) grid[i][j] = value; }));
    changed({ stagger: true });
  }

  function changed(opts) {
    render(opts);
    scheduleGains();
    saveToUrl();
  }

  // Sync card faces with the grid. Bulk changes flip in a quick cascade, column by column.
  function render(opts = {}) {
    let n = 0;
    pads.forEach((row, i) => row.forEach((p, j) => {
      const on = grid[i][j];
      if (on !== p.classList.contains('on')) {
        const delay = opts.stagger && !reduceMotion ? (opts.base || 0) + n * 45 : 0;
        cards[i][j].style.transitionDelay = `${delay}ms`;
        if (opts.sound !== false) flipSound(delay / 1000);
        n++;
      }
      p.classList.toggle('on', on);
      p.setAttribute('aria-pressed', String(on));
    }));
  }

  // On load, deal the cards face down from the deck, then turn the hand face up.
  function deal() {
    if (reduceMotion) { render({ sound: false }); return; }
    const d = deck.getBoundingClientRect();
    const all = pads.flat();
    all.forEach((p, k) => {
      const r = p.getBoundingClientRect();
      p.style.setProperty('--dx', `${d.left + d.width / 2 - (r.left + r.width / 2)}px`);
      p.style.setProperty('--dy', `${d.top + d.height / 2 - (r.top + r.height / 2)}px`);
      p.style.animationDelay = `${k * 60}ms`;
      p.classList.add('dealing');
    });
    const dealt = all.length * 60 + 500;
    render({ stagger: true, base: dealt, sound: false });
    setTimeout(() => all.forEach(p => { p.classList.remove('dealing'); p.style.animationDelay = ''; }), dealt + 200);
  }

  function syncTransport() {
    const playing = state === 'playing';
    playBtn.querySelector('use').setAttribute('href', playing ? '#i-pause' : '#i-play');
    playLab.textContent = playing ? 'Pause' : 'Play';
    playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  }

  // Share a hand: 12 bits (part-major) as 3 hex digits in the URL hash.
  function saveToUrl() {
    let bits = 0;
    grid.forEach((r, i) => r.forEach((on, j) => { if (on) bits |= 1 << (i * 3 + j); }));
    history.replaceState(null, '', `#mix=${bits.toString(16).padStart(3, '0')}`);
  }
  function loadFromUrl() {
    const m = /mix=([0-9a-f]{3})/i.exec(location.hash);
    if (!m) return;
    const bits = parseInt(m[1], 16);
    grid = STEMS.map((s, i) => SECTIONS.map((sec, j) => Boolean(bits & (1 << (i * 3 + j)))));
  }

  document.querySelectorAll('[data-preset]').forEach(b => {
    b.onclick = () => {
      const name = b.dataset.preset;
      if (name === 'shuffle') {
        grid = STEMS.map(() => SECTIONS.map(() => Math.random() < 0.5));
        SECTIONS.forEach((_, j) => {
          if (!grid.some(r => r[j])) grid[Math.floor(Math.random() * STEMS.length)][j] = true;
        });
      } else {
        grid = PRESETS[name].map(r => r.map(Boolean));
      }
      changed({ stagger: true });
    };
  });

  deck.onclick = () => setAll(() => true, !grid.every(r => r.every(Boolean)));

  $('share').onclick = async e => {
    saveToUrl();
    const btn = e.currentTarget, label = btn.textContent;
    try { await navigator.clipboard.writeText(location.href); btn.textContent = 'Link copied!'; }
    catch (err) { btn.textContent = 'Copy the address bar'; }
    setTimeout(() => { btn.textContent = label; }, 1600);
  };

  $('sfx').onclick = e => {
    sfxOn = !sfxOn;
    e.currentTarget.textContent = `Card sounds: ${sfxOn ? 'on' : 'off'}`;
    e.currentTarget.setAttribute('aria-pressed', String(sfxOn));
  };

  playBtn.onclick = togglePlay;
  $('stop').onclick = () => { if (buffers.length) stop(); };
  $('restart').onclick = restart;

  // Scrubbing: drag the chip; preview while dragging, seek on release.
  let dragPos = null;
  const posFromEvent = e => {
    const r = timeline.getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * SONG_END;
  };
  timeline.addEventListener('pointerdown', e => {
    try { timeline.setPointerCapture(e.pointerId); } catch (err) { /* synthetic pointer */ }
    timeline.classList.add('drag');
    dragPos = posFromEvent(e);
  });
  timeline.addEventListener('pointermove', e => { if (dragPos !== null) dragPos = posFromEvent(e); });
  timeline.addEventListener('pointerup', () => {
    if (dragPos === null) return;
    seek(dragPos);
    dragPos = null;
    timeline.classList.remove('drag');
  });
  timeline.addEventListener('pointercancel', () => { dragPos = null; timeline.classList.remove('drag'); });

  addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); return; }
    if (e.key >= '1' && e.key <= String(STEMS.length)) {
      const i = +e.key - 1, j = secAt(pos());
      grid[i][j] = !grid[i][j];
      changed();
      return;
    }
    if (e.key === 'ArrowRight') { e.preventDefault(); seek(pos() + 5); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); seek(pos() - 5); }
    else if (e.key === '0' || e.key === 'Home') { restart(); }
  });

  // Animation: chip scrubber, section spotlight, spinning chips, level glow.
  const levels = STEMS.map(() => 0);
  const scratch = new Float32Array(512);
  let shownSec = -1;
  function frame() {
    const p = dragPos !== null ? dragPos : pos();
    const pct = `${(p / SONG_END) * 100}%`;
    tlFill.style.width = pct;
    tlChip.style.left = pct;
    timeEl.textContent = `${fmt(p)} / ${fmt(SONG_END)}`;
    timeline.setAttribute('aria-valuenow', String(Math.floor(p)));

    const live = state === 'playing' || state === 'paused';
    const at = secAt(p);
    const cur = live ? at : -1;
    SECTIONS.forEach((s, j) => {
      const prog = j < at ? 100 : j > at ? 0 : ((p - s.start) / (s.end - s.start)) * 100;
      secBtns[j].style.setProperty('--prog', `${prog}%`);
    });
    if (cur !== shownSec) {
      secBtns.forEach((b, j) => b.classList.toggle('now', j === cur));
      tlLabs.forEach((l, j) => l.classList.toggle('now', j === cur));
      pads.forEach(row => row.forEach((pad, j) => {
        pad.classList.toggle('now', j === cur);
        if (j !== cur) pad.style.removeProperty('--lvl');
      }));
      shownSec = cur;
    }

    STEMS.forEach((s, i) => {
      let v = 0;
      if (state === 'playing') {
        analysers[i].getFloatTimeDomainData(scratch);
        let sum = 0;
        for (let k = 0; k < scratch.length; k++) sum += scratch[k] * scratch[k];
        v = Math.min(1, Math.sqrt(sum / scratch.length) * 11);
      }
      levels[i] = Math.max(v, levels[i] * 0.88);
      const lv = levels[i].toFixed(3);
      rowBtns[i].querySelector('.chip').style.setProperty('--lvl', lv);
      rowBtns[i].classList.toggle('live', state === 'playing' && cur >= 0 && grid[i][cur]);
      if (cur >= 0) pads[i][cur].style.setProperty('--lvl', lv);
    });
    requestAnimationFrame(frame);
  }

  loadFromUrl();
  syncTransport();
  timeEl.textContent = `0:00 / ${fmt(SONG_END)}`;
  deal();
  requestAnimationFrame(frame);
  load();
})();
