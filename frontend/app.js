/* ============================================================================
 * StemPiano Studio — Frontend Application
 * Ultra-clean stem separation mixer + pixel-accurate images.png piano trainer
 * ============================================================================ */

const NOTE_LATIN = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const NOTE_RU = ["До", "До#", "Ре", "Ре#", "Ми", "Фа", "Фа#", "Соль", "Соль#", "Ля", "Ля#", "Си"];

const STEM_META = {
  original:     { label: "Оригинал (микс)", icon: "🎵" },
  vocals:       { label: "Вокал",           icon: "🎤" },
  instrumental: { label: "Инструментал",    icon: "🎼" },
  piano:        { label: "Пианино",         icon: "🎹" },
  drums:        { label: "Барабаны",        icon: "🥁" },
  bass:         { label: "Бас",             icon: "🎸" },
  guitar:       { label: "Гитара",          icon: "🪕" },
  other:        { label: "Остальное",       icon: "✨" },
};

// ---------------- WebAudio Warm Piano Synthesizer ----------------
class PianoSynth {
  constructor() {
    this.ctx = null;
    this.master = null;
  }

  ensure() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.35;
      // Subtle gentle low-pass for warm acoustic piano timbre
      this.filter = this.ctx.createBiquadFilter();
      this.filter.type = "lowpass";
      this.filter.frequency.value = 4200;
      this.master.connect(this.filter);
      this.filter.connect(this.ctx.destination);
    }
    if (this.ctx.state === "suspended") {
      this.ctx.resume();
    }
  }

  playNote(midi, duration = 0.85, velocity = 0.75, delay = 0) {
    this.ensure();
    const now = this.ctx.currentTime + delay;
    const freq = 440 * Math.pow(2, (midi - 69) / 12);
    const amp = Math.max(0.08, Math.min(1, velocity)) * 0.28;

    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(amp, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(amp * 0.45, now + Math.min(0.25, duration * 0.5));
    gain.gain.exponentialRampToValueAtTime(0.0008, now + Math.max(0.18, duration + 0.35));

    // Fundamental + 2nd & 3rd harmonics for rich piano tone
    const osc1 = this.ctx.createOscillator();
    osc1.type = "triangle";
    osc1.frequency.setValueAtTime(freq, now);

    const osc2 = this.ctx.createOscillator();
    osc2.type = "sine";
    osc2.frequency.setValueAtTime(freq * 2, now);
    const g2 = this.ctx.createGain();
    g2.gain.value = 0.28;

    const osc3 = this.ctx.createOscillator();
    osc3.type = "sine";
    osc3.frequency.setValueAtTime(freq * 3, now);
    const g3 = this.ctx.createGain();
    g3.gain.value = 0.09;

    osc1.connect(gain);
    osc2.connect(g2); g2.connect(gain);
    osc3.connect(g3); g3.connect(gain);
    gain.connect(this.master);

    const stopAt = now + Math.max(0.22, duration + 0.42);
    osc1.start(now); osc2.start(now); osc3.start(now);
    osc1.stop(stopAt); osc2.stop(stopAt); osc3.stop(stopAt);
  }

  playChord(notes, speed = 1) {
    if (!notes || !notes.length) return;
    notes.forEach((n, idx) => {
      const dur = Math.min(1.6, Math.max(0.45, ((n.end - n.start) || 0.6) / Math.max(0.35, speed)));
      this.playNote(n.midi, dur, (n.velocity || 80) / 127, idx * 0.008);
    });
  }

  playSuccessChime() {
    this.ensure();
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(1046.5, now);
    osc.frequency.exponentialRampToValueAtTime(1318.5, now + 0.09);
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.08, now + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0005, now + 0.16);
    osc.connect(g);
    g.connect(this.ctx.destination);
    osc.start(now);
    osc.stop(now + 0.18);
  }
}

// ---------------- WebAudio Karplus-Strong Plucked Guitar Synthesizer ----------------
class GuitarSynth {
  constructor() {
    this.ctx = null;
    this.master = null;
  }

  ensure() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.55;

      // Acoustic guitar body warmth resonance + smooth top air
      this.bodyFilter = this.ctx.createBiquadFilter();
      this.bodyFilter.type = "lowshelf";
      this.bodyFilter.frequency.value = 210;
      this.bodyFilter.gain.value = 3.5;

      this.airFilter = this.ctx.createBiquadFilter();
      this.airFilter.type = "lowpass";
      this.airFilter.frequency.value = 5800;

      this.master.connect(this.bodyFilter);
      this.bodyFilter.connect(this.airFilter);
      this.airFilter.connect(this.ctx.destination);
    }
    if (this.ctx.state === "suspended") {
      this.ctx.resume();
    }
  }

  playNote(midi, duration = 1.15, velocity = 0.8, delay = 0) {
    this.ensure();
    const sr = this.ctx.sampleRate;
    const freq = Math.max(55, Math.min(2400, 440 * Math.pow(2, (midi - 69) / 12)));
    const totalDur = Math.min(2.8, Math.max(0.45, duration + 0.48));
    const totalSamples = Math.floor(sr * totalDur);
    const buf = this.ctx.createBuffer(1, totalSamples, sr);
    const out = buf.getChannelData(0);

    // Fractional-delay Karplus-Strong waveguide
    const exactPeriod = sr / freq;
    const N = Math.max(8, Math.floor(exactPeriod));
    const frac = exactPeriod - N;
    const ring = new Float32Array(N + 2);

    // Pluck excitation: warm pick displacement + controlled brightness burst
    const vel = Math.max(0.15, Math.min(1.0, velocity));
    let prevNoise = 0;
    for (let i = 0; i < N; i++) {
      const phase = i / N;
      const tri = phase < 0.28 ? phase / 0.28 : (1.0 - phase) / 0.72;
      const white = Math.random() * 2 - 1;
      prevNoise = 0.52 * prevNoise + 0.48 * white;
      ring[i] = (0.58 * (tri * 2 - 1) + 0.42 * prevNoise * (0.55 + 0.45 * vel)) * vel * 0.72;
    }

    const damping = Math.min(0.9978, 0.9915 + 0.0045 * Math.min(1.2, duration));
    const brightness = 0.54 + 0.14 * vel; // higher -> brighter steel string
    let ptr = 0;
    let prevOut = 0;
    const fadeStart = Math.max(0, totalSamples - Math.floor(sr * 0.035));

    for (let i = 0; i < totalSamples; i++) {
      const nextPtr = (ptr + 1) % N;
      const next2Ptr = (ptr + 2) % N;
      const s0 = ring[ptr];
      const s1 = ring[nextPtr];
      const s2 = ring[next2Ptr];
      // Fractional pitch interpolation + two-point string loss filter
      const delayed = (1 - frac) * s0 + frac * s1;
      const lowpassed = brightness * delayed + (1 - brightness) * (0.5 * (s1 + s2));
      const newVal = damping * lowpassed;
      ring[ptr] = newVal;
      ptr = nextPtr;

      // Gentle DC block
      const y = delayed - 0.995 * prevOut + 0.995 * (i > 0 ? out[i - 1] : 0);
      prevOut = delayed;
      let env = 1.0;
      if (i >= fadeStart) {
        env = Math.max(0, (totalSamples - i) / Math.max(1, totalSamples - fadeStart));
      }
      out[i] = Math.max(-0.95, Math.min(0.95, y * env));
    }

    const now = this.ctx.currentTime + Math.max(0, delay);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.85, now);
    src.connect(g);
    g.connect(this.master);
    src.start(now);
  }

  playChord(notes, speed = 1) {
    if (!notes || !notes.length) return;
    // Natural downstroke strum from thickest string (6) to thinnest string (1) (~12 ms stagger)
    const ordered = [...notes].sort((a, b) => (b.string || 0) - (a.string || 0) || a.midi - b.midi);
    const stagger = ordered.length >= 2 ? 0.012 : 0;
    ordered.forEach((n, idx) => {
      const dur = Math.min(1.9, Math.max(0.55, ((n.end - n.start) || 0.7) / Math.max(0.35, speed)));
      this.playNote(n.midi, dur, (n.velocity || 82) / 127, idx * stagger);
    });
  }

  playSuccessChime() {
    synth.playSuccessChime();
  }
}

// ---------------- WebAudio Fingerstyle Electric Bass Synthesizer ----------------
class BassSynth {
  constructor() {
    this.ctx = null;
    this.master = null;
  }

  ensure() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.52;

      // Subtle low-mid warmth punch so E1..G2 read clearly even on laptop speakers
      this.punchEq = this.ctx.createBiquadFilter();
      this.punchEq.type = "peaking";
      this.punchEq.frequency.value = 145;
      this.punchEq.Q.value = 1.1;
      this.punchEq.gain.value = 3.2;

      this.master.connect(this.punchEq);
      this.punchEq.connect(this.ctx.destination);
    }
    if (this.ctx.state === "suspended") {
      this.ctx.resume();
    }
  }

  playNote(midi, duration = 0.85, velocity = 0.85, delay = 0) {
    this.ensure();
    const now = this.ctx.currentTime + Math.max(0, delay);
    const freq = Math.max(30, 440 * Math.pow(2, (midi - 69) / 12));
    const vel = Math.max(0.15, Math.min(1.0, velocity));
    const amp = vel * 0.44;
    const dur = Math.min(2.2, Math.max(0.24, duration));

    // Dynamic low-pass pluck filter envelope
    const lpf = this.ctx.createBiquadFilter();
    lpf.type = "lowpass";
    lpf.Q.value = 2.0;
    const attackCutoff = Math.min(1900, Math.max(420, freq * (6.5 + 3.5 * vel)));
    const sustainCutoff = Math.max(185, freq * 3.3);
    lpf.frequency.setValueAtTime(attackCutoff, now);
    lpf.frequency.exponentialRampToValueAtTime(sustainCutoff, now + 0.11);

    const env = this.ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(amp, now + 0.008);
    env.gain.exponentialRampToValueAtTime(amp * 0.68, now + Math.min(0.16, dur * 0.45));
    env.gain.exponentialRampToValueAtTime(0.0008, now + dur + 0.18);

    // Fundamental + 2nd & 3rd harmonics for studio fingered bass articulation
    const oscFund = this.ctx.createOscillator();
    oscFund.type = "triangle";
    oscFund.frequency.setValueAtTime(freq, now);

    const oscSaw = this.ctx.createOscillator();
    oscSaw.type = "sawtooth";
    oscSaw.frequency.setValueAtTime(freq, now);
    const gSaw = this.ctx.createGain();
    gSaw.gain.value = 0.36;

    const oscOct = this.ctx.createOscillator();
    oscOct.type = "sine";
    oscOct.frequency.setValueAtTime(freq * 2, now);
    const gOct = this.ctx.createGain();
    gOct.gain.value = 0.24;

    oscFund.connect(lpf);
    oscSaw.connect(gSaw); gSaw.connect(lpf);
    oscOct.connect(gOct); gOct.connect(lpf);
    lpf.connect(env);
    env.connect(this.master);

    const stopAt = now + dur + 0.22;
    oscFund.start(now); oscSaw.start(now); oscOct.start(now);
    oscFund.stop(stopAt); oscSaw.stop(stopAt); oscOct.stop(stopAt);
  }

  playChord(notes, speed = 1) {
    if (!notes || !notes.length) return;
    notes.forEach((n, idx) => {
      const dur = Math.min(1.6, Math.max(0.35, ((n.end - n.start) || 0.55) / Math.max(0.35, speed)));
      this.playNote(n.midi, dur, (n.velocity || 86) / 127, idx * 0.006);
    });
  }

  playSuccessChime() {
    synth.playSuccessChime();
  }
}

const synth = new PianoSynth();
const guitarSynth = new GuitarSynth();
const bassSynth = new BassSynth();
const audioEngine = new MultiTrackAudioEngine();

// Standard Fretboard Tunings (string 1 = thinnest/highest, string N = thickest/lowest)
const GUITAR_TUNING = [
  { string: 1, midi: 64, short: "e", full: "E4", ru: "Ми4", gauge: 1.35, wound: false },
  { string: 2, midi: 59, short: "B", full: "B3", ru: "Си3", gauge: 1.65, wound: false },
  { string: 3, midi: 55, short: "G", full: "G3", ru: "Соль3", gauge: 2.0, wound: false },
  { string: 4, midi: 50, short: "D", full: "D3", ru: "Ре3", gauge: 2.45, wound: true },
  { string: 5, midi: 45, short: "A", full: "A2", ru: "Ля2", gauge: 2.95, wound: true },
  { string: 6, midi: 40, short: "E", full: "E2", ru: "Ми2", gauge: 3.45, wound: true },
];

const BASS_TUNING = [
  { string: 1, midi: 43, short: "G", full: "G2", ru: "Соль2", gauge: 2.5, wound: true },
  { string: 2, midi: 38, short: "D", full: "D2", ru: "Ре2", gauge: 3.15, wound: true },
  { string: 3, midi: 33, short: "A", full: "A1", ru: "Ля1", gauge: 3.85, wound: true },
  { string: 4, midi: 28, short: "E", full: "E1", ru: "Ми1", gauge: 4.55, wound: true },
];

const FINGER_COLORS = {
  0: { fill: "#14b8a6", glow: "rgba(45, 212, 191, 0.85)", text: "#042f2e", name: "Откр." },
  1: { fill: "#38bdf8", glow: "rgba(56, 189, 248, 0.85)", text: "#082f49", name: "1 (указ.)" },
  2: { fill: "#fbbf24", glow: "rgba(251, 191, 36, 0.88)", text: "#451a03", name: "2 (сред.)" },
  3: { fill: "#fb7185", glow: "rgba(251, 113, 133, 0.85)", text: "#4c0519", name: "3 (безым.)" },
  4: { fill: "#c084fc", glow: "rgba(192, 132, 252, 0.85)", text: "#2e1065", name: "4 (мизин.)" },
};

const ROMAN_FRETS = ["0", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII", "XIII", "XIV", "XV", "XVI", "XVII", "XVIII", "XIX", "XX", "XXI", "XXII"];

function getActiveSynth() {
  if (state.instrument === "guitar") return guitarSynth;
  if (state.instrument === "bass") return bassSynth;
  return synth;
}

function getInstrumentSpec(inst = state.instrument) {
  if (inst === "bass") {
    return { tuning: BASS_TUNING, maxFret: 20, stringsCount: 4, minMidi: 28, maxMidi: 67 };
  }
  return { tuning: GUITAR_TUNING, maxFret: 22, stringsCount: 6, minMidi: 40, maxMidi: 86 };
}

// ---------------- Global Application State ----------------
const state = {
  layout: null,           // 88-key exact pixel geometry of images.png
  keyByMidi: new Map(),
  models: [],
  projects: [],
  currentProjectId: null,
  project: null,          // project meta + stems
  scores: { piano: null, guitar: null, bass: null },
  score: null,            // active instrument score { notes, bpm, key_signature, duration, ... }
  filteredSteps: [],

  // Active instrument: "piano" | "guitar" | "bass"
  instrument: "piano",

  // Trainer settings
  learningMode: "play",   // "play" | "step" | "wait"
  audioSource: "original",// "original" | "only_instrument" | "instrument_vocals" | "bass_drums" | "backing_minus" | "synth" | "mixer"
  handFilter: "both",     // "both" | "right" | "left" (piano)
  fretLabelMode: "frets", // "frets" | "notes" | "fingers" (guitar/bass)
  stringOrder: "tab",     // "tab" (1st top) | "topview" (thickest top)
  neckZoom: "full",       // "full" | "active"
  capoMode: "0",          // "0" | "auto" | "1".."7"
  effectiveCapo: 0,
  recommendedCapo: { capo: 0, shapeKey: "", label: "" },
  notation: "latin",      // "latin" | "ru"
  zoomMode: "auto",       // "auto" | "full" | "close" (piano)
  speed: 1.0,
  transpose: 0,           // -12 .. +12 semitones
  keepDrumsUnpitched: true,
  synthAssist: true,
  showNextPreview: true,

  // Cached transposed & Viterbi-refingered notes for 60fps rendering
  _notesCacheKey: "",
  _notesCache: [],

  // Fretboard SVG layout cache
  fretGeometry: null,
  _builtFretboardKey: "",

  // Mixer track settings
  mixerState: {},         // stemKey -> { volume: 1.0, muted: false, solo: false }

  // Playback state
  isPlaying: false,
  currentTime: 0,
  duration: 0,
  currentStepIndex: 0,
  lastSynthNoteIdx: -1,
  loopA: null,
  loopB: null,
  autoStepEnabled: false,
  autoStepTimer: null,
  stepSnippetTimer: null,

  // Wait / Practice mode & Interactive Fretboard Plucks
  waitPressedMidis: new Set(),
  userPressedMidis: new Set(),
  userPluckedStrings: new Map(), // stringNum -> { fret, midi, timeMs }

  // Active background job polling
  activeJobId: null,
  jobPollTimer: null,

  // Zoom geometry
  viewX0: 0,
  viewX1: 600,

  // Selected upload file
  selectedFile: null,
};

audioEngine.onStatusChange = (txt) => setTransposeStatus(txt);

// ---------------- Utility Helpers ----------------
function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const d = Math.floor((sec % 1) * 10);
  return `${m}:${String(s).padStart(2, "0")}.${d}`;
}

function fmtTimeShort(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function formatNoteName(midi, includeOctave = true) {
  const pc = ((midi % 12) + 12) % 12;
  const oct = Math.floor(midi / 12) - 1;
  const base = state.notation === "ru" ? NOTE_RU[pc] : NOTE_LATIN[pc];
  return includeOctave ? `${base}${oct}` : base;
}

function showToast(msg, type = "info") {
  const wrap = document.getElementById("toastContainer");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.25s";
    setTimeout(() => el.remove(), 260);
  }, 3600);
}

// ---------------- API Calls ----------------
async function apiGet(url) {
  const res = await fetch(url);
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(txt || `HTTP ${res.status}`);
  }
  return res.json();
}

// ---------------- Initialization ----------------
async function init() {
  bindUIEvents();
  initWebMIDI();

  try {
    const [layout, modelsData, projectsData] = await Promise.all([
      apiGet("/api/keyboard-layout"),
      apiGet("/api/models"),
      apiGet("/api/projects"),
    ]);

    state.layout = layout;
    layout.keys.forEach((k) => state.keyByMidi.set(k.midi, k));

    state.models = modelsData.models || [];
    populateModelSelects();

    state.projects = projectsData.projects || [];
    populateProjectSelectors();

    buildKeyboardOverlaySVG();

    if (state.projects.length > 0) {
      await loadProject(state.projects[0].id);
    } else {
      document.getElementById("trainerTrackTitle").textContent = "Нет загруженных проектов — загрузите аудио/видео";
    }

    requestAnimationFrame(renderLoop);
  } catch (err) {
    console.error(err);
    showToast("Ошибка загрузки данных сервера: " + err.message, "error");
  }
}

function populateModelSelects() {
  const sel1 = document.getElementById("modelSelect");
  const sel2 = document.getElementById("reprocessModelSelect");
  sel1.innerHTML = "";
  sel2.innerHTML = "";
  state.models.forEach((m) => {
    const opt1 = document.createElement("option");
    opt1.value = m.id;
    opt1.textContent = m.name;
    sel1.appendChild(opt1);

    const opt2 = document.createElement("option");
    opt2.value = m.id;
    opt2.textContent = m.name;
    sel2.appendChild(opt2);
  });
  updateModelDescription();
}

function updateModelDescription() {
  const id = document.getElementById("modelSelect").value;
  const m = state.models.find((x) => x.id === id);
  document.getElementById("modelDesc").textContent = m ? m.description : "";
}

function populateProjectSelectors() {
  const sel = document.getElementById("projectSelect");
  sel.innerHTML = "";
  state.projects.forEach((p) => {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.is_default ? `★ ${p.title}` : p.title;
    if (p.id === state.currentProjectId) opt.selected = true;
    sel.appendChild(opt);
  });

  document.getElementById("projectsCountBadge").textContent = `${state.projects.length} проектов`;
  const grid = document.getElementById("projectsGrid");
  grid.innerHTML = "";
  state.projects.forEach((p) => {
    const card = document.createElement("div");
    card.className = `project-card ${p.id === state.currentProjectId ? "active" : ""}`;
    const stemCount = Object.keys(p.stems || {}).length;
    card.innerHTML = `
      <div class="project-card-title">${p.is_default ? "★ " : ""}${escapeHtml(p.title)}</div>
      <div class="project-card-meta">
        <span class="badge badge-blue">${fmtTimeShort(p.duration || 0)}</span>
        <span class="badge">${stemCount} дорожек</span>
        ${p.has_notes ? '<span class="badge badge-amber">🎹 Пианино</span>' : ""}
        ${p.has_guitar_notes ? '<span class="badge badge-amber">🎸 Гитара</span>' : ""}
        ${p.has_bass_notes ? '<span class="badge badge-green">🎸 Бас</span>' : ""}
        ${p.model_name ? `<span class="badge">${escapeHtml(p.model_name)}</span>` : ""}
      </div>
    `;
    card.addEventListener("click", () => loadProject(p.id));
    grid.appendChild(card);
  });
}

function escapeHtml(s) {
  return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---------------- Load Project & Switch Instrument ----------------
async function loadProject(projectId) {
  stopPlayback();
  clearLoop();

  try {
    const data = await apiGet(`/api/projects/${encodeURIComponent(projectId)}`);
    state.currentProjectId = projectId;
    state.project = data.project;
    const scObj = data.scores || {};
    state.scores = {
      piano: scObj.piano || data.notes || null,
      guitar: scObj.guitar || null,
      bass: scObj.bass || null,
    };
    state.score = state.scores[state.instrument] || null;
    const anyScore = state.scores.piano || state.scores.guitar || state.scores.bass;
    state.duration = (anyScore && anyScore.duration) || state.project.duration || 0;
    state.currentTime = 0;
    state.currentStepIndex = 0;
    state.transpose = 0;
    state._notesCacheKey = "";
    state.waitPressedMidis.clear();
    state.userPluckedStrings.clear();

    syncEffectiveCapo();
    populateProjectSelectors();
    populateTransposeSelects();
    setupAudioElements();
    applyInstrumentStageUI();
    rebuildFilteredSteps();
    updateTrainerHeader();
    if (state.instrument === "piano") {
      applyZoomMode();
    } else {
      buildFretboardSVG(true);
      applyFretboardZoom();
    }
    renderTimelineDensity();
    renderStepStrip();
    renderMixerList();
    updateAudioSourceAvailability();

    if (state.learningMode !== "play" && state.filteredSteps.length > 0) {
      goToStep(0, false);
    } else {
      updateLiveReadout();
    }

    // Check if there is an active job on this project
    if (data.active_job) {
      startJobPolling(data.active_job.job_id, state.project.title);
    }
  } catch (err) {
    console.error(err);
    showToast("Не удалось открыть проект: " + err.message, "error");
  }
}

function setInstrument(newInst) {
  if (!["piano", "guitar", "bass"].includes(newInst)) return;
  if (newInst === state.instrument) return;

  const preservedTime = state.isPlaying && !isPureSynthMode()
    ? audioEngine.getCurrentTime()
    : state.currentTime;

  state.instrument = newInst;
  state.score = state.scores[newInst] || null;
  state._notesCacheKey = "";
  state.waitPressedMidis.clear();
  state.userPluckedStrings.clear();
  _lastReadoutKey = "";

  // If user was on Bass+Drums preset and switched to Piano/Guitar, move to Only Instrument cleanly
  if (state.audioSource === "bass_drums" && newInst !== "bass") {
    state.audioSource = "only_instrument";
  }

  syncEffectiveCapo();
  applyInstrumentStageUI();
  updateAudioSourceAvailability();
  rebuildFilteredSteps();
  syncStepIndexToTime(preservedTime);
  state.currentTime = preservedTime;
  updateLastSynthIdx(preservedTime);
  updateTrainerHeader();

  if (newInst === "piano") {
    requestAnimationFrame(() => applyZoomMode());
  } else {
    buildFretboardSVG(true);
    requestAnimationFrame(() => applyFretboardZoom());
  }

  renderTimelineDensity();
  renderStepStrip();
  highlightActiveStepChip();
  updateLiveReadout();
  updateWaitPills();

  // Seamless audio track update if currently playing
  if (state.isPlaying && !isPureSynthMode()) {
    applyAudioVolumes(true);
  }
}

function applyInstrumentStageUI() {
  const inst = state.instrument;
  const isPiano = inst === "piano";
  const isGuitar = inst === "guitar";
  const isBass = inst === "bass";

  // Switcher active state & per-instrument note counts
  document.querySelectorAll("#instrumentSwitcher .inst-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.instrument === inst);
  });

  const pCount = state.scores.piano?.notes?.length;
  const gCount = state.scores.guitar?.notes?.length;
  const bCount = state.scores.bass?.notes?.length;
  const metaP = document.getElementById("instMetaPiano");
  const metaG = document.getElementById("instMetaGuitar");
  const metaB = document.getElementById("instMetaBass");
  if (metaP) metaP.textContent = pCount != null ? `${pCount} нот · 4K` : "88 клавиш · 4K";
  if (metaG) metaG.textContent = gCount != null ? `${gCount} нот · 6 струн` : "Не распознано";
  if (metaB) metaB.textContent = bCount != null ? `${bCount} нот · 4 струны` : "Не распознано";

  // Contextual toolbar controls
  document.getElementById("pianoHandControl")?.classList.toggle("hidden", !isPiano);
  document.getElementById("pianoZoomControl")?.classList.toggle("hidden", !isPiano);
  document.getElementById("fretLabelControl")?.classList.toggle("hidden", isPiano);
  document.getElementById("stringOrderControl")?.classList.toggle("hidden", isPiano);
  document.getElementById("neckZoomControl")?.classList.toggle("hidden", isPiano);
  document.getElementById("capoControl")?.classList.toggle("hidden", !isGuitar);

  // HUD panels
  document.getElementById("hudPiano")?.classList.toggle("hidden", !isPiano);
  document.getElementById("hudGuitar")?.classList.toggle("hidden", !isGuitar);
  document.getElementById("hudBass")?.classList.toggle("hidden", !isBass);

  // Stage viewports & legends
  document.getElementById("pianoViewport")?.classList.toggle("hidden", !isPiano);
  document.getElementById("fretboardStage")?.classList.toggle("hidden", isPiano);
  document.getElementById("legendPiano")?.classList.toggle("hidden", !isPiano);
  document.getElementById("legendFretboard")?.classList.toggle("hidden", isPiano);

  // Learning mode subtitles & wait hint text
  const subPlay = document.getElementById("modeSubPlay");
  const subWait = document.getElementById("modeSubWait");
  const waitTxt = document.getElementById("waitModeHintText");
  if (subPlay) {
    subPlay.textContent = isPiano ? "Аудио + падающие ноты" : "Аудио + живая табулатура";
  }
  if (subWait) {
    subWait.textContent = isPiano ? "Ждёт нажатия клавиш" : "Кликните нужные лады на грифе";
  }
  if (waitTxt) {
    waitTxt.innerHTML = isPiano
      ? '🎯 Нажмите подсвеченные клавиши на <strong>images.png</strong> (или на MIDI-клавиатуре) — шаг переключится автоматически'
      : `🎯 Нажмите подсвеченные лады / открытые струны на <strong>грифе ${isBass ? "бас-гитары" : "гитары"}</strong> (или на MIDI) — шаг переключится автоматически`;
  }

  // Missing score overlay for older projects without guitar_notes.json / bass_notes.json
  const missingOverlay = document.getElementById("missingScoreOverlay");
  if (missingOverlay) {
    const missing = !isPiano && (!state.score || !Array.isArray(state.score.notes));
    missingOverlay.classList.toggle("hidden", !missing);
    const titleEl = document.getElementById("missingScoreTitle");
    if (titleEl && missing) {
      titleEl.textContent = isBass
        ? "Партия бас-гитары для этого трека ещё не распознана"
        : "Партия гитары для этого трека ещё не распознана";
    }
  }
}

function parseKeySignature(keySig) {
  if (!keySig) return null;
  const m = String(keySig).match(/^([A-G]#?)(m|\s+major)/i);
  if (!m) return null;
  const pc = NOTE_LATIN.indexOf(m[1].toUpperCase());
  if (pc < 0) return null;
  const isMinor = m[2].toLowerCase() === "m";
  return { pc, isMinor };
}

function formatShiftedKey(keySig, semitones, compact = false) {
  const parsed = parseKeySignature(keySig);
  if (!parsed) return keySig || "—";
  const newPc = ((parsed.pc + semitones) % 12 + 12) % 12;
  const lat = NOTE_LATIN[newPc];
  const ru = NOTE_RU[newPc];
  if (compact) {
    return parsed.isMinor ? `${lat}m` : `${lat}`;
  }
  return parsed.isMinor
    ? `${lat}m (${ru} минор)`
    : `${lat} major (${ru} мажор)`;
}

function populateTransposeSelects() {
  const anyScore = state.score || state.scores.piano || state.scores.guitar || state.scores.bass;
  const baseKey = anyScore && anyScore.key_signature;
  const selects = [
    document.getElementById("transposeSelect"),
    document.getElementById("mixerTransposeSelect"),
  ];

  selects.forEach((sel) => {
    if (!sel) return;
    sel.innerHTML = "";
    for (let st = -12; st <= 12; st++) {
      const opt = document.createElement("option");
      opt.value = String(st);
      const sign = st > 0 ? `+${st}` : String(st);
      const keyTxt = baseKey ? ` · ${formatShiftedKey(baseKey, st, true)}` : "";
      opt.textContent = st === 0 ? `0 (Ориг.${keyTxt})` : `${sign} пт${keyTxt}`;
      if (st === state.transpose) opt.selected = true;
      sel.appendChild(opt);
    }
  });

  const isShifted = state.transpose !== 0;
  document.getElementById("btnTransposeReset")?.classList.toggle("hidden", !isShifted);
  document.getElementById("btnMixerTransposeReset")?.classList.toggle("hidden", !isShifted);
}

function updateTrainerHeader() {
  const p = state.project;
  if (!p) return;
  document.getElementById("trainerTrackTitle").textContent = p.title;
  document.getElementById("mixerProjectTitle").textContent = `Микшер: ${p.title}`;

  const badges = document.getElementById("trainerBadges");
  const sc = state.score || state.scores.piano || state.scores.guitar || state.scores.bass;
  const activeSc = state.score;
  const parts = [];
  parts.push(`<span class="badge badge-blue">⏱ ${fmtTimeShort(state.duration)}</span>`);
  if (sc && sc.bpm) parts.push(`<span class="badge">♩ ~${Math.round(sc.bpm)} BPM</span>`);
  if (sc && sc.key_signature) {
    const keyLabel = formatShiftedKey(sc.key_signature, state.transpose, false);
    const shiftSuffix = state.transpose !== 0 ? ` (${state.transpose > 0 ? "+" : ""}${state.transpose} пт)` : "";
    parts.push(`<span class="badge badge-green">🎼 Тональность: ${escapeHtml(keyLabel)}${shiftSuffix}</span>`);
  }
  const instIcon = state.instrument === "piano" ? "🎹" : "🎸";
  const instTitle = state.instrument === "piano" ? "Пианино" : (state.instrument === "guitar" ? "Гитара (EADGBE)" : "Бас (EADG)");
  if (activeSc && activeSc.notes) {
    const capoTag = state.instrument === "guitar" && state.effectiveCapo > 0 ? ` · Капо ${state.effectiveCapo}` : "";
    parts.push(`<span class="badge badge-amber">${instIcon} ${instTitle}: ${getFilteredNotes().length} нот · ${state.filteredSteps.length} шагов${capoTag}</span>`);
  }
  if (p.model_name) parts.push(`<span class="badge">✨ ${escapeHtml(p.model_name)}</span>`);
  badges.innerHTML = parts.join("");

  const dlMidi = document.getElementById("btnDownloadMidi");
  const midiAvail = p.midi_available
    ? Boolean(p.midi_available[state.instrument])
    : (state.instrument === "piano" && Boolean(p.has_midi));

  if (midiAvail) {
    const params = new URLSearchParams();
    params.set("instrument", state.instrument);
    if (state.transpose !== 0) params.set("transpose", String(state.transpose));
    dlMidi.href = `/api/projects/${encodeURIComponent(p.id)}/midi?${params.toString()}`;
    const trTag = state.transpose !== 0 ? ` (${state.transpose > 0 ? "+" : ""}${state.transpose})` : "";
    dlMidi.textContent = `⬇ MIDI${trTag}`;
    dlMidi.classList.remove("hidden");
  } else {
    dlMidi.classList.add("hidden");
  }

  const dlTab = document.getElementById("btnDownloadTab");
  if (dlTab) {
    const canTab = state.instrument !== "piano" && activeSc && activeSc.notes && activeSc.notes.length > 0;
    dlTab.classList.toggle("hidden", !canTab);
  }

  document.getElementById("timeDuration").textContent = fmtTime(state.duration);
  document.getElementById("mixerTimeDur").textContent = fmtTimeShort(state.duration);
  document.getElementById("mixerSeek").max = Math.max(1, state.duration);
}

// ---------------- Audio Engine (Web Audio API + Signalsmith Stretch) ----------------
function isPureSynthMode() {
  return getActiveTab() !== "stems" && state.audioSource === "synth";
}

function getEffectiveStemTranspose(key) {
  if (key === "drums" && state.keepDrumsUnpitched) return 0;
  return state.transpose;
}

function setTransposeStatus(text) {
  const b1 = document.getElementById("transposeStatusBadge");
  const b2 = document.getElementById("mixerTransposeStatus");
  [b1, b2].forEach((el) => {
    if (!el) return;
    if (text) {
      el.textContent = text;
      el.classList.remove("hidden");
    } else {
      el.classList.add("hidden");
    }
  });
}

function setTranspose(newSemitones) {
  const clamped = Math.max(-12, Math.min(12, parseInt(newSemitones, 10) || 0));
  if (clamped === state.transpose) return;

  state.transpose = clamped;
  state._notesCacheKey = "";
  state.waitPressedMidis.clear();

  syncEffectiveCapo();
  populateTransposeSelects();
  rebuildFilteredSteps();
  updateTrainerHeader();
  if (state.instrument === "piano") {
    applyZoomMode();
  } else {
    buildFretboardSVG(true);
    applyFretboardZoom();
  }
  renderTimelineDensity();
  renderStepStrip();
  renderMixerList();
  syncStepIndexToTime(state.currentTime);
  updateLiveReadout();
  updateWaitPills();

  // Instant, click-free real-time pitch shift in Web Audio Signalsmith Stretch!
  audioEngine.setTranspose(
    state.transpose,
    state.keepDrumsUnpitched,
    getAudibleTrackKeys(),
    computeGainsMap()
  );
}

function setupAudioElements() {
  audioEngine.stop();
  state.mixerState = {};

  const p = state.project;
  const sources = {};
  if (p.original_url) {
    sources.original = p.original_url;
  }
  if (p.stems) {
    Object.entries(p.stems).forEach(([key, info]) => {
      sources[key] = info.url;
      state.mixerState[key] = { volume: 1.0, muted: false, solo: false };
    });
  }

  audioEngine.speed = state.speed;
  audioEngine.transpose = state.transpose;
  audioEngine.keepDrumsUnpitched = state.keepDrumsUnpitched;
  audioEngine.setProject(p.id, sources, state.duration);
  applyAudioVolumes();
}

function updateAudioSourceAvailability() {
  const sel = document.getElementById("audioSourceSelect");
  if (!sel) return;
  const inst = state.instrument; // "piano" | "guitar" | "bass"
  const instNames = {
    piano: { only: "Только пианино", voc: "Пианино + Вокал", minus: "Минус без пианино (для практики)" },
    guitar: { only: "Только гитара", voc: "Гитара + Вокал", minus: "Минус без гитары (для практики)" },
    bass: { only: "Только бас-гитара", voc: "Бас + Вокал", minus: "Минус без баса (для практики)" },
  }[inst];

  const hasInst = audioEngine.hasTrack(inst);
  const hasVocals = audioEngine.hasTrack("vocals");
  const hasBassDrums = audioEngine.hasTrack("bass") && audioEngine.hasTrack("drums");
  const otherStems = Object.keys(state.mixerState).filter((k) => k !== inst && k !== "instrumental");
  const hasMinus = otherStems.length >= 2;

  Array.from(sel.options).forEach((opt) => {
    if (opt.value === "only_instrument") {
      opt.textContent = instNames.only;
      opt.disabled = !hasInst;
    } else if (opt.value === "instrument_vocals") {
      opt.textContent = instNames.voc;
      opt.disabled = !(hasInst && hasVocals);
    } else if (opt.value === "bass_drums") {
      opt.disabled = !hasBassDrums;
      opt.hidden = inst !== "bass" && !hasBassDrums;
    } else if (opt.value === "backing_minus") {
      opt.textContent = instNames.minus;
      opt.disabled = !hasMinus;
    }
  });

  if (sel.options[sel.selectedIndex]?.disabled) {
    state.audioSource = "original";
    sel.value = "original";
  } else {
    sel.value = state.audioSource;
  }
  applyAudioVolumes();
}

function getActiveTab() {
  const active = document.querySelector(".nav-tab.active");
  return active ? active.dataset.tab : "trainer";
}

function computeGainsMap() {
  const tab = getActiveTab();
  const mode = tab === "stems" ? "mixer" : state.audioSource;
  const inst = state.instrument; // "piano" | "guitar" | "bass"

  const stemKeys = Object.keys(state.mixerState);
  const anySolo = stemKeys.some((k) => state.mixerState[k].solo);
  const gains = {};

  for (const key of audioEngine.getAvailableKeys()) {
    let vol = 0;
    if (mode === "synth") {
      vol = 0;
    } else if (mode === "original") {
      vol = key === "original" ? 1.0 : 0;
    } else if (mode === "only_instrument" || mode === "piano") {
      vol = key === inst ? 1.0 : 0;
    } else if (mode === "instrument_vocals" || mode === "piano_vocals") {
      vol = (key === inst || key === "vocals") ? 1.0 : 0;
    } else if (mode === "bass_drums") {
      vol = (key === "bass" || key === "drums") ? 1.0 : 0;
    } else if (mode === "backing_minus") {
      // Sum all phase-coherent stems EXCEPT the currently selected instrument!
      if (key === "original" || key === "instrumental" || key === inst) {
        vol = 0;
      } else {
        vol = 1.0;
      }
    } else if (mode === "mixer") {
      if (key === "original") {
        vol = stemKeys.length === 0 ? 1.0 : 0;
      } else {
        const ms = state.mixerState[key];
        if (!ms) {
          vol = 0;
        } else if (ms.muted || (anySolo && !ms.solo)) {
          vol = 0;
        } else {
          if (key === "instrumental" && stemKeys.includes("piano") && !ms.solo) {
            vol = 0;
          } else {
            vol = Math.min(1.0, ms.volume);
          }
        }
      }
    }
    gains[key] = vol;
  }
  return gains;
}

function getAudibleTrackKeys() {
  const tab = getActiveTab();
  const mode = tab === "stems" ? "mixer" : state.audioSource;
  const inst = state.instrument;
  if (mode === "synth") return [];
  if (mode === "original") return audioEngine.hasTrack("original") ? ["original"] : [];
  if (mode === "only_instrument" || mode === "piano") return audioEngine.hasTrack(inst) ? [inst] : [];
  if (mode === "instrument_vocals" || mode === "piano_vocals") {
    return [inst, "vocals"].filter((k) => audioEngine.hasTrack(k));
  }
  if (mode === "bass_drums") {
    return ["bass", "drums"].filter((k) => audioEngine.hasTrack(k));
  }
  if (mode === "backing_minus") {
    return Object.keys(state.mixerState).filter(
      (k) => k !== inst && k !== "instrumental" && audioEngine.hasTrack(k)
    );
  }

  // In mixer mode, keep all active stems synchronized so unmuting/soloing mid-playback is instant & click-free
  const stemKeys = Object.keys(state.mixerState);
  if (!stemKeys.length) return audioEngine.hasTrack("original") ? ["original"] : [];
  return stemKeys.filter((k) => {
    if (k === "instrumental" && stemKeys.includes("piano") && !state.mixerState[k]?.solo) return false;
    return audioEngine.hasTrack(k);
  });
}

function applyAudioVolumes(switchModeTracks = false) {
  const gains = computeGainsMap();
  if (isPureSynthMode()) {
    if (audioEngine.isPlaying) {
      audioEngine.stop();
    }
    return;
  }
  if (switchModeTracks && state.isPlaying) {
    audioEngine.syncModeTracks(getAudibleTrackKeys(), gains);
  } else {
    audioEngine.setGains(gains);
  }
}

function setPlaybackSpeed(newSpeed) {
  state.speed = Math.max(0.2, Math.min(1.25, Number(newSpeed) || 1.0));
  audioEngine.setSpeed(state.speed, getAudibleTrackKeys(), computeGainsMap());

  document.getElementById("speedSlider").value = state.speed;
  document.getElementById("speedValue").textContent = `${state.speed.toFixed(2)}×`;
  document.querySelectorAll(".speed-btn").forEach((b) => {
    b.classList.toggle("active", Math.abs(parseFloat(b.dataset.speed) - state.speed) < 0.02);
  });
  const mixSp = document.getElementById("mixerSpeed");
  if (mixSp && [0.5, 0.75, 1].some((v) => Math.abs(v - state.speed) < 0.02)) {
    mixSp.value = String(state.speed);
  }
}

function seekTo(timeSec) {
  const t = Math.max(0, Math.min(state.duration || 0, timeSec));
  state.currentTime = t;
  if (!isPureSynthMode()) {
    audioEngine.seek(t, getAudibleTrackKeys(), computeGainsMap());
  }
  syncStepIndexToTime(t);
  updateLastSynthIdx(t);
  updateTimelineUI();
  updateLiveReadout();
}

function startPlayback() {
  if (state.learningMode !== "play") {
    setLearningMode("play");
  }
  clearStepSnippetTimer();

  if (state.loopA !== null && state.loopB !== null && (state.currentTime < state.loopA || state.currentTime >= state.loopB)) {
    state.currentTime = state.loopA;
  }

  state.isPlaying = true;
  state._lastRafTs = performance.now();
  updateLastSynthIdx(state.currentTime);

  if (isPureSynthMode()) {
    audioEngine.stop();
    getActiveSynth().ensure();
  } else {
    const keys = getAudibleTrackKeys();
    const gains = computeGainsMap();
    audioEngine.play(state.currentTime, keys, gains).catch((err) => {
      console.error("Audio playback failed:", err);
      showToast("Ошибка воспроизведения аудио: " + err.message, "error");
    });
  }
  updatePlayButtons();
}

function stopPlayback() {
  state.isPlaying = false;
  clearStepSnippetTimer();
  stopAutoStep();
  audioEngine.stop();
  updatePlayButtons();
}

function togglePlayback() {
  if (state.isPlaying) {
    stopPlayback();
  } else {
    startPlayback();
  }
}

function updatePlayButtons() {
  const btn1 = document.getElementById("btnPlayPause");
  const btn2 = document.getElementById("btnMixerPlay");
  btn1.textContent = state.isPlaying ? "⏸ Пауза" : "▶ Играть";
  btn2.textContent = state.isPlaying ? "⏸ Пауза" : "▶ Слушать микс";
}

function clearStepSnippetTimer() {
  if (state.stepSnippetTimer) {
    clearTimeout(state.stepSnippetTimer);
    state.stepSnippetTimer = null;
  }
}

// ---------------- Smart Capo & Client-Side Viterbi Fretboard Optimizer ----------------
function computeRecommendedCapo() {
  const gScore = state.scores.guitar;
  const anyScore = gScore || state.scores.piano || state.score;
  const parsed = parseKeySignature(anyScore && anyScore.key_signature);
  if (!parsed) {
    return { capo: 0, shapeKey: "", label: "Открытый строй (капо не требуется)" };
  }

  const soundedPc = ((parsed.pc + state.transpose) % 12 + 12) % 12;
  const isMinor = parsed.isMinor;

  // Guitar open-chord friendliness score by relative shape key
  const majorScores = { 7: 5.0, 0: 4.8, 2: 4.6, 9: 4.4, 4: 4.2, 5: 2.0 }; // G, C, D, A, E, F
  const minorScores = { 4: 5.0, 9: 4.9, 2: 4.3, 11: 2.8, 6: 2.2 };         // Em, Am, Dm, Bm, F#m
  const shapeTable = isMinor ? minorScores : majorScores;
  const shapeLabels = isMinor
    ? { 4: "Em/G/Am/C", 9: "Am/C/G/F", 2: "Dm/Bb/C/F" }
    : { 7: "G/C/Em/D", 0: "C/G/Am/F", 2: "D/G/Bm/A", 9: "A/D/E/F#m", 4: "E/A/B/C#m" };

  // Also count open-string resonance hits across transposed guitar notes
  const gNotes = gScore?.notes || [];
  let bestCapo = 0;
  let bestVal = -999;
  let bestShapePc = soundedPc;

  for (let c = 0; c <= 7; c++) {
    const shapePc = ((soundedPc - c) % 12 + 12) % 12;
    let score = (shapeTable[shapePc] ?? -1.5) - c * 0.16;
    if (gNotes.length) {
      const openPcs = new Set(GUITAR_TUNING.map((s) => (s.midi + c) % 12));
      let hits = 0;
      const step = Math.max(1, Math.floor(gNotes.length / 180));
      for (let i = 0; i < gNotes.length; i += step) {
        const pc = (((gNotes[i].midi + state.transpose) % 12) + 12) % 12;
        if (openPcs.has(pc)) hits++;
      }
      score += (hits / Math.ceil(gNotes.length / step)) * 1.4;
    }
    if (score > bestVal) {
      bestVal = score;
      bestCapo = c;
      bestShapePc = shapePc;
    }
  }

  const shapeName = `${NOTE_LATIN[bestShapePc]}${isMinor ? "m" : ""}`;
  const forms = shapeLabels[bestShapePc] || shapeName;
  if (bestCapo === 0) {
    return {
      capo: 0,
      shapeKey: shapeName,
      label: `Удобные открытые аккорды (${forms}) — капо не нужен`,
    };
  }
  return {
    capo: bestCapo,
    shapeKey: shapeName,
    label: `Капо на ${bestCapo} ладу → открытые формы ${forms}`,
  };
}

function syncEffectiveCapo() {
  state.recommendedCapo = computeRecommendedCapo();
  if (state.instrument !== "guitar") {
    state.effectiveCapo = 0;
    return;
  }
  if (state.capoMode === "auto") {
    state.effectiveCapo = state.recommendedCapo.capo;
  } else {
    state.effectiveCapo = Math.max(0, Math.min(7, parseInt(state.capoMode, 10) || 0));
  }
}

function evaluateChordVoicingJS(assignment, capo, isBass) {
  const openItems = [];
  const frettedItems = [];
  for (let i = 0; i < assignment.length; i++) {
    if (assignment[i].fret === capo) openItems.push(assignment[i]);
    else frettedItems.push(assignment[i]);
  }

  const fingers = {};
  const techniques = {};
  for (const o of openItems) {
    fingers[o.idx] = 0;
    techniques[o.idx] = "open";
  }

  if (frettedItems.length === 0) {
    const strs = assignment.map((x) => x.string);
    const strSpan = strs.length > 1 ? Math.max(...strs) - Math.min(...strs) : 0;
    return {
      assignment,
      fingers,
      techniques,
      isBarre: false,
      barreFret: null,
      handPos: null,
      span: 0,
      cost: -0.45 * openItems.length + 0.12 * strSpan,
    };
  }

  let minF = 999, maxF = -999;
  for (const x of frettedItems) {
    if (x.fret < minF) minF = x.fret;
    if (x.fret > maxF) maxF = x.fret;
  }
  const span = maxF - minF;
  if (span > 4) return null;

  if (frettedItems.length === 1) {
    const only = frettedItems[0];
    fingers[only.idx] = only.fret <= capo + 1 ? 1 : Math.min(4, Math.max(1, only.fret - capo));
    techniques[only.idx] = "pluck";
    const highThickPen = (!isBass && only.string >= 5 && only.fret > 10) ? 0.35 : 0;
    const posWeight = isBass ? 0.12 : 0.14;
    return {
      assignment,
      fingers,
      techniques,
      isBarre: false,
      barreFret: null,
      handPos: only.fret,
      span: 0,
      cost: posWeight * (only.fret - capo) + highThickPen - 0.35 * openItems.length,
    };
  }

  const atMin = frettedItems.filter((x) => x.fret === minF);
  const aboveMin = frettedItems.filter((x) => x.fret > minF);

  let canBarre = false;
  if (atMin.length >= 2 && aboveMin.length <= 3) {
    const bStrs = atMin.map((x) => x.string);
    const sLow = Math.min(...bStrs);
    const sHigh = Math.max(...bStrs);
    const trapped = openItems.some((o) => o.string >= sLow && o.string <= sHigh);
    if (!trapped) canBarre = true;
  }

  let useBarre = false;
  if (frettedItems.length > 4) {
    if (!canBarre) return null;
    useBarre = true;
  } else if (canBarre && frettedItems.length === 4 && atMin.length >= 2 && aboveMin.length >= 1) {
    useBarre = true;
  } else if (canBarre && atMin.length >= 3 && aboveMin.length >= 1) {
    useBarre = true;
  }

  if (!useBarre && frettedItems.length > 4) return null;

  if (useBarre) {
    for (const x of atMin) {
      fingers[x.idx] = 1;
      techniques[x.idx] = "barre";
    }
    const aboveSorted = [...aboveMin].sort((a, b) => (a.fret - b.fret) || (b.string - a.string));
    if (aboveSorted.length === 1) {
      fingers[aboveSorted[0].idx] = Math.min(4, 1 + Math.max(1, aboveSorted[0].fret - minF));
      techniques[aboveSorted[0].idx] = "barre";
    } else if (aboveSorted.length === 2) {
      const d0 = aboveSorted[0].fret - minF;
      const d1 = aboveSorted[1].fret - minF;
      if (d0 >= 2 && d1 >= 2) {
        fingers[aboveSorted[0].idx] = 3;
        fingers[aboveSorted[1].idx] = 4;
      } else if (d1 >= 3) {
        fingers[aboveSorted[0].idx] = 2;
        fingers[aboveSorted[1].idx] = 4;
      } else {
        fingers[aboveSorted[0].idx] = 2;
        fingers[aboveSorted[1].idx] = 3;
      }
      techniques[aboveSorted[0].idx] = "barre";
      techniques[aboveSorted[1].idx] = "barre";
    } else if (aboveSorted.length === 3) {
      aboveSorted.forEach((x, k) => {
        fingers[x.idx] = 2 + k;
        techniques[x.idx] = "barre";
      });
    }
  } else {
    const fSorted = [...frettedItems].sort((a, b) => (a.fret - b.fret) || (b.string - a.string));
    const m = fSorted.length;
    if (m === 2) {
      const diff = fSorted[1].fret - fSorted[0].fret;
      fingers[fSorted[0].idx] = 1;
      fingers[fSorted[1].idx] = diff <= 1 ? 2 : (diff === 2 ? 3 : 4);
    } else if (m === 3) {
      const f0 = fSorted[0].fret, f1 = fSorted[1].fret, f2 = fSorted[2].fret;
      if (f2 - f0 <= 2) {
        if (f1 - f0 === 2 && f2 - f0 === 2) {
          fingers[fSorted[0].idx] = 1;
          fingers[fSorted[1].idx] = 3;
          fingers[fSorted[2].idx] = 4;
        } else {
          fingers[fSorted[0].idx] = 1;
          fingers[fSorted[1].idx] = 2;
          fingers[fSorted[2].idx] = 3;
        }
      } else {
        fingers[fSorted[0].idx] = 1;
        fingers[fSorted[1].idx] = (f1 - f0) <= 1 ? 2 : 3;
        fingers[fSorted[2].idx] = 4;
      }
    } else {
      fSorted.forEach((x, k) => { fingers[x.idx] = 1 + k; });
    }
    const tech = assignment.length >= 3 ? "strum" : "pluck";
    for (const x of frettedItems) techniques[x.idx] = tech;
  }

  const allStrs = assignment.map((x) => x.string);
  const strSpan = Math.max(...allStrs) - Math.min(...allStrs);
  const skipped = Math.max(0, (strSpan + 1) - assignment.length);
  const posWeight = isBass ? 0.13 : 0.15;
  let cost =
    posWeight * (minF - capo) +
    0.46 * span +
    (span === 4 ? 0.85 : 0) +
    0.18 * strSpan +
    0.42 * skipped +
    (useBarre ? 0.52 : 0) -
    0.44 * openItems.length;

  if (openItems.length && minF >= capo + 6) {
    cost += 0.9 * openItems.length;
  }

  return {
    assignment,
    fingers,
    techniques,
    isBarre: useBarre,
    barreFret: useBarre ? minF : null,
    handPos: minF,
    span,
    cost,
  };
}

function generateStepVoicingsJS(stepNotes, spec, capo, isBass) {
  const minPlayable = spec.minMidi + capo;
  const maxPlayable = spec.maxMidi;

  const optionsPerNote = [];
  const wrappedMidis = [];
  for (let i = 0; i < stepNotes.length; i++) {
    let m = stepNotes[i].midi;
    while (m < minPlayable) m += 12;
    while (m > maxPlayable) m -= 12;
    wrappedMidis.push(m);
    const opts = [];
    for (const st of spec.tuning) {
      const fret = m - st.midi;
      if (fret >= capo && fret <= spec.maxFret) {
        opts.push({ string: st.string, fret });
      }
    }
    if (!opts.length) return [];
    optionsPerNote.push(opts);
  }

  const voicings = [];
  const k = stepNotes.length;
  const current = [];
  const usedStrings = new Set();

  function backtrack(idx, minF, maxF) {
    if (idx === k) {
      const ev = evaluateChordVoicingJS(
        current.map((c) => ({ ...c, midi: wrappedMidis[c.idx] })),
        capo,
        isBass
      );
      if (ev) voicings.push(ev);
      return;
    }
    const opts = optionsPerNote[idx];
    for (let j = 0; j < opts.length; j++) {
      const { string, fret } = opts[j];
      if (usedStrings.has(string)) continue;
      let nfMin = minF, nfMax = maxF;
      if (fret > capo) {
        if (fret < nfMin) nfMin = fret;
        if (fret > nfMax) nfMax = fret;
        if (nfMax - nfMin > 4) continue;
      }
      usedStrings.add(string);
      current.push({ idx, string, fret });
      backtrack(idx + 1, nfMin, nfMax);
      current.pop();
      usedStrings.delete(string);
    }
  }

  backtrack(0, 999, -999);
  voicings.sort((a, b) => a.cost - b.cost);
  return voicings.slice(0, 24);
}

function assignFretboardFingeringJS(rawNotes, instrument, transpose, capo) {
  if (!rawNotes || !rawNotes.length) return [];
  const isBass = instrument === "bass";
  const spec = getInstrumentSpec(instrument);
  const effCapo = isBass ? 0 : Math.max(0, Math.min(7, capo || 0));
  const WINDOW = 0.065;

  const shifted = rawNotes
    .map((n) => ({ ...n, midi: n.midi + transpose }))
    .sort((a, b) => (a.start - b.start) || (a.midi - b.midi) || ((b.velocity || 80) - (a.velocity || 80)));

  // Group into simultaneous onset steps
  const rawSteps = [];
  for (const n of shifted) {
    const last = rawSteps[rawSteps.length - 1];
    if (last && n.start - last[0].start <= WINDOW) {
      const dup = last.find((x) => x.midi === n.midi);
      if (dup) {
        dup.end = Math.max(dup.end, n.end);
        dup.velocity = Math.max(dup.velocity || 80, n.velocity || 80);
      } else {
        last.push(n);
      }
    } else {
      rawSteps.push([n]);
    }
  }

  function pruneGroup(grp) {
    let work = grp.length > spec.stringsCount
      ? [...grp].sort((a, b) => (b.velocity || 80) - (a.velocity || 80)).slice(0, spec.stringsCount)
      : [...grp];
    work.sort((a, b) => a.midi - b.midi);
    let voicings = generateStepVoicingsJS(work, spec, effCapo, isBass);
    while (!voicings.length && work.length > 1) {
      let weakest = 0;
      for (let i = 1; i < work.length; i++) {
        if ((work[i].velocity || 80) < (work[weakest].velocity || 80)) weakest = i;
      }
      work.splice(weakest, 1);
      voicings = generateStepVoicingsJS(work, spec, effCapo, isBass);
    }
    return { work, voicings };
  }

  const steps = [];
  const stepVoicings = [];
  for (const grp of rawSteps) {
    const { work, voicings } = pruneGroup(grp);
    if (voicings.length) {
      steps.push(work);
      stepVoicings.push(voicings);
    }
  }
  if (!steps.length) return [];

  const nSteps = steps.length;
  const dpCost = [];
  const dpPrev = [];
  const dpPos = [];
  const defaultPos = Math.max(1, effCapo + 2);

  dpCost.push(stepVoicings[0].map((v) => v.cost));
  dpPrev.push(new Array(stepVoicings[0].length).fill(-1));
  dpPos.push(stepVoicings[0].map((v) => (v.handPos !== null ? v.handPos : defaultPos)));

  for (let t = 1; t < nSteps; t++) {
    const curStep = steps[t];
    const prevStep = steps[t - 1];
    const tCur = curStep[0].start;
    const dt = Math.max(0.02, tCur - prevStep[0].start);
    const shiftWeight = dt < 0.11 ? 2.85 : (dt < 0.24 ? 1.75 : (dt < 0.60 ? 1.15 : (dt < 1.25 ? 0.68 : 0.36)));

    const curV = stepVoicings[t];
    const prevV = stepVoicings[t - 1];
    const tCosts = new Array(curV.length).fill(1e12);
    const tPrev = new Array(curV.length).fill(0);
    const tPos = new Array(curV.length).fill(defaultPos);

    for (let j = 0; j < curV.length; j++) {
      const vj = curV[j];
      const vjByStr = new Map();
      for (const a of vj.assignment) vjByStr.set(a.string, a);

      for (let i = 0; i < prevV.length; i++) {
        const vi = prevV[i];
        const prevPos = dpPos[t - 1][i];
        const curPos = vj.handPos !== null ? vj.handPos : prevPos;
        const posDiff = Math.abs(curPos - prevPos);

        let trans = posDiff * shiftWeight + (posDiff > 5 ? (posDiff - 5) * 0.65 : 0);

        for (const pa of vi.assignment) {
          const pNote = prevStep[pa.idx];
          const ca = vjByStr.get(pa.string);
          if (ca) {
            if (pa.midi === ca.midi && pa.fret === ca.fret) {
              trans -= 0.65;
            } else if (pNote.end > tCur + 0.08) {
              trans += 2.15;
            }
          } else if (curStep.length === 1 && prevStep.length === 1) {
            if (Math.abs(vj.assignment[0].string - pa.string) <= 1 && posDiff <= 2) {
              trans -= 0.20;
            }
          }
        }

        const total = dpCost[t - 1][i] + trans + vj.cost;
        if (total < tCosts[j]) {
          tCosts[j] = total;
          tPrev[j] = i;
          tPos[j] = curPos;
        }
      }
    }
    dpCost.push(tCosts);
    dpPrev.push(tPrev);
    dpPos.push(tPos);
  }

  const chosen = new Array(nSteps).fill(0);
  let bestLast = 0;
  for (let i = 1; i < dpCost[nSteps - 1].length; i++) {
    if (dpCost[nSteps - 1][i] < dpCost[nSteps - 1][bestLast]) bestLast = i;
  }
  chosen[nSteps - 1] = bestLast;
  for (let t = nSteps - 1; t > 0; t--) {
    chosen[t - 1] = dpPrev[t][chosen[t]];
  }

  const out = [];
  const lastOnString = new Map();
  let handAnchor = Math.max(1, effCapo + 1);

  for (let t = 0; t < nSteps; t++) {
    const stepGrp = steps[t];
    const voicing = stepVoicings[t][chosen[t]];
    const frettedInStep = voicing.assignment.filter((a) => a.fret > effCapo).map((a) => a.fret);

    if (frettedInStep.length >= 2) {
      handAnchor = Math.min(...frettedInStep);
    } else if (frettedInStep.length === 1) {
      const fOnly = frettedInStep[0];
      if (fOnly < handAnchor) handAnchor = fOnly;
      else if (fOnly > handAnchor + 3) handAnchor = fOnly - 3;
    }

    for (const a of voicing.assignment) {
      const src = stepGrp[a.idx];
      let finger = 0;
      let technique = "open";
      if (a.fret > effCapo) {
        if (frettedInStep.length === 1) {
          finger = Math.max(1, Math.min(4, Math.round(a.fret - handAnchor) + 1));
          technique = "pluck";
        } else {
          finger = voicing.fingers[a.idx] || 1;
          technique = voicing.techniques[a.idx] || "pluck";
        }
      }

      if (stepGrp.length === 1 && a.fret > effCapo && lastOnString.has(a.string)) {
        const prevS = lastOnString.get(a.string);
        const gap = src.start - prevS.end;
        const dtOns = src.start - prevS.start;
        const df = a.fret - prevS.fret;
        if (prevS.fret > effCapo && gap >= -0.05 && gap <= 0.055 && dtOns >= 0.04 && dtOns <= 0.36 && df !== 0) {
          if (df >= 1 && df <= 2 && (src.velocity || 80) <= (prevS.velocity || 80) + 6) {
            technique = "hammer";
          } else if (df >= -2 && df <= -1 && (src.velocity || 80) <= (prevS.velocity || 80) + 6) {
            technique = "pull";
          } else if (Math.abs(df) >= 3 && Math.abs(df) <= 7) {
            technique = "slide";
          }
        }
      }

      const item = {
        ...src,
        midi: a.midi,
        string: a.string,
        fret: a.fret,
        finger,
        technique,
        barre_fret: voicing.isBarre ? voicing.barreFret : undefined,
      };
      if (lastOnString.has(a.string)) {
        const prevSameStr = lastOnString.get(a.string);
        if (prevSameStr.end > item.start) {
          prevSameStr.end = Math.max(prevSameStr.start + 0.045, Number((item.start - 0.004).toFixed(3)));
        }
      }

      out.push(item);
      lastOnString.set(a.string, item);
    }
  }

  out.sort((a, b) => (a.start - b.start) || (b.string - a.string) || (a.midi - b.midi));
  return out;
}

// ---------------- Filtered Notes & Step Grouping ----------------
function getFilteredNotes() {
  if (!state.score || !state.score.notes) return [];

  if (state.instrument !== "piano") {
    const cap = state.instrument === "guitar" ? state.effectiveCapo : 0;
    const cacheKey = `${state.currentProjectId}:${state.instrument}:${state.transpose}:${cap}:${state.score.notes.length}`;
    if (state._notesCacheKey === cacheKey) {
      return state._notesCache;
    }

    let result;
    const hasNativeFrets = state.score.notes.every((n) => typeof n.string === "number" && typeof n.fret === "number");
    if (state.transpose === 0 && cap === 0 && hasNativeFrets) {
      result = state.score.notes;
    } else {
      // Instant client-side Viterbi Dynamic Programming recalculation (< 2 ms)
      result = assignFretboardFingeringJS(state.score.notes, state.instrument, state.transpose, cap);
    }

    state._notesCacheKey = cacheKey;
    state._notesCache = result;
    return result;
  }

  const cacheKey = `${state.currentProjectId}:piano:${state.handFilter}:${state.transpose}:${state.score.notes.length}`;
  if (state._notesCacheKey === cacheKey) {
    return state._notesCache;
  }

  const base = state.handFilter === "both"
    ? state.score.notes
    : state.score.notes.filter((n) => n.hand === state.handFilter);

  const t = state.transpose;
  const result = t === 0
    ? base
    : base.map((n) => ({
        ...n,
        midi: Math.max(21, Math.min(108, n.midi + t)),
      }));

  state._notesCacheKey = cacheKey;
  state._notesCache = result;
  return result;
}

function rebuildFilteredSteps() {
  const notes = getFilteredNotes();
  if (!notes.length) {
    state.filteredSteps = [];
    return;
  }
  // Group simultaneous / near-simultaneous note onsets (within 65ms) into clean musical steps
  const sorted = [...notes].sort((a, b) => a.start - b.start || a.midi - b.midi);
  const steps = [];
  const WINDOW = 0.065;

  for (const note of sorted) {
    const last = steps[steps.length - 1];
    if (last && note.start - last.time <= WINDOW) {
      if (!last.notes.some((x) => x.midi === note.midi)) {
        last.notes.push(note);
      }
      last.end = Math.max(last.end, note.end);
    } else {
      steps.push({
        index: steps.length,
        time: note.start,
        end: note.end,
        notes: [note],
        chord: "",
      });
    }
  }

  steps.forEach((st, i) => {
    st.index = i;
    st.notes.sort((a, b) => a.midi - b.midi);
    st.chord = detectChordName(st.notes.map((n) => n.midi));
  });

  state.filteredSteps = steps;
  if (state.currentStepIndex >= steps.length) {
    state.currentStepIndex = Math.max(0, steps.length - 1);
  }
}

function detectChordName(midis) {
  if (!midis || !midis.length) return "—";
  const pcs = [...new Set(midis.map((m) => ((m % 12) + 12) % 12))];
  if (pcs.length === 1) {
    return formatNoteName(midis[0], false);
  }
  const templates = [
    { name: "",      intervals: [0, 4, 7] },
    { name: "m",     intervals: [0, 3, 7] },
    { name: "add9",  intervals: [0, 2, 4, 7] },
    { name: "7",     intervals: [0, 4, 7, 10] },
    { name: "maj7",  intervals: [0, 4, 7, 11] },
    { name: "m7",    intervals: [0, 3, 7, 10] },
    { name: "sus4",  intervals: [0, 5, 7] },
    { name: "sus2",  intervals: [0, 2, 7] },
    { name: "dim",   intervals: [0, 3, 6] },
    { name: "aug",   intervals: [0, 4, 8] },
    { name: "5",     intervals: [0, 7] },
  ];
  const bassPc = ((Math.min(...midis) % 12) + 12) % 12;
  let best = null;
  let bestScore = -1;

  for (const root of pcs) {
    const rel = new Set(pcs.map((p) => (p - root + 12) % 12));
    for (const tpl of templates) {
      const matched = tpl.intervals.filter((iv) => rel.has(iv)).length;
      if (matched < Math.min(2, tpl.intervals.length)) continue;
      if (tpl.intervals.length >= 3 && matched < 3) continue;
      let score = matched * 3 - (rel.size - matched) * 1.2;
      if (root === bassPc) score += 1.5;
      if (tpl.name === "" || tpl.name === "m") score += 0.5;
      if (score > bestScore) {
        bestScore = score;
        const rootName = state.notation === "ru" ? NOTE_RU[root] : NOTE_LATIN[root];
        best = `${rootName}${tpl.name}`;
      }
    }
  }
  return best || formatNoteName(Math.min(...midis), false);
}

function syncStepIndexToTime(t) {
  const steps = state.filteredSteps;
  if (!steps.length) {
    state.currentStepIndex = 0;
    return;
  }
  let lo = 0, hi = steps.length - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (steps[mid].time <= t + 0.04) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  state.currentStepIndex = ans;
}

function updateLastSynthIdx(t) {
  const notes = getFilteredNotes();
  let idx = -1;
  for (let i = 0; i < notes.length; i++) {
    if (notes[i].start <= t) idx = i;
    else break;
  }
  state.lastSynthNoteIdx = idx;
}

// ---------------- Step-by-Step & Wait Mode Navigation ----------------
function setLearningMode(mode) {
  state.learningMode = mode;
  document.querySelectorAll("#learningModeGroup .mode-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === mode);
  });

  const waitHint = document.getElementById("waitModeHint");
  const autoStepBtn = document.getElementById("btnAutoStep");

  if (mode === "play") {
    waitHint.classList.add("hidden");
    autoStepBtn.classList.add("hidden");
    stopAutoStep();
    state.waitPressedMidis.clear();
  } else if (mode === "step") {
    stopPlayback();
    waitHint.classList.add("hidden");
    autoStepBtn.classList.remove("hidden");
    state.waitPressedMidis.clear();
    if (state.filteredSteps.length) {
      goToStep(state.currentStepIndex, true);
    }
  } else if (mode === "wait") {
    stopPlayback();
    waitHint.classList.remove("hidden");
    autoStepBtn.classList.add("hidden");
    stopAutoStep();
    state.waitPressedMidis.clear();
    if (state.filteredSteps.length) {
      goToStep(state.currentStepIndex, false);
      updateWaitPills();
    }
  }
}

function goToStep(index, playAudio = true) {
  const steps = state.filteredSteps;
  if (!steps.length) return;
  const clamped = Math.max(0, Math.min(steps.length - 1, index));
  state.currentStepIndex = clamped;
  state.waitPressedMidis.clear();

  const step = steps[clamped];
  state.currentTime = step.time;
  audioEngine.pausedTrackTime = step.time;

  updateTimelineUI();
  updateLiveReadout();
  highlightActiveStepChip();
  updateWaitPills();

  if (playAudio) {
    playCurrentStepAudio();
  }
}

function playCurrentStepAudio() {
  const step = state.filteredSteps[state.currentStepIndex];
  if (!step) return;
  const nextStep = state.filteredSteps[state.currentStepIndex + 1];

  // Play crisp instrument synth chord if synthAssist or pure synth source is active
  if (state.synthAssist || state.audioSource === "synth") {
    getActiveSynth().playChord(step.notes, state.speed);
  }

  // Also play synchronized real audio slice of this exact step when not in pure synth mode
  if (state.audioSource !== "synth" && !state.isPlaying) {
    clearStepSnippetTimer();
    const rawDur = nextStep ? Math.min(1.8, Math.max(0.32, nextStep.time - step.time)) : 1.0;
    const playSec = Math.min(2.8, Math.max(0.28, rawDur / Math.max(0.25, state.speed)));
    audioEngine.playSnippet(step.time, playSec, getAudibleTrackKeys(), computeGainsMap()).catch(() => {});
  }
}

function toggleAutoStep() {
  if (state.autoStepEnabled) {
    stopAutoStep();
  } else {
    state.autoStepEnabled = true;
    const btn = document.getElementById("btnAutoStep");
    btn.textContent = "⏱ Авто-шаг: Вкл";
    btn.classList.add("btn-primary");
    btn.classList.remove("btn-secondary");
    scheduleNextAutoStep();
  }
}

function stopAutoStep() {
  state.autoStepEnabled = false;
  if (state.autoStepTimer) {
    clearTimeout(state.autoStepTimer);
    state.autoStepTimer = null;
  }
  const btn = document.getElementById("btnAutoStep");
  if (btn) {
    btn.textContent = "⏱ Авто-шаг: Выкл";
    btn.classList.remove("btn-primary");
    btn.classList.add("btn-secondary");
  }
}

function scheduleNextAutoStep() {
  if (!state.autoStepEnabled) return;
  const step = state.filteredSteps[state.currentStepIndex];
  const next = state.filteredSteps[state.currentStepIndex + 1];
  if (!step || !next) {
    stopAutoStep();
    return;
  }
  const gap = Math.max(0.55, Math.min(2.6, (next.time - step.time) / Math.max(0.25, state.speed)));
  state.autoStepTimer = setTimeout(() => {
    if (!state.autoStepEnabled) return;
    let nextIdx = state.currentStepIndex + 1;
    if (state.loopA !== null && state.loopB !== null && next.time > state.loopB) {
      // Loop back to first step inside [loopA, loopB]
      const loopIdx = state.filteredSteps.findIndex((s) => s.time >= state.loopA - 0.05);
      if (loopIdx >= 0) nextIdx = loopIdx;
    }
    goToStep(nextIdx, true);
    scheduleNextAutoStep();
  }, gap * 1000);
}

function checkWaitStepCompletion(midi) {
  if (state.learningMode !== "wait") return;
  const step = state.filteredSteps[state.currentStepIndex];
  if (!step) return;
  const required = new Set(step.notes.map((n) => n.midi));
  if (!required.has(midi)) return;

  state.waitPressedMidis.add(midi);
  updateWaitPills();
  let allHit = true;
  for (const req of required) {
    if (!state.waitPressedMidis.has(req)) {
      allHit = false;
      break;
    }
  }
  if (allHit) {
    getActiveSynth().playSuccessChime();
    setTimeout(() => {
      let nextIdx = state.currentStepIndex + 1;
      if (state.loopA !== null && state.loopB !== null) {
        const nextStep = state.filteredSteps[nextIdx];
        if (!nextStep || nextStep.time > state.loopB) {
          const loopStart = state.filteredSteps.findIndex((s) => s.time >= state.loopA - 0.05);
          if (loopStart >= 0) nextIdx = loopStart;
        }
      }
      if (nextIdx < state.filteredSteps.length) {
        goToStep(nextIdx, false);
      } else {
        showToast("Отлично! Все шаги пройдены!", "success");
      }
    }, 190);
  }
}

function handleUserKeyPress(midi) {
  getActiveSynth().playNote(midi, 0.78, 0.82);
  state.userPressedMidis.add(midi);
  setTimeout(() => state.userPressedMidis.delete(midi), 340);

  // If playing via external MIDI controller while on Guitar/Bass, also animate matching string on fretboard
  if (state.instrument !== "piano") {
    const spec = getInstrumentSpec();
    const cap = state.instrument === "guitar" ? state.effectiveCapo : 0;
    const step = state.filteredSteps[state.currentStepIndex];
    const stepMatch = step?.notes.find((n) => n.midi === midi);
    if (stepMatch) {
      state.userPluckedStrings.set(stepMatch.string, { fret: stepMatch.fret, midi, timeMs: performance.now() });
    } else {
      for (const st of spec.tuning) {
        const f = midi - st.midi;
        if (f >= cap && f <= spec.maxFret) {
          state.userPluckedStrings.set(st.string, { fret: f, midi, timeMs: performance.now() });
          break;
        }
      }
    }
  }

  checkWaitStepCompletion(midi);
}

function handleUserFretPress(stringNum, fretNum) {
  const spec = getInstrumentSpec();
  const stInfo = spec.tuning.find((s) => s.string === stringNum);
  if (!stInfo) return;
  const cap = state.instrument === "guitar" ? state.effectiveCapo : 0;
  const effFret = fretNum < cap ? cap : fretNum;
  const midi = stInfo.midi + effFret;

  getActiveSynth().playNote(midi, 0.95, 0.85);
  state.userPressedMidis.add(midi);
  setTimeout(() => state.userPressedMidis.delete(midi), 380);
  state.userPluckedStrings.set(stringNum, { fret: effFret, midi, timeMs: performance.now() });

  checkWaitStepCompletion(midi);
}

function updateWaitPills() {
  const wrap = document.getElementById("waitProgressPills");
  if (!wrap) return;
  const step = state.filteredSteps[state.currentStepIndex];
  if (!step) {
    wrap.innerHTML = "";
    return;
  }
  const isFret = state.instrument !== "piano";
  wrap.innerHTML = step.notes
    .map((n) => {
      const done = state.waitPressedMidis.has(n.midi);
      const label = isFret && n.string != null
        ? `${n.string}стр:${n.fret}лад (${formatNoteName(n.midi)})`
        : formatNoteName(n.midi);
      return `<span class="wait-pill ${done ? "done" : ""}">${done ? "✓ " : ""}${label}</span>`;
    })
    .join("");
}

// ---------------- Pixel-Exact SVG Overlay on images.png ----------------
function buildKeyboardOverlaySVG() {
  const svg = document.getElementById("keyboardOverlaySvg");
  if (!state.layout) return;

  const NS = "http://www.w3.org/2000/svg";
  svg.innerHTML = "";

  // Layer 1: White key highlights & hit targets (clipped below/around black keys or drawn beneath black key mask!)
  const whiteGroup = document.createElementNS(NS, "g");
  whiteGroup.setAttribute("id", "svgWhiteKeys");
  // Layer 2: Next-step indicators
  const nextGroup = document.createElementNS(NS, "g");
  nextGroup.setAttribute("id", "svgNextKeys");
  // Layer 3: Black keys on top so white key colors NEVER wash out black keys of images.png!
  const blackGroup = document.createElementNS(NS, "g");
  blackGroup.setAttribute("id", "svgBlackKeys");
  // Layer 4: Note labels on active keys
  const labelGroup = document.createElementNS(NS, "g");
  labelGroup.setAttribute("id", "svgKeyLabels");

  const whiteKeys = state.layout.keys.filter((k) => !k.is_black);
  const blackKeys = state.layout.keys.filter((k) => k.is_black);
  const s = state.layout.image_width / 600.0; // Scales cleanly for 4K (4200px -> s=7.0) or any PNG!

  // Build mask that subtracts all black key rectangles from white keys so images.png black keys remain 100% razor sharp!
  const defs = document.createElementNS(NS, "defs");
  const mask = document.createElementNS(NS, "mask");
  mask.setAttribute("id", "whiteOnlyMask");
  const maskBg = document.createElementNS(NS, "rect");
  maskBg.setAttribute("x", "0");
  maskBg.setAttribute("y", "0");
  maskBg.setAttribute("width", String(state.layout.image_width));
  maskBg.setAttribute("height", String(state.layout.image_height));
  maskBg.setAttribute("fill", "white");
  mask.appendChild(maskBg);

  blackKeys.forEach((bk) => {
    const cutout = document.createElementNS(NS, "rect");
    cutout.setAttribute("x", String(bk.x - 0.5 * s));
    cutout.setAttribute("y", String(bk.y - 0.5 * s));
    cutout.setAttribute("width", String(bk.w + 1.0 * s));
    cutout.setAttribute("height", String(bk.h + 1.0 * s));
    cutout.setAttribute("fill", "black");
    mask.appendChild(cutout);
  });
  defs.appendChild(mask);
  svg.appendChild(defs);

  whiteGroup.setAttribute("mask", "url(#whiteOnlyMask)");
  whiteGroup.style.mixBlendMode = "multiply";

  whiteKeys.forEach((k) => {
    const rect = document.createElementNS(NS, "rect");
    rect.setAttribute("x", String(k.x + 0.15 * s));
    rect.setAttribute("y", String(k.y));
    rect.setAttribute("width", String(Math.max(1, k.w - 0.3 * s)));
    rect.setAttribute("height", String(k.h));
    rect.setAttribute("rx", String(0.7 * s));
    rect.setAttribute("fill", "transparent");
    rect.setAttribute("data-midi", String(k.midi));
    rect.classList.add("key-hit-area");
    rect.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      handleUserKeyPress(k.midi);
    });
    whiteGroup.appendChild(rect);

    const nextH = Math.min(k.h * 0.24, 15 * s);
    const nextRect = document.createElementNS(NS, "rect");
    nextRect.setAttribute("x", String(k.x + 1.1 * s));
    nextRect.setAttribute("y", String(k.y + k.h - nextH - 3 * s));
    nextRect.setAttribute("width", String(Math.max(1, k.w - 2.2 * s)));
    nextRect.setAttribute("height", String(nextH));
    nextRect.setAttribute("rx", String(1.2 * s));
    nextRect.setAttribute("fill", "none");
    nextRect.setAttribute("stroke", "none");
    nextRect.setAttribute("stroke-width", String(1.1 * s));
    nextRect.setAttribute("stroke-dasharray", `${2.2 * s} ${1.4 * s}`);
    nextRect.setAttribute("data-next-midi", String(k.midi));
    nextRect.style.pointerEvents = "none";
    nextGroup.appendChild(nextRect);

    const label = document.createElementNS(NS, "text");
    label.setAttribute("x", String(k.cx));
    label.setAttribute("y", String(k.y + k.h - 5.5 * s));
    label.setAttribute("font-size", String(4.0 * s));
    label.setAttribute("fill", "transparent");
    label.setAttribute("data-label-midi", String(k.midi));
    label.classList.add("key-label");
    labelGroup.appendChild(label);
  });

  blackKeys.forEach((k) => {
    const rect = document.createElementNS(NS, "rect");
    rect.setAttribute("x", String(k.x));
    rect.setAttribute("y", String(k.y));
    rect.setAttribute("width", String(k.w));
    rect.setAttribute("height", String(k.h));
    rect.setAttribute("rx", String(0.7 * s));
    rect.setAttribute("fill", "transparent");
    rect.setAttribute("data-midi", String(k.midi));
    rect.classList.add("key-hit-area");
    rect.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      handleUserKeyPress(k.midi);
    });
    blackGroup.appendChild(rect);

    const nextH = Math.min(k.h * 0.28, 12 * s);
    const nextRect = document.createElementNS(NS, "rect");
    nextRect.setAttribute("x", String(k.x + 0.6 * s));
    nextRect.setAttribute("y", String(k.y + k.h - nextH - 2 * s));
    nextRect.setAttribute("width", String(Math.max(1, k.w - 1.2 * s)));
    nextRect.setAttribute("height", String(nextH));
    nextRect.setAttribute("rx", String(0.9 * s));
    nextRect.setAttribute("fill", "none");
    nextRect.setAttribute("stroke", "none");
    nextRect.setAttribute("stroke-width", String(1.0 * s));
    nextRect.setAttribute("stroke-dasharray", `${2.0 * s} ${1.2 * s}`);
    nextRect.setAttribute("data-next-midi", String(k.midi));
    nextRect.style.pointerEvents = "none";
    nextGroup.appendChild(nextRect);

    const label = document.createElementNS(NS, "text");
    label.setAttribute("x", String(k.cx));
    label.setAttribute("y", String(k.y + k.h - 4.5 * s));
    label.setAttribute("font-size", String(2.7 * s));
    label.setAttribute("fill", "transparent");
    label.setAttribute("data-label-midi", String(k.midi));
    label.classList.add("key-label");
    labelGroup.appendChild(label);
  });

  svg.appendChild(whiteGroup);
  svg.appendChild(nextGroup);
  svg.appendChild(blackGroup);
  svg.appendChild(labelGroup);

  applyZoomMode();
}

function applyZoomMode() {
  if (!state.layout) return;
  const wrapper = document.getElementById("keyboardImageWrapper");
  const svg = document.getElementById("keyboardOverlaySvg");
  const zoomBox = document.getElementById("pianoZoomContainer");
  const viewport = document.getElementById("pianoViewport");

  const imgW = state.layout.image_width;
  const imgH = state.layout.image_height;

  wrapper.style.aspectRatio = `${imgW} / ${imgH}`;
  svg.setAttribute("viewBox", `0 0 ${imgW} ${imgH}`);
  state.viewX0 = 0;
  state.viewX1 = imgW;

  if (state.zoomMode === "close") {
    zoomBox.style.width = "240%";
    requestAnimationFrame(() => {
      const kC4 = state.keyByMidi.get(60);
      const centerFrac = kC4 ? kC4.cx / imgW : 0.5;
      viewport.scrollLeft = Math.max(0, centerFrac * zoomBox.scrollWidth - viewport.clientWidth / 2);
    });
  } else if (state.zoomMode === "auto" && state.score && state.score.notes && state.score.notes.length > 0) {
    const notes = getFilteredNotes();
    const midis = (notes.length ? notes : state.score.notes).map((n) => n.midi);
    const minMidi = Math.max(21, Math.min(...midis) - 3);
    const maxMidi = Math.min(108, Math.max(...midis) + 3);
    const kMin = state.keyByMidi.get(minMidi);
    const kMax = state.keyByMidi.get(maxMidi);
    if (kMin && kMax) {
      const spanPx = Math.max(imgW * 0.25, (kMax.x + kMax.w) - kMin.x + imgW * 0.04);
      const zoomFactor = Math.min(2.2, Math.max(1.0, imgW / spanPx));
      zoomBox.style.width = `${(zoomFactor * 100).toFixed(1)}%`;
      requestAnimationFrame(() => {
        const centerFrac = ((kMin.x + kMax.x + kMax.w) / 2) / imgW;
        viewport.scrollLeft = Math.max(0, centerFrac * zoomBox.scrollWidth - viewport.clientWidth / 2);
      });
    }
  } else {
    zoomBox.style.width = "100%";
    viewport.scrollLeft = 0;
  }
}

// ---------------- Active Notes & Rendering Loop ----------------
function getCurrentlyActiveNotes() {
  if (state.learningMode === "step" || state.learningMode === "wait") {
    const st = state.filteredSteps[state.currentStepIndex];
    return st ? st.notes : [];
  }
  const notes = getFilteredNotes();
  const t = state.currentTime;
  const active = [];
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (n.start > t + 0.02) break;
    if (n.end >= t - 0.015) {
      active.push(n);
    }
  }
  // Physical string monophony: at most 1 note can vibrate on a single guitar/bass string at once
  if (state.instrument !== "piano" && active.length > 1) {
    const latestByStr = new Map();
    for (const n of active) {
      const prev = latestByStr.get(n.string);
      if (!prev || n.start >= prev.start) {
        latestByStr.set(n.string, n);
      }
    }
    return Array.from(latestByStr.values());
  }
  return active;
}

function getNextPreviewNotes() {
  if (!state.showNextPreview) return [];
  const nextIdx = state.currentStepIndex + 1;
  const st = state.filteredSteps[nextIdx];
  return st ? st.notes : [];
}

function updateKeyboardOverlay(activeNotes, nextNotes) {
  const svg = document.getElementById("keyboardOverlaySvg");
  if (!svg || !state.layout) return;

  const activeMap = new Map();
  activeNotes.forEach((n) => activeMap.set(n.midi, n));

  const nextSet = new Set(nextNotes.map((n) => n.midi));

  const rects = svg.querySelectorAll("rect[data-midi]");
  rects.forEach((r) => {
    const midi = Number(r.dataset.midi);
    const key = state.keyByMidi.get(midi);
    const note = activeMap.get(midi);
    const isHit = state.waitPressedMidis.has(midi) || state.userPressedMidis.has(midi);

    if (isHit) {
      r.setAttribute("fill", key.is_black ? "rgba(34, 197, 94, 0.92)" : "rgba(34, 197, 94, 0.65)");
    } else if (note) {
      const isLeft = note.hand === "left";
      if (key.is_black) {
        r.setAttribute("fill", isLeft ? "rgba(56, 189, 248, 0.92)" : "rgba(245, 158, 11, 0.95)");
      } else {
        r.setAttribute("fill", isLeft ? "rgba(56, 189, 248, 0.62)" : "rgba(245, 158, 11, 0.65)");
      }
    } else {
      r.setAttribute("fill", "transparent");
    }
  });

  const nextRects = svg.querySelectorAll("rect[data-next-midi]");
  nextRects.forEach((r) => {
    const midi = Number(r.dataset.nextMidi);
    if (nextSet.has(midi) && !activeMap.has(midi)) {
      r.setAttribute("stroke", "#a855f7");
      r.setAttribute("fill", "rgba(168, 85, 247, 0.22)");
    } else {
      r.setAttribute("stroke", "none");
      r.setAttribute("fill", "none");
    }
  });

  const labels = svg.querySelectorAll("text[data-label-midi]");
  labels.forEach((lbl) => {
    const midi = Number(lbl.dataset.labelMidi);
    const key = state.keyByMidi.get(midi);
    const note = activeMap.get(midi);
    const isHit = state.waitPressedMidis.has(midi) || state.userPressedMidis.has(midi);
    if (note || isHit) {
      lbl.textContent = formatNoteName(midi, false);
      lbl.setAttribute("fill", key.is_black ? "#0f172a" : "#0f172a");
    } else if (midi % 12 === 0 && !key.is_black) {
      // Subtle C-octave landmarks on images.png
      lbl.textContent = formatNoteName(midi, true);
      lbl.setAttribute("fill", "rgba(100, 116, 139, 0.65)");
    } else {
      lbl.textContent = "";
      lbl.setAttribute("fill", "transparent");
    }
  });
}

function drawFallingPianoRoll() {
  const canvas = document.getElementById("pianoRollCanvas");
  const wrapper = document.getElementById("rollWrapper");
  if (!canvas || !wrapper || !state.layout) return;

  const dpr = window.devicePixelRatio || 1;
  const cw = wrapper.clientWidth;
  const ch = wrapper.clientHeight;
  if (cw <= 0 || ch <= 0) return;

  if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
  }

  const ctx = canvas.getContext("2d");
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cw, ch);

  const imgW = state.layout.image_width;
  const scaleX = cw / imgW;

  // Draw subtle octave guide lines aligned pixel-for-pixel with images.png C-keys!
  state.layout.keys.forEach((k) => {
    if (!k.is_black && k.pitch_class === 0) {
      const gx = k.x * scaleX;
      ctx.strokeStyle = "rgba(148, 163, 184, 0.12)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, ch);
      ctx.stroke();

      ctx.fillStyle = "rgba(148, 163, 184, 0.35)";
      ctx.font = "600 10px JetBrains Mono, monospace";
      ctx.fillText(formatNoteName(k.midi, true), gx + 3, 14);
    }
  });

  // Lookahead window in seconds (scales gently so slow speeds remain crystal clear)
  const lookAheadSec = 3.2;
  const pxPerSec = ch / lookAheadSec;
  const t = state.currentTime;

  // Draw beat/second horizontal grid
  const beatStep = state.score && state.score.bpm ? (60 / state.score.bpm) : 0.5;
  const firstBeat = Math.ceil(t / beatStep) * beatStep;
  ctx.strokeStyle = "rgba(148, 163, 184, 0.06)";
  ctx.lineWidth = 1;
  for (let bt = firstBeat; bt < t + lookAheadSec; bt += beatStep) {
    const y = ch - (bt - t) * pxPerSec;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(cw, y);
    ctx.stroke();
  }

  // Draw falling notes aligned exactly with each key of images.png
  const notes = getFilteredNotes();
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (n.start > t + lookAheadSec + 0.1) break;
    if (n.end < t - 0.08) continue;

    const key = state.keyByMidi.get(n.midi);
    if (!key) continue;

    const x = key.x * scaleX + (key.is_black ? 0.5 : 1.0);
    const w = Math.max(3, key.w * scaleX - (key.is_black ? 1.0 : 2.0));
    const yBottom = ch - (n.start - t) * pxPerSec;
    const yTop = ch - (n.end - t) * pxPerSec;
    const h = Math.max(6, yBottom - yTop);

    const isActive = n.start <= t + 0.02 && n.end >= t - 0.015;
    const isLeft = n.hand === "left";

    const baseColor = isLeft
      ? (key.is_black ? "#0284c7" : "#38bdf8")
      : (key.is_black ? "#d97706" : "#fbbf24");

    ctx.save();
    if (isActive) {
      ctx.shadowColor = isLeft ? "rgba(56, 189, 248, 0.9)" : "rgba(251, 191, 36, 0.95)";
      ctx.shadowBlur = 14;
    }
    ctx.fillStyle = baseColor;
    roundRect(ctx, x, yTop, w, h, Math.min(4, w / 2));
    ctx.fill();

    // Subtle bright border on active falling note
    if (isActive) {
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1.4;
      ctx.stroke();
    }

    // Note label inside bar if wide & tall enough
    if (w >= 14 && h >= 16) {
      ctx.shadowBlur = 0;
      ctx.fillStyle = "#090d16";
      ctx.font = `700 ${Math.min(10, Math.floor(w * 0.55))}px JetBrains Mono, monospace`;
      ctx.textAlign = "center";
      ctx.fillText(formatNoteName(n.midi, false), x + w / 2, Math.min(yBottom - 3, ch - 3));
    }
    ctx.restore();
  }

  ctx.restore();
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// ============================================================================
// Guitar (6-String) & Bass (4-String) Interactive Fretboard + Live Tablature
// ============================================================================
function getOrderedTuning(inst = state.instrument) {
  const spec = getInstrumentSpec(inst);
  // "tab": string 1 (thinnest) at top; "topview": thickest string (6 or 4) at top
  return state.stringOrder === "topview"
    ? [...spec.tuning].sort((a, b) => b.string - a.string)
    : [...spec.tuning].sort((a, b) => a.string - b.string);
}

function formatFretMarkerText(note, mode = state.fretLabelMode) {
  if (mode === "notes") {
    return formatNoteName(note.midi, false);
  }
  if (mode === "fingers") {
    return String(note.finger ?? (note.fret === state.effectiveCapo ? 0 : 1));
  }
  return String(note.fret);
}

function computeFretGeometry(inst = state.instrument) {
  const spec = getInstrumentSpec(inst);
  const ordered = getOrderedTuning(inst);
  const maxFret = spec.maxFret; // 22 for guitar, 20 for bass

  const vbW = 1520;
  const vbH = inst === "bass" ? 236 : 276;
  const nutLeft = 96;
  const nutRight = 108;
  const boardRight = 1492;
  const boardTop = 32;
  const boardBottom = vbH - 26;
  const boardH = boardBottom - boardTop;

  // Musical tempered scale spacing (62% luthiery 2^(-f/12) + 38% uniform readability floor)
  const rawWidths = [];
  let sumRaw = 0;
  for (let f = 1; f <= maxFret; f++) {
    const geom = Math.pow(2, -(f - 1) / 15.5);
    const w = 0.62 * geom + 0.38 * 0.45;
    rawWidths.push(w);
    sumRaw += w;
  }

  const usableW = boardRight - nutRight;
  const fretX = [nutRight]; // fretX[0] = nut right edge; fretX[f] = wire x of fret f
  let acc = nutRight;
  for (let f = 1; f <= maxFret; f++) {
    acc += (rawWidths[f - 1] / sumRaw) * usableW;
    fretX.push(acc);
  }

  const padY = inst === "bass" ? 26 : 21;
  const stringY = new Map();
  const nStr = ordered.length;
  ordered.forEach((st, idx) => {
    const y = nStr === 1
      ? (boardTop + boardBottom) / 2
      : boardTop + padY + (idx / (nStr - 1)) * (boardH - 2 * padY);
    stringY.set(st.string, y);
  });

  return {
    inst,
    maxFret,
    ordered,
    vbW,
    vbH,
    nutLeft,
    nutRight,
    boardRight,
    boardTop,
    boardBottom,
    boardH,
    fretX,
    stringY,
    openCenterX: 72,
  };
}

function buildFretboardSVG(force = false) {
  const svg = document.getElementById("fretboardSvg");
  if (!svg || state.instrument === "piano") return;

  const cap = state.instrument === "guitar" ? state.effectiveCapo : 0;
  const key = `${state.instrument}:${state.stringOrder}:${state.notation}:${cap}`;
  if (!force && state._builtFretboardKey === key && state.fretGeometry) return;
  state._builtFretboardKey = key;

  const g = computeFretGeometry(state.instrument);
  state.fretGeometry = g;
  const NS = "http://www.w3.org/2000/svg";
  svg.setAttribute("viewBox", `0 0 ${g.vbW} ${g.vbH}`);
  svg.innerHTML = "";

  const mk = (tag, attrs = {}) => {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  };

  // ---- Gradients & Studio Wood/Metal Definitions ----
  const defs = mk("defs");

  const woodGrad = mk("linearGradient", { id: "fbWoodGrad", x1: "0", y1: "0", x2: "0", y2: "1" });
  if (g.inst === "bass") {
    // Rich dark Macassar Ebony bass fingerboard
    woodGrad.appendChild(mk("stop", { offset: "0%", "stop-color": "#262026" }));
    woodGrad.appendChild(mk("stop", { offset: "45%", "stop-color": "#18141a" }));
    woodGrad.appendChild(mk("stop", { offset: "100%", "stop-color": "#231d23" }));
  } else {
    // Warm Indian Rosewood guitar fingerboard
    woodGrad.appendChild(mk("stop", { offset: "0%", "stop-color": "#3b2316" }));
    woodGrad.appendChild(mk("stop", { offset: "50%", "stop-color": "#28160d" }));
    woodGrad.appendChild(mk("stop", { offset: "100%", "stop-color": "#351e13" }));
  }
  defs.appendChild(woodGrad);

  const fretWireGrad = mk("linearGradient", { id: "fbFretWire", x1: "0", y1: "0", x2: "1", y2: "0" });
  fretWireGrad.appendChild(mk("stop", { offset: "0%", "stop-color": "#64748b" }));
  fretWireGrad.appendChild(mk("stop", { offset: "45%", "stop-color": "#f8fafc" }));
  fretWireGrad.appendChild(mk("stop", { offset: "100%", "stop-color": "#334155" }));
  defs.appendChild(fretWireGrad);

  const pearlGrad = mk("radialGradient", { id: "fbPearlInlay", cx: "38%", cy: "35%", r: "65%" });
  pearlGrad.appendChild(mk("stop", { offset: "0%", "stop-color": "#f8fafc", "stop-opacity": "0.92" }));
  pearlGrad.appendChild(mk("stop", { offset: "55%", "stop-color": "#cbd5e1", "stop-opacity": "0.78" }));
  pearlGrad.appendChild(mk("stop", { offset: "100%", "stop-color": "#94a3b8", "stop-opacity": "0.55" }));
  defs.appendChild(pearlGrad);

  const nutGrad = mk("linearGradient", { id: "fbBoneNut", x1: "0", y1: "0", x2: "1", y2: "0" });
  nutGrad.appendChild(mk("stop", { offset: "0%", "stop-color": "#d6d3d1" }));
  nutGrad.appendChild(mk("stop", { offset: "50%", "stop-color": "#fafaf9" }));
  nutGrad.appendChild(mk("stop", { offset: "100%", "stop-color": "#a8a29e" }));
  defs.appendChild(nutGrad);

  svg.appendChild(defs);

  // ---- Headstock / Nut Left Margin Backing ----
  svg.appendChild(
    mk("rect", {
      x: 4,
      y: g.boardTop - 2,
      width: g.nutLeft - 4,
      height: g.boardH + 4,
      rx: 8,
      fill: "#0f1623",
      stroke: "rgba(148, 163, 184, 0.22)",
      "stroke-width": 1,
    })
  );

  // ---- Fingerboard Wood Body + Cream Binding ----
  svg.appendChild(
    mk("rect", {
      x: g.nutLeft,
      y: g.boardTop - 3,
      width: g.boardRight - g.nutLeft + 10,
      height: g.boardH + 6,
      rx: 5,
      fill: "#b48a64",
      opacity: "0.55",
    })
  );
  svg.appendChild(
    mk("rect", {
      x: g.nutRight,
      y: g.boardTop,
      width: g.boardRight - g.nutRight + 8,
      height: g.boardH,
      rx: 3,
      fill: "url(#fbWoodGrad)",
    })
  );

  // Subtle woodgrain pores across the fingerboard
  const grainGroup = mk("g", { opacity: "0.14" });
  for (let i = 0; i < 16; i++) {
    const gy = g.boardTop + 6 + ((g.boardH - 12) * i) / 15;
    grainGroup.appendChild(
      mk("line", {
        x1: g.nutRight,
        y1: gy,
        x2: g.boardRight,
        y2: gy + (i % 2 === 0 ? 1.5 : -1.5),
        stroke: i % 3 === 0 ? "#090504" : "#6b442a",
        "stroke-width": i % 2 === 0 ? 1.3 : 0.8,
      })
    );
  }
  svg.appendChild(grainGroup);

  // Dimmed behind-capo overlay when virtual capo > 0
  if (cap > 0 && cap <= g.maxFret) {
    svg.appendChild(
      mk("rect", {
        x: g.nutRight,
        y: g.boardTop,
        width: g.fretX[cap] - g.nutRight,
        height: g.boardH,
        fill: "rgba(7, 10, 18, 0.52)",
      })
    );
  }

  // ---- Active Hand Position Zone Layer (updated dynamically at 60fps) ----
  const handZoneGroup = mk("g", { id: "svgHandPositionZone" });
  svg.appendChild(handZoneGroup);

  // ---- Mother-of-Pearl Fret Inlays & Edge Fret Numbers ----
  const singleInlays = new Set([3, 5, 7, 9, 15, 17, 19, 21]);
  const midY = (g.boardTop + g.boardBottom) / 2;
  const inlayR = g.inst === "bass" ? 7.2 : 6.8;

  // Fret 0 label
  const lbl0 = mk("text", {
    x: g.openCenterX,
    y: g.boardTop - 10,
    fill: "#94a3b8",
    "font-size": 11,
    "font-weight": 700,
    "font-family": "JetBrains Mono, monospace",
    "text-anchor": "middle",
  });
  lbl0.textContent = "0";
  svg.appendChild(lbl0);

  for (let f = 1; f <= g.maxFret; f++) {
    const cx = (g.fretX[f - 1] + g.fretX[f]) / 2;
    const isMark = singleInlays.has(f) || f === 12;

    if (singleInlays.has(f)) {
      svg.appendChild(mk("circle", { cx, cy: midY, r: inlayR, fill: "url(#fbPearlInlay)" }));
    } else if (f === 12) {
      const spread = g.boardH * 0.25;
      svg.appendChild(mk("circle", { cx, cy: midY - spread, r: inlayR, fill: "url(#fbPearlInlay)" }));
      svg.appendChild(mk("circle", { cx, cy: midY + spread, r: inlayR, fill: "url(#fbPearlInlay)" }));
    }

    // Top & bottom fret numbers
    const numTop = mk("text", {
      x: cx,
      y: g.boardTop - 10,
      fill: isMark ? "#fcd34d" : "#64748b",
      "font-size": isMark ? 11.5 : 10.5,
      "font-weight": isMark ? 700 : 600,
      "font-family": "JetBrains Mono, monospace",
      "text-anchor": "middle",
    });
    numTop.textContent = String(f);
    svg.appendChild(numTop);

    if (isMark) {
      const romBot = mk("text", {
        x: cx,
        y: g.boardBottom + 18,
        fill: "rgba(252, 211, 77, 0.72)",
        "font-size": 10,
        "font-weight": 700,
        "font-family": "JetBrains Mono, monospace",
        "text-anchor": "middle",
      });
      romBot.textContent = ROMAN_FRETS[f] || String(f);
      svg.appendChild(romBot);
    }
  }

  // ---- Bone Nut (Fret 0) & 3D Nickel-Silver Fret Wires ----
  svg.appendChild(
    mk("rect", {
      x: g.nutLeft,
      y: g.boardTop - 1,
      width: g.nutRight - g.nutLeft,
      height: g.boardH + 2,
      rx: 2,
      fill: "url(#fbBoneNut)",
    })
  );

  for (let f = 1; f <= g.maxFret; f++) {
    const wx = g.fretX[f];
    // Subtle dark shadow immediately right of fret wire
    svg.appendChild(
      mk("line", {
        x1: wx + 1.8,
        y1: g.boardTop,
        x2: wx + 1.8,
        y2: g.boardBottom,
        stroke: "rgba(0, 0, 0, 0.55)",
        "stroke-width": 1.6,
      })
    );
    svg.appendChild(
      mk("rect", {
        x: wx - 1.5,
        y: g.boardTop,
        width: 3.0,
        height: g.boardH,
        rx: 1.2,
        fill: "url(#fbFretWire)",
      })
    );
  }

  // ---- String Tuning Labels + Multi-Gauge Vibrating Strings ----
  const stringsShadowGroup = mk("g", { id: "svgStringShadows" });
  const stringsGroup = mk("g", { id: "svgStringsLayer" });

  g.ordered.forEach((st) => {
    const y = g.stringY.get(st.string);
    const noteLbl = formatNoteName(st.midi + cap, true);

    // Left string badge: "1 e" / "6 E" + tuned pitch
    const sText = mk("text", {
      x: 28,
      y: y + 4,
      fill: "#e2e8f0",
      "font-size": 12,
      "font-weight": 700,
      "font-family": "JetBrains Mono, monospace",
      "text-anchor": "middle",
    });
    sText.textContent = `${st.string}·${noteLbl}`;
    svg.appendChild(sText);

    // Drop shadow beneath string on fingerboard wood
    stringsShadowGroup.appendChild(
      mk("path", {
        id: `fbStringShadow-${st.string}`,
        d: `M ${g.nutLeft} ${y + 2.6} L ${g.boardRight + 8} ${y + 2.6}`,
        stroke: "rgba(0, 0, 0, 0.58)",
        "stroke-width": st.gauge + 0.6,
        fill: "none",
      })
    );

    // Main metallic string path
    const baseColor = st.wound
      ? (g.inst === "bass" ? "#cbd5e1" : "#e2c799")
      : "#f1f5f9";
    stringsGroup.appendChild(
      mk("path", {
        id: `fbStringPath-${st.string}`,
        d: `M ${g.nutLeft} ${y} L ${g.boardRight + 8} ${y}`,
        stroke: baseColor,
        "stroke-width": st.gauge,
        "stroke-linecap": "round",
        fill: "none",
      })
    );

    // Subtle specular highlight / wound texture line
    stringsGroup.appendChild(
      mk("path", {
        id: `fbStringSheen-${st.string}`,
        d: `M ${g.nutLeft} ${y - 0.45} L ${g.boardRight + 8} ${y - 0.45}`,
        stroke: st.wound ? "rgba(15, 23, 42, 0.42)" : "rgba(255, 255, 255, 0.65)",
        "stroke-width": Math.max(0.7, st.gauge * 0.42),
        ...(st.wound ? { "stroke-dasharray": "1.6 1.6" } : {}),
        fill: "none",
        "pointer-events": "none",
      })
    );
  });

  svg.appendChild(stringsShadowGroup);
  svg.appendChild(stringsGroup);

  // ---- Visual Capo Clamp Bar (if effectiveCapo > 0 on Guitar) ----
  if (cap > 0 && cap <= g.maxFret) {
    const cx = (g.fretX[cap - 1] + g.fretX[cap]) / 2 + (g.fretX[cap] - g.fretX[cap - 1]) * 0.14;
    const capoGrp = mk("g", { id: "svgCapoClamp" });
    capoGrp.appendChild(
      mk("rect", {
        x: cx - 6,
        y: g.boardTop - 7,
        width: 12,
        height: g.boardH + 14,
        rx: 5,
        fill: "#1e293b",
        stroke: "#f59e0b",
        "stroke-width": 1.8,
      })
    );
    capoGrp.appendChild(
      mk("rect", {
        x: cx - 2.5,
        y: g.boardTop - 4,
        width: 5,
        height: g.boardH + 8,
        rx: 2,
        fill: "#fbbf24",
        opacity: "0.75",
      })
    );
    svg.appendChild(capoGrp);
  }

  // ---- Dynamic Note & Chord Overlay Layers ----
  svg.appendChild(mk("g", { id: "svgNextFretMarkers" }));
  svg.appendChild(mk("g", { id: "svgBarreOverlay" }));
  svg.appendChild(mk("g", { id: "svgNutMarkers" }));
  svg.appendChild(mk("g", { id: "svgActiveFretMarkers" }));

  // ---- Interactive Click / Pluck Hit Cells (all strings × frets 0..maxFret) ----
  const hitGroup = mk("g", { id: "svgFretHitCells" });
  const rowHalfH = (g.boardH / Math.max(1, g.ordered.length)) * 0.48;

  g.ordered.forEach((st) => {
    const y = g.stringY.get(st.string);
    for (let f = 0; f <= g.maxFret; f++) {
      const x0 = f === 0 ? 52 : g.fretX[f - 1];
      const x1 = f === 0 ? g.nutRight : g.fretX[f];
      const cell = mk("rect", {
        x: x0,
        y: y - rowHalfH,
        width: Math.max(12, x1 - x0),
        height: rowHalfH * 2,
        rx: 4,
        "data-string": st.string,
        "data-fret": f,
        class: "fret-hit-cell",
      });
      cell.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        handleUserFretPress(st.string, f);
      });
      hitGroup.appendChild(cell);
    }
  });
  svg.appendChild(hitGroup);
}

function applyFretboardZoom() {
  const inner = document.getElementById("fretboardZoomInner");
  const viewport = document.getElementById("fretboardViewport");
  if (!inner || !viewport || state.instrument === "piano") return;

  if (state.neckZoom === "active") {
    inner.style.width = "168%";
    requestAnimationFrame(() => {
      const g = state.fretGeometry;
      if (!g) return;
      const notes = getCurrentlyActiveNotes();
      const fretted = notes.filter((n) => n.fret > 0).map((n) => n.fret);
      const targetFret = fretted.length
        ? (Math.min(...fretted) + Math.max(...fretted)) / 2
        : Math.max(2, state.effectiveCapo + 2);
      const fIdx = Math.max(0, Math.min(g.maxFret, Math.round(targetFret)));
      const frac = g.fretX[fIdx] / g.vbW;
      viewport.scrollLeft = Math.max(0, frac * inner.scrollWidth - viewport.clientWidth * 0.45);
    });
  } else {
    inner.style.width = "100%";
    viewport.scrollLeft = 0;
  }
}

function getFretMarkerX(g, fret, cap) {
  if (fret <= cap) {
    return cap === 0 ? g.openCenterX : (g.fretX[cap - 1] + g.fretX[cap]) / 2;
  }
  return (g.fretX[fret - 1] + g.fretX[fret]) / 2;
}

function updateFretboardOverlay(activeNotes, nextNotes, nowMs) {
  if (state.instrument === "piano") return;
  if (!state.fretGeometry || state.fretGeometry.inst !== state.instrument) {
    buildFretboardSVG(true);
  }
  const g = state.fretGeometry;
  const svg = document.getElementById("fretboardSvg");
  if (!g || !svg) return;

  const NS = "http://www.w3.org/2000/svg";
  const cap = g.inst === "guitar" ? state.effectiveCapo : 0;

  const mk = (tag, attrs = {}) => {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  };

  // Clean expired user plucks (> 520 ms)
  for (const [sNum, info] of state.userPluckedStrings.entries()) {
    if (nowMs - info.timeMs > 520) {
      state.userPluckedStrings.delete(sNum);
    }
  }

  // Map active notes by string
  const activeByString = new Map();
  activeNotes.forEach((n) => {
    if (n.string != null) activeByString.set(n.string, n);
  });

  // 1. Update Physical Standing-Wave String Vibration
  g.ordered.forEach((st) => {
    const y = g.stringY.get(st.string);
    const pathEl = document.getElementById(`fbStringPath-${st.string}`);
    const sheenEl = document.getElementById(`fbStringSheen-${st.string}`);
    const shadowEl = document.getElementById(`fbStringShadow-${st.string}`);
    if (!pathEl) return;

    const note = activeByString.get(st.string);
    const userPluck = state.userPluckedStrings.get(st.string);

    let vibAmp = 0;
    let anchorFret = cap;
    let glowColor = null;

    if (userPluck) {
      const age = (nowMs - userPluck.timeMs) / 520;
      vibAmp = (1 - age) * (g.inst === "bass" ? 3.8 : 3.0);
      anchorFret = userPluck.fret;
      glowColor = "#22c55e";
    } else if (note) {
      anchorFret = note.fret;
      if (state.isPlaying || state.autoStepEnabled) {
        const elapsed = Math.max(0, state.currentTime - note.start);
        const decay = Math.exp(-elapsed * 2.4);
        vibAmp = Math.max(0.75, decay * (g.inst === "bass" ? 3.6 : 2.8));
      } else {
        vibAmp = 0.9;
      }
      const fc = FINGER_COLORS[note.finger] || FINGER_COLORS[1];
      glowColor = fc.fill;
    }

    const xEnd = g.boardRight + 8;
    if (vibAmp > 0.15) {
      const xAnchor = anchorFret <= 0 ? g.nutRight : g.fretX[Math.min(g.maxFret, anchorFret)];
      const osc = Math.sin(nowMs * 0.062 + st.string * 1.9) * vibAmp;
      const midX = (xAnchor + xEnd) / 2;
      const dMain = `M ${g.nutLeft} ${y} L ${xAnchor} ${y} Q ${midX} ${(y + osc * 1.75).toFixed(2)} ${xEnd} ${y}`;
      pathEl.setAttribute("d", dMain);
      pathEl.setAttribute("stroke", glowColor || "#f8fafc");
      if (sheenEl) {
        sheenEl.setAttribute(
          "d",
          `M ${g.nutLeft} ${y - 0.45} L ${xAnchor} ${y - 0.45} Q ${midX} ${(y - 0.45 + osc * 1.75).toFixed(2)} ${xEnd} ${y - 0.45}`
        );
      }
      if (shadowEl) {
        shadowEl.setAttribute(
          "d",
          `M ${g.nutLeft} ${y + 2.6} L ${xAnchor} ${y + 2.6} Q ${midX} ${(y + 2.6 + osc * 1.2).toFixed(2)} ${xEnd} ${y + 2.6}`
        );
      }
    } else {
      const baseColor = st.wound ? (g.inst === "bass" ? "#cbd5e1" : "#e2c799") : "#f1f5f9";
      pathEl.setAttribute("d", `M ${g.nutLeft} ${y} L ${xEnd} ${y}`);
      pathEl.setAttribute("stroke", baseColor);
      if (sheenEl) sheenEl.setAttribute("d", `M ${g.nutLeft} ${y - 0.45} L ${xEnd} ${y - 0.45}`);
      if (shadowEl) shadowEl.setAttribute("d", `M ${g.nutLeft} ${y + 2.6} L ${xEnd} ${y + 2.6}`);
    }
  });

  // 2. Highlight Active Left-Hand Position Zone (e.g. II–V лад)
  const zoneGroup = document.getElementById("svgHandPositionZone");
  if (zoneGroup) {
    zoneGroup.innerHTML = "";
    const fretted = activeNotes.filter((n) => n.fret > cap).map((n) => n.fret);
    if (fretted.length) {
      const boxStart = Math.max(cap + 1, Math.min(...fretted));
      const boxEnd = Math.min(g.maxFret, Math.max(Math.max(...fretted), boxStart + 3));
      const zx0 = g.fretX[boxStart - 1];
      const zx1 = g.fretX[boxEnd];
      zoneGroup.appendChild(
        mk("rect", {
          x: zx0,
          y: g.boardTop + 1,
          width: Math.max(10, zx1 - zx0),
          height: g.boardH - 2,
          fill: "rgba(56, 189, 248, 0.08)",
          stroke: "rgba(56, 189, 248, 0.32)",
          "stroke-width": 1.2,
          "stroke-dasharray": "4 3",
          rx: 4,
        })
      );
    }
  }

  // 3. Next-Step Ghost Preview Markers
  const nextGroup = document.getElementById("svgNextFretMarkers");
  if (nextGroup) {
    nextGroup.innerHTML = "";
    nextNotes.forEach((nn) => {
      if (nn.string == null || nn.fret == null) return;
      const curSame = activeByString.get(nn.string);
      if (curSame && curSame.fret === nn.fret) return;
      const cx = getFretMarkerX(g, nn.fret, cap);
      const cy = g.stringY.get(nn.string);
      if (cy == null) return;

      nextGroup.appendChild(
        mk("circle", {
          cx,
          cy,
          r: 12.5,
          fill: "rgba(168, 85, 247, 0.20)",
          stroke: "#c084fc",
          "stroke-width": 1.8,
          "stroke-dasharray": "3.2 2.2",
        })
      );
      const txt = mk("text", {
        x: cx,
        y: cy + 3.8,
        fill: "#e9d5ff",
        "font-size": 10.5,
        "font-weight": 700,
        "font-family": "JetBrains Mono, monospace",
        "text-anchor": "middle",
      });
      txt.textContent = formatFretMarkerText(nn);
      nextGroup.appendChild(txt);
    });
  }

  // 4. Visual Barre Pill across Barred Strings
  const barreGroup = document.getElementById("svgBarreOverlay");
  if (barreGroup) {
    barreGroup.innerHTML = "";
    const barreNotes = activeNotes.filter((n) => n.barre_fret != null && n.fret === n.barre_fret);
    if (barreNotes.length >= 2) {
      const bf = barreNotes[0].barre_fret;
      const bx = getFretMarkerX(g, bf, cap);
      const ys = barreNotes.map((n) => g.stringY.get(n.string)).filter((v) => v != null);
      if (ys.length >= 2) {
        const yMin = Math.min(...ys);
        const yMax = Math.max(...ys);
        barreGroup.appendChild(
          mk("rect", {
            x: bx - 10,
            y: yMin - 13,
            width: 20,
            height: yMax - yMin + 26,
            rx: 10,
            fill: "rgba(56, 189, 248, 0.34)",
            stroke: "#7dd3fc",
            "stroke-width": 2,
          })
        );
      }
    }
  }

  // 5. Nut Open (0) & Muted (✕) String Indicators
  const nutGroup = document.getElementById("svgNutMarkers");
  if (nutGroup) {
    nutGroup.innerHTML = "";
    const showMuted = g.inst === "guitar" && activeNotes.length >= 3;
    g.ordered.forEach((st) => {
      const cy = g.stringY.get(st.string);
      const n = activeByString.get(st.string);
      if (n && n.fret === cap) {
        // Explicit glowing Open-String indicator at nut/capo
        const ox = getFretMarkerX(g, cap, cap);
        const isHit = state.waitPressedMidis.has(n.midi) || state.userPressedMidis.has(n.midi);
        nutGroup.appendChild(
          mk("circle", {
            cx: ox,
            cy,
            r: 12.5,
            fill: isHit ? "#22c55e" : "rgba(20, 184, 166, 0.25)",
            stroke: isHit ? "#dcfce7" : "#2dd4bf",
            "stroke-width": 2.4,
          })
        );
        const tEl = mk("text", {
          x: ox,
          y: cy + 4,
          fill: isHit ? "#052e16" : "#99f6e4",
          "font-size": 11,
          "font-weight": 800,
          "font-family": "JetBrains Mono, monospace",
          "text-anchor": "middle",
        });
        tEl.textContent = state.fretLabelMode === "notes" ? formatNoteName(n.midi, false) : "0";
        nutGroup.appendChild(tEl);
      } else if (showMuted && !n) {
        // Muted string ✕ symbol during multi-string chords
        const mx = g.openCenterX;
        const xTxt = mk("text", {
          x: mx,
          y: cy + 4.5,
          fill: "rgba(248, 113, 113, 0.82)",
          "font-size": 13,
          "font-weight": 800,
          "font-family": "Inter, sans-serif",
          "text-anchor": "middle",
        });
        xTxt.textContent = "✕";
        nutGroup.appendChild(xTxt);
      }
    });
  }

  // 6. Active Fretted Note Markers + User-Clicked Pluck Feedback
  const activeGroup = document.getElementById("svgActiveFretMarkers");
  if (activeGroup) {
    activeGroup.innerHTML = "";

    activeNotes.forEach((n) => {
      if (n.string == null || n.fret == null || n.fret <= cap) return;
      const cx = getFretMarkerX(g, n.fret, cap);
      const cy = g.stringY.get(n.string);
      if (cy == null) return;

      const isHit = state.waitPressedMidis.has(n.midi) || state.userPressedMidis.has(n.midi);
      const fc = FINGER_COLORS[n.finger] || FINGER_COLORS[1];

      // Outer halo
      activeGroup.appendChild(
        mk("circle", {
          cx,
          cy,
          r: 16.5,
          fill: isHit ? "rgba(34, 197, 94, 0.28)" : fc.glow.replace("0.85", "0.24").replace("0.88", "0.24"),
        })
      );
      // Main dot
      activeGroup.appendChild(
        mk("circle", {
          cx,
          cy,
          r: 13.2,
          fill: isHit ? "#22c55e" : fc.fill,
          stroke: "#ffffff",
          "stroke-width": 1.8,
        })
      );
      const lbl = mk("text", {
        x: cx,
        y: cy + 4.2,
        fill: isHit ? "#052e16" : fc.text,
        "font-size": 11.5,
        "font-weight": 800,
        "font-family": "JetBrains Mono, monospace",
        "text-anchor": "middle",
      });
      lbl.textContent = formatFretMarkerText(n);
      activeGroup.appendChild(lbl);
    });

    // Draw interactive feedback marker if user clicked an arbitrary fret not in activeNotes
    for (const [sNum, info] of state.userPluckedStrings.entries()) {
      const alreadyDrawn = activeNotes.some((n) => n.string === sNum && n.fret === info.fret);
      if (alreadyDrawn) continue;
      const cx = getFretMarkerX(g, info.fret, cap);
      const cy = g.stringY.get(sNum);
      if (cy == null) continue;
      activeGroup.appendChild(
        mk("circle", {
          cx,
          cy,
          r: 13,
          fill: "#22c55e",
          stroke: "#dcfce7",
          "stroke-width": 2,
        })
      );
      const lbl = mk("text", {
        x: cx,
        y: cy + 4.2,
        fill: "#052e16",
        "font-size": 11,
        "font-weight": 800,
        "font-family": "JetBrains Mono, monospace",
        "text-anchor": "middle",
      });
      lbl.textContent = formatNoteName(info.midi, false);
      activeGroup.appendChild(lbl);
    }
  }
}

// ---------------- 60 FPS Live Horizontal Scrolling Tablature Canvas ----------------
function drawScrollingTablature() {
  if (state.instrument === "piano") return;
  const canvas = document.getElementById("tablatureCanvas");
  const wrapper = document.getElementById("tabRollWrapper");
  if (!canvas || !wrapper) return;

  const dpr = window.devicePixelRatio || 1;
  const cw = wrapper.clientWidth;
  const ch = wrapper.clientHeight;
  if (cw <= 0 || ch <= 0) return;

  if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
  }

  const ctx = canvas.getContext("2d");
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cw, ch);

  const ordered = getOrderedTuning(state.instrument);
  const nStr = ordered.length;
  const hitX = 112;
  const topPad = 36;
  const bottomPad = 20;
  const staffH = Math.max(60, ch - topPad - bottomPad);
  const cap = state.instrument === "guitar" ? state.effectiveCapo : 0;

  const stringY = new Map();
  ordered.forEach((st, idx) => {
    const y = topPad + (nStr === 1 ? staffH / 2 : (idx / (nStr - 1)) * staffH);
    stringY.set(st.string, y);
  });

  const lookAheadSec = 3.8;
  const lookBehindSec = 0.35;
  const pxPerSec = (cw - hitX - 16) / lookAheadSec;
  const t = state.currentTime;

  // 1. Beat & Measure Vertical Grid by BPM
  const anyScore = state.score || state.scores.piano || state.scores.guitar || state.scores.bass;
  const bpm = (anyScore && anyScore.bpm) ? anyScore.bpm : 100;
  const beatSec = 60 / bpm;
  const firstBeatIdx = Math.max(0, Math.floor((t - lookBehindSec) / beatSec));
  const maxTime = t + lookAheadSec + 0.15;

  for (let bIdx = firstBeatIdx; bIdx * beatSec <= maxTime; bIdx++) {
    const bt = bIdx * beatSec;
    const x = hitX + (bt - t) * pxPerSec;
    if (x < 68 || x > cw) continue;
    const isBar = bIdx % 4 === 0;
    ctx.strokeStyle = isBar ? "rgba(148, 163, 184, 0.26)" : "rgba(148, 163, 184, 0.08)";
    ctx.lineWidth = isBar ? 1.4 : 1;
    ctx.beginPath();
    ctx.moveTo(x, topPad - 8);
    ctx.lineTo(x, topPad + staffH + 6);
    ctx.stroke();

    if (isBar) {
      const barNum = Math.floor(bIdx / 4) + 1;
      ctx.fillStyle = "rgba(148, 163, 184, 0.55)";
      ctx.font = "600 10px JetBrains Mono, monospace";
      ctx.textAlign = "left";
      ctx.fillText(`Т.${barNum}`, x + 4, 15);
    }
  }

  // 2. Horizontal Tablature String Lines
  ordered.forEach((st) => {
    const y = stringY.get(st.string);
    ctx.strokeStyle = "rgba(148, 163, 184, 0.22)";
    ctx.lineWidth = st.wound ? 1.35 : 1.0;
    ctx.beginPath();
    ctx.moveTo(68, y);
    ctx.lineTo(cw, y);
    ctx.stroke();
  });

  // 3. Chord Headers & Vertical Simultaneous Chord Connectors
  const steps = state.filteredSteps;
  let lastChordLabel = "";
  let lastChordX = -999;
  for (let sIdx = 0; sIdx < steps.length; sIdx++) {
    const stp = steps[sIdx];
    if (stp.time > maxTime) break;
    if (stp.end < t - lookBehindSec) continue;

    const sx = hitX + (stp.time - t) * pxPerSec;
    if (stp.notes.length >= 2 && sx >= 68 && sx <= cw) {
      const ys = stp.notes.map((n) => stringY.get(n.string)).filter((v) => v != null);
      if (ys.length >= 2) {
        ctx.strokeStyle = "rgba(251, 191, 36, 0.28)";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(sx, Math.min(...ys));
        ctx.lineTo(sx, Math.max(...ys));
        ctx.stroke();
      }
    }

    if ((stp.notes.length >= 2 || state.instrument === "bass") && stp.chord && stp.chord !== "—") {
      const cx = Math.max(hitX + 4, sx);
      if (cx >= hitX && cx <= cw - 30 && (stp.chord !== lastChordLabel || cx - lastChordX > 85)) {
        if (cx - lastChordX > 42) {
          ctx.fillStyle = "#fcd34d";
          ctx.font = "700 11.5px Inter, sans-serif";
          ctx.textAlign = "left";
          ctx.fillText(stp.chord, cx - 4, 24);
          lastChordLabel = stp.chord;
          lastChordX = cx;
        }
      }
    }
  }

  // 4. Sustain Capsules, Legato Arcs / Slide Lines & Crisp Fret Badges
  const notes = getFilteredNotes();
  const prevNoteByString = new Map();

  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (n.start > maxTime) break;
    const prevSameStr = prevNoteByString.get(n.string);
    prevNoteByString.set(n.string, n);

    if (n.end < t - lookBehindSec) continue;
    const y = stringY.get(n.string);
    if (y == null) continue;

    const x0 = hitX + (n.start - t) * pxPerSec;
    const x1 = hitX + (n.end - t) * pxPerSec;
    const isActive = n.start <= t + 0.02 && n.end >= t - 0.015;
    const fc = FINGER_COLORS[n.finger] || FINGER_COLORS[1];

    // Legato arc (hammer / pull) or diagonal slide line from previous note on same string
    if (prevSameStr && (n.technique === "hammer" || n.technique === "pull" || n.technique === "slide")) {
      const px0 = hitX + (prevSameStr.start - t) * pxPerSec;
      if (px0 >= 50 && x0 - px0 <= 190 && x0 > px0 + 10) {
        ctx.save();
        ctx.strokeStyle = "rgba(192, 132, 252, 0.85)";
        ctx.lineWidth = 1.6;
        if (n.technique === "slide") {
          ctx.beginPath();
          ctx.moveTo(px0 + 11, y + 3);
          ctx.lineTo(x0 - 11, y - 3);
          ctx.stroke();
        } else {
          ctx.beginPath();
          ctx.moveTo(px0 + 8, y - 9);
          ctx.quadraticCurveTo((px0 + x0) / 2, y - 20, x0 - 8, y - 9);
          ctx.stroke();
          ctx.fillStyle = "#e9d5ff";
          ctx.font = "700 9.5px JetBrains Mono, monospace";
          ctx.textAlign = "center";
          ctx.fillText(n.technique === "hammer" ? "h" : "p", (px0 + x0) / 2, y - 16);
        }
        ctx.restore();
      }
    }

    // Sustain tail bar
    const barLeft = Math.max(68, x0);
    const barRight = Math.min(cw, Math.max(barLeft + 6, x1));
    if (barRight > barLeft) {
      ctx.save();
      ctx.fillStyle = isActive ? fc.fill : "rgba(56, 189, 248, 0.28)";
      ctx.globalAlpha = isActive ? 0.45 : 0.65;
      roundRect(ctx, barLeft, y - 4.5, barRight - barLeft, 9, 4.5);
      ctx.fill();
      ctx.restore();
    }

    // Note head badge (pins smoothly onto hitX while note is actively ringing!)
    const headX = isActive ? Math.max(hitX, x0) : x0;
    if (headX >= 68 && headX <= cw + 14) {
      const txt = formatFretMarkerText(n);
      const pillW = Math.max(20, txt.length * 7.5 + 10);
      const pillH = 18;

      ctx.save();
      if (isActive) {
        ctx.shadowColor = fc.glow;
        ctx.shadowBlur = 12;
      }
      ctx.fillStyle = isActive ? fc.fill : "#162235";
      roundRect(ctx, headX - pillW / 2, y - pillH / 2, pillW, pillH, 6);
      ctx.fill();

      ctx.strokeStyle = isActive ? "#ffffff" : fc.fill;
      ctx.lineWidth = isActive ? 1.7 : 1.25;
      ctx.stroke();

      ctx.shadowBlur = 0;
      ctx.fillStyle = isActive ? fc.text : "#f1f5f9";
      ctx.font = "800 11px JetBrains Mono, monospace";
      ctx.textAlign = "center";
      ctx.fillText(txt, headX, y + 3.8);
      ctx.restore();
    }
  }

  // 5. Left String Header Rail & Neon Vertical Hit-Line
  ctx.fillStyle = "rgba(9, 13, 23, 0.94)";
  ctx.fillRect(0, 0, 68, ch);
  ctx.strokeStyle = "rgba(148, 163, 184, 0.2)";
  ctx.beginPath();
  ctx.moveTo(68, 0);
  ctx.lineTo(68, ch);
  ctx.stroke();

  ctx.fillStyle = "#94a3b8";
  ctx.font = "700 10px Inter, sans-serif";
  ctx.textAlign = "center";
  ctx.fillText(cap > 0 ? `КАПО ${cap}` : "ТАБ", 34, 18);

  ordered.forEach((st) => {
    const y = stringY.get(st.string);
    const tuned = formatNoteName(st.midi + cap, false);
    ctx.fillStyle = "#e2e8f0";
    ctx.font = "700 11px JetBrains Mono, monospace";
    ctx.textAlign = "center";
    ctx.fillText(`${st.string}:${tuned}`, 34, y + 3.8);
  });

  // Hit-Line ("Сейчас играется")
  ctx.save();
  ctx.strokeStyle = "#38bdf8";
  ctx.shadowColor = "rgba(56, 189, 248, 0.85)";
  ctx.shadowBlur = 10;
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.moveTo(hitX, topPad - 12);
  ctx.lineTo(hitX, topPad + staffH + 10);
  ctx.stroke();

  ctx.fillStyle = "#38bdf8";
  ctx.beginPath();
  ctx.moveTo(hitX - 5, topPad - 14);
  ctx.lineTo(hitX + 5, topPad - 14);
  ctx.lineTo(hitX, topPad - 6);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  ctx.restore();
}

// ---------------- Classic 6x5 SVG Guitar Chord Diagram ----------------
function renderGuitarChordDiagram(activeNotes) {
  const svg = document.getElementById("guitarChordDiagramSvg");
  if (!svg) return;
  const NS = "http://www.w3.org/2000/svg";
  svg.innerHTML = "";

  const cap = state.effectiveCapo;
  const x0 = 24, y0 = 24;
  const colW = 14.5; // 6 strings -> 5 intervals = 72.5px
  const rowH = 16;   // 5 frets = 80px
  const gridW = colW * 5;
  const gridH = rowH * 5;

  const mk = (tag, attrs = {}) => {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  };

  const byStr = new Map();
  activeNotes.forEach((n) => {
    if (n.string >= 1 && n.string <= 6) byStr.set(n.string, n);
  });

  const fretted = activeNotes.filter((n) => n.fret > cap).map((n) => n.fret);
  const maxRel = fretted.length ? Math.max(...fretted) - cap : 0;
  const minFret = fretted.length ? Math.min(...fretted) : cap + 1;
  const baseFret = maxRel <= 5 ? cap + 1 : minFret;
  const atNut = baseFret === cap + 1;

  // Grid lines: 6 vertical strings (left = 6th string E2, right = 1st string E4)
  for (let i = 0; i < 6; i++) {
    const sx = x0 + i * colW;
    svg.appendChild(
      mk("line", {
        x1: sx,
        y1: y0,
        x2: sx,
        y2: y0 + gridH,
        stroke: "rgba(148, 163, 184, 0.45)",
        "stroke-width": i <= 2 ? 1.35 : 1.0,
      })
    );
  }
  for (let r = 0; r <= 5; r++) {
    const ry = y0 + r * rowH;
    svg.appendChild(
      mk("line", {
        x1: x0,
        y1: ry,
        x2: x0 + gridW,
        y2: ry,
        stroke: r === 0 && atNut ? "#f8fafc" : "rgba(148, 163, 184, 0.35)",
        "stroke-width": r === 0 && atNut ? 3.4 : 1.0,
      })
    );
  }

  // Base fret label on left (e.g. "3fr" or "К2")
  if (!atNut || cap > 0) {
    const bfLbl = mk("text", {
      x: x0 - 5,
      y: y0 + rowH * 0.72,
      fill: "#fcd34d",
      "font-size": 9.5,
      "font-weight": 700,
      "font-family": "JetBrains Mono, monospace",
      "text-anchor": "end",
    });
    bfLbl.textContent = !atNut ? `${baseFret}л` : `К${cap}`;
    svg.appendChild(bfLbl);
  }

  // Barre arc/bar inside diagram
  const barreNotes = activeNotes.filter((n) => n.barre_fret != null && n.fret === n.barre_fret);
  if (barreNotes.length >= 2) {
    const bf = barreNotes[0].barre_fret;
    const rowIdx = bf - baseFret;
    if (rowIdx >= 0 && rowIdx < 5) {
      const cols = barreNotes.map((n) => 6 - n.string);
      const cMin = Math.min(...cols);
      const cMax = Math.max(...cols);
      const cy = y0 + (rowIdx + 0.5) * rowH;
      svg.appendChild(
        mk("rect", {
          x: x0 + cMin * colW - 5,
          y: cy - 5,
          width: (cMax - cMin) * colW + 10,
          height: 10,
          rx: 5,
          fill: "#38bdf8",
          opacity: "0.85",
        })
      );
    }
  }

  // Open ○ / Muted ✕ top markers & fretted finger dots
  for (let sNum = 6; sNum >= 1; sNum--) {
    const col = 6 - sNum;
    const sx = x0 + col * colW;
    const note = byStr.get(sNum);

    if (!note) {
      if (activeNotes.length > 0) {
        const xSym = mk("text", {
          x: sx,
          y: y0 - 7,
          fill: "rgba(248, 113, 113, 0.85)",
          "font-size": 10,
          "font-weight": 700,
          "text-anchor": "middle",
        });
        xSym.textContent = "✕";
        svg.appendChild(xSym);
      }
    } else if (note.fret <= cap) {
      svg.appendChild(
        mk("circle", {
          cx: sx,
          cy: y0 - 10,
          r: 4.2,
          fill: "none",
          stroke: "#2dd4bf",
          "stroke-width": 1.8,
        })
      );
    } else {
      const rowIdx = Math.max(0, Math.min(4, note.fret - baseFret));
      const cy = y0 + (rowIdx + 0.5) * rowH;
      const fc = FINGER_COLORS[note.finger] || FINGER_COLORS[1];
      svg.appendChild(
        mk("circle", {
          cx: sx,
          cy,
          r: 5.8,
          fill: fc.fill,
          stroke: "#ffffff",
          "stroke-width": 1,
        })
      );
      const fTxt = mk("text", {
        x: sx,
        y: cy + 3.1,
        fill: fc.text,
        "font-size": 8.5,
        "font-weight": 800,
        "font-family": "JetBrains Mono, monospace",
        "text-anchor": "middle",
      });
      fTxt.textContent = String(note.finger || 1);
      svg.appendChild(fTxt);
    }

    // Bottom string letter
    const stObj = GUITAR_TUNING.find((t) => t.string === sNum);
    const bTxt = mk("text", {
      x: sx,
      y: y0 + gridH + 13,
      fill: note ? "#e2e8f0" : "#64748b",
      "font-size": 8.5,
      "font-weight": 700,
      "font-family": "JetBrains Mono, monospace",
      "text-anchor": "middle",
    });
    bTxt.textContent = note ? formatNoteName(note.midi, false) : (stObj ? stObj.short : "");
    svg.appendChild(bTxt);
  }
}

function describeHarmonicDegree(midi) {
  const anyScore = state.score || state.scores.piano || state.scores.guitar || state.scores.bass;
  const parsed = parseKeySignature(anyScore && anyScore.key_signature);
  if (!parsed) return "Басовая линия";
  const tonicPc = ((parsed.pc + state.transpose) % 12 + 12) % 12;
  const interval = (((midi % 12) - tonicPc) % 12 + 12) % 12;
  const table = {
    0: "I · Тоника (основной тон)",
    2: "II · Вторая ступень",
    3: "bIII · Малая терция",
    4: "III · Терция",
    5: "IV · Субдоминанта",
    7: "V · Доминанта (квинта)",
    8: "bVI · Шестая ступень",
    9: "VI · Шестая ступень",
    10: "bVII · Седьмая ступень",
    11: "VII · Вводный тон",
  };
  return table[interval] || `+${interval} пт от тоники`;
}

function formatHandPositionRange(notes, cap = 0) {
  const fretted = notes.filter((n) => n.fret > cap).map((n) => n.fret);
  if (!fretted.length) {
    return cap > 0 ? `Открытая у капо (${ROMAN_FRETS[cap]} лад)` : "Открытая позиция (0 лад)";
  }
  const fMin = Math.min(...fretted);
  const fMax = Math.max(Math.max(...fretted), fMin + 3);
  return `Позиция руки: ${ROMAN_FRETS[fMin] || fMin}–${ROMAN_FRETS[Math.min(22, fMax)] || fMax} лад`;
}

function updateLiveReadout() {
  const active = getCurrentlyActiveNotes();
  const total = state.filteredSteps.length;
  const cur = total ? state.currentStepIndex + 1 : 0;
  const stepStr = `${cur} / ${total}`;

  if (state.instrument === "piano") {
    const left = active.filter((n) => n.hand === "left").sort((a, b) => a.midi - b.midi);
    const right = active.filter((n) => n.hand !== "left").sort((a, b) => a.midi - b.midi);

    document.getElementById("liveChord").textContent = detectChordName(active.map((n) => n.midi));
    document.getElementById("liveLeftNotes").innerHTML = left.length
      ? left.map((n) => `<span class="note-pill left">${formatNoteName(n.midi)}</span>`).join("")
      : "—";
    document.getElementById("liveRightNotes").innerHTML = right.length
      ? right.map((n) => `<span class="note-pill right">${formatNoteName(n.midi)}</span>`).join("")
      : "—";
    document.getElementById("liveStepCounter").textContent = stepStr;
    return;
  }

  if (state.instrument === "guitar") {
    const chordName = detectChordName(active.map((n) => n.midi));
    document.getElementById("liveGuitarChord").textContent = chordName;
    document.getElementById("liveGuitarStepCounter").textContent = stepStr;

    const hasBarre = active.some((n) => n.barre_fret != null);
    const shapeTag = document.getElementById("liveGuitarShapeTag");
    if (shapeTag) {
      if (!active.length) {
        shapeTag.textContent = state.effectiveCapo > 0 ? `Капо ${state.effectiveCapo} лад` : "Пауза";
      } else if (hasBarre) {
        const bf = active.find((n) => n.barre_fret != null)?.barre_fret;
        shapeTag.textContent = `Баррэ ${ROMAN_FRETS[bf] || bf} лад`;
      } else if (active.some((n) => n.fret === state.effectiveCapo)) {
        shapeTag.textContent = state.effectiveCapo > 0 ? `Откр. (Капо ${state.effectiveCapo})` : "Открытая форма";
      } else {
        shapeTag.textContent = active.length >= 3 ? "Закрытый аккорд" : "Мелодия / Перебор";
      }
    }

    renderGuitarChordDiagram(active);

    const sortedByStr = [...active].sort((a, b) => b.string - a.string);
    document.getElementById("liveGuitarFrets").innerHTML = sortedByStr.length
      ? sortedByStr
          .map(
            (n) =>
              `<span class="note-pill finger-${n.finger || 0}">${n.string}стр:${n.fret}лад · ${formatNoteName(n.midi)}</span>`
          )
          .join("")
      : "—";
    document.getElementById("liveGuitarPosition").textContent = formatHandPositionRange(active, state.effectiveCapo);

    // Smart Capo Hint
    const rec = state.recommendedCapo;
    const capoBox = document.getElementById("liveGuitarCapoHint");
    if (capoBox) {
      if (rec.capo > 0 && state.effectiveCapo !== rec.capo) {
        capoBox.innerHTML = `<span>${escapeHtml(rec.label)}</span> <button type="button" class="btn-capo-apply" id="btnQuickApplyCapo">Поставить Капо ${rec.capo}</button>`;
        document.getElementById("btnQuickApplyCapo")?.addEventListener("click", () => {
          setCapoMode(String(rec.capo));
        });
      } else if (state.effectiveCapo > 0) {
        capoBox.innerHTML = `<span>Каподастр установлен на ${state.effectiveCapo} ладу (${escapeHtml(rec.shapeKey || "открытые формы")})</span>`;
      } else {
        capoBox.textContent = rec.label || "Стандартный строй EADGBE";
      }
    }

    const techMap = {
      open: "Открытые струны",
      barre: "Приём Баррэ (указательный палец)",
      strum: "Аккордовый бой / щипок",
      pluck: "Щипок / Арпеджио",
      hammer: "Легато Hammer-On (восходящее h)",
      pull: "Легато Pull-Off (нисходящее p)",
      slide: "Слайд вдоль струны (/)",
    };
    const activeTechs = [...new Set(active.map((n) => techMap[n.technique] || "Щипок"))];
    document.getElementById("liveGuitarTechnique").textContent = active.length
      ? `Приём: ${activeTechs.join(" · ")}`
      : "Приём: ожидание вступления гитары";
    return;
  }

  // Bass HUD
  document.getElementById("liveBassStepCounter").textContent = stepStr;
  const primary = active[0];
  if (primary) {
    const strObj = BASS_TUNING.find((s) => s.string === primary.string);
    document.getElementById("liveBassNote").textContent = formatNoteName(primary.midi, true);
    document.getElementById("liveBassDegree").textContent = describeHarmonicDegree(primary.midi);
    document.getElementById("liveBassFingering").innerHTML = active
      .map((n) => {
        const sInfo = BASS_TUNING.find((s) => s.string === n.string);
        const fInfo = FINGER_COLORS[n.finger] || FINGER_COLORS[1];
        return `<span class="note-pill finger-${n.finger || 0}">${n.string}-я стр. (${sInfo ? sInfo.short : ""}) · ${n.fret} лад · ${fInfo.name}</span>`;
      })
      .join("");
    document.getElementById("liveBassPosition").textContent = formatHandPositionRange(active, 0);
  } else {
    document.getElementById("liveBassNote").textContent = "—";
    document.getElementById("liveBassDegree").textContent = "Пауза";
    document.getElementById("liveBassFingering").textContent = "—";
    document.getElementById("liveBassPosition").textContent = "Ожидание басовой ноты";
  }

  const nextNotes = getNextPreviewNotes();
  const nextPrimary = nextNotes[0];
  if (nextPrimary) {
    const nsInfo = BASS_TUNING.find((s) => s.string === nextPrimary.string);
    document.getElementById("liveBassNext").innerHTML =
      `<span class="note-pill finger-${nextPrimary.finger || 0}">→ ${formatNoteName(nextPrimary.midi, true)} · ${nextPrimary.string}-я стр. (${nsInfo ? nsInfo.short : ""}) · ${nextPrimary.fret} лад</span>`;
    if (primary) {
      const diff = nextPrimary.midi - primary.midi;
      const dir = diff === 0 ? "Повтор ноты" : (diff > 0 ? `Скачок вверх +${diff} пт` : `Ход вниз ${diff} пт`);
      document.getElementById("liveBassInterval").textContent = dir;
    } else {
      document.getElementById("liveBassInterval").textContent = "Следующее вступление баса";
    }
  } else {
    document.getElementById("liveBassNext").textContent = "—";
    document.getElementById("liveBassInterval").textContent = "Конец партии";
  }
}

function updateTimelineUI() {
  const dur = Math.max(0.01, state.duration);
  const pct = Math.max(0, Math.min(100, (state.currentTime / dur) * 100));
  document.getElementById("timeCurrent").textContent = fmtTime(state.currentTime);
  document.getElementById("timelineProgress").style.width = `${pct}%`;
  document.getElementById("timelineThumb").style.left = `${pct}%`;

  document.getElementById("mixerTimeCur").textContent = fmtTimeShort(state.currentTime);
  const mixSeek = document.getElementById("mixerSeek");
  if (document.activeElement !== mixSeek) {
    mixSeek.value = state.currentTime;
  }

  // Loop overlay
  const loopEl = document.getElementById("loopRegion");
  if (state.loopA !== null && state.loopB !== null && state.loopB > state.loopA) {
    loopEl.classList.remove("hidden");
    loopEl.style.left = `${(state.loopA / dur) * 100}%`;
    loopEl.style.width = `${((state.loopB - state.loopA) / dur) * 100}%`;
    document.getElementById("btnClearLoop").classList.remove("hidden");
  } else {
    loopEl.classList.add("hidden");
    document.getElementById("btnClearLoop").classList.add("hidden");
  }
  document.getElementById("btnSetLoopA").textContent = state.loopA !== null ? `A: ${fmtTimeShort(state.loopA)}` : "A: —";
  document.getElementById("btnSetLoopB").textContent = state.loopB !== null ? `B: ${fmtTimeShort(state.loopB)}` : "B: —";
}

function renderTimelineDensity() {
  const canvas = document.getElementById("timelineDensityCanvas");
  const track = document.getElementById("timelineTrack");
  if (!canvas || !track) return;
  const w = track.clientWidth || 600;
  const h = track.clientHeight || 36;
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, w, h);

  const notes = getFilteredNotes();
  const dur = Math.max(1, state.duration);
  if (!notes.length) return;

  const bins = Math.min(200, Math.max(60, Math.floor(w / 5)));
  const counts = new Array(bins).fill(0);
  notes.forEach((n) => {
    const idx = Math.min(bins - 1, Math.max(0, Math.floor((n.start / dur) * bins)));
    counts[idx]++;
  });
  const maxC = Math.max(1, ...counts);
  const bw = w / bins;
  for (let i = 0; i < bins; i++) {
    const bh = (counts[i] / maxC) * (h - 6);
    ctx.fillStyle = "rgba(56, 189, 248, 0.35)";
    ctx.fillRect(i * bw, h - bh, Math.max(1, bw - 1), bh);
  }
}

function renderStepStrip() {
  const strip = document.getElementById("stepStrip");
  if (!strip) return;
  strip.innerHTML = "";

  const steps = state.filteredSteps;
  if (!steps.length) {
    strip.innerHTML = '<span style="color:var(--text-muted);font-size:12px;">Нет распознанных нот для выбранного инструмента.</span>';
    return;
  }

  const isFret = state.instrument !== "piano";
  const frag = document.createDocumentFragment();
  steps.forEach((st, idx) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `step-chip ${idx === state.currentStepIndex ? "active" : ""}`;
    chip.dataset.stepIdx = String(idx);
    const notesStr = isFret
      ? st.notes.map((n) => `${n.string}:${n.fret}`).join(" ")
      : st.notes.map((n) => formatNoteName(n.midi, false)).join(" ");
    chip.innerHTML = `
      <div class="step-chip-top"><span>#${idx + 1}</span><span>${fmtTimeShort(st.time)}</span></div>
      <div class="step-chip-chord">${escapeHtml(st.chord)}</div>
      <div class="step-chip-notes">${escapeHtml(notesStr)}</div>
    `;
    chip.addEventListener("click", () => {
      if (state.learningMode === "play") {
        seekTo(st.time);
      } else {
        goToStep(idx, true);
      }
    });
    frag.appendChild(chip);
  });
  strip.appendChild(frag);
}

function highlightActiveStepChip() {
  const strip = document.getElementById("stepStrip");
  if (!strip) return;
  const prev = strip.querySelector(".step-chip.active");
  if (prev) prev.classList.remove("active");
  const cur = strip.querySelector(`.step-chip[data-step-idx="${state.currentStepIndex}"]`);
  if (cur) {
    cur.classList.add("active");
    // Scroll ONLY the horizontal step strip container — never scroll the browser window vertically!
    const targetLeft = cur.offsetLeft - strip.clientWidth / 2 + cur.clientWidth / 2;
    strip.scrollTo({ left: Math.max(0, targetLeft), behavior: "smooth" });
  }
}

let _lastReadoutKey = "";
function renderLoop(now) {
  if (state.isPlaying) {
    const pureSynth = isPureSynthMode();

    if (!pureSynth) {
      // Strictly Web Audio hardware clock — NEVER falls back to synth notes!
      if (audioEngine.isPlaying) {
        state.currentTime = audioEngine.getCurrentTime();
        if (state.duration > 0 && state.currentTime >= state.duration - 0.02) {
          stopPlayback();
        }
      }
    } else {
      // Pure synth mode ONLY (when user explicitly selected "Чистый синтезатор нот")
      const dt = Math.min(0.1, (now - (state._lastRafTs || now)) / 1000) * state.speed;
      state.currentTime += dt;
      const notes = getFilteredNotes();
      const activeSynth = getActiveSynth();
      while (state.lastSynthNoteIdx + 1 < notes.length && notes[state.lastSynthNoteIdx + 1].start <= state.currentTime) {
        state.lastSynthNoteIdx++;
        const n = notes[state.lastSynthNoteIdx];
        activeSynth.playNote(n.midi, Math.max(0.22, (n.end - n.start) / state.speed), (n.velocity || 80) / 127);
      }
      if (state.duration > 0 && state.currentTime >= state.duration) {
        stopPlayback();
      }
    }
    state._lastRafTs = now;

    // A-B Loop check
    if (state.isPlaying && state.loopA !== null && state.loopB !== null && state.currentTime >= state.loopB) {
      seekTo(state.loopA);
    }

    const prevStep = state.currentStepIndex;
    syncStepIndexToTime(state.currentTime);
    if (prevStep !== state.currentStepIndex) {
      highlightActiveStepChip();
    }
    updateTimelineUI();
  }

  const activeNotes = getCurrentlyActiveNotes();
  const nextNotes = getNextPreviewNotes();

  if (state.instrument === "piano") {
    updateKeyboardOverlay(activeNotes, nextNotes);
    drawFallingPianoRoll();
  } else {
    updateFretboardOverlay(activeNotes, nextNotes, now);
    drawScrollingTablature();
  }

  const key = `${state.instrument}:${state.effectiveCapo}:${state.fretLabelMode}:${state.currentStepIndex}:${activeNotes.map((n) => `${n.midi}@${n.string ?? ""}:${n.fret ?? ""}`).join(",")}:${state.notation}`;
  if (key !== _lastReadoutKey) {
    _lastReadoutKey = key;
    updateLiveReadout();
  }

  requestAnimationFrame(renderLoop);
}

// ---------------- ASCII Tablature (.txt) Generator & Export ----------------
function generateAsciiTabText() {
  const inst = state.instrument;
  if (inst === "piano") return "";
  const spec = getInstrumentSpec(inst);
  const steps = state.filteredSteps;
  const p = state.project;
  const anyScore = state.score || state.scores.piano || state.scores.guitar || state.scores.bass;
  const bpm = (anyScore && anyScore.bpm) ? Math.round(anyScore.bpm) : 100;
  const keySig = anyScore && anyScore.key_signature
    ? formatShiftedKey(anyScore.key_signature, state.transpose, false)
    : "—";
  const cap = inst === "guitar" ? state.effectiveCapo : 0;

  // Standard ASCII tab order: string 1 (thinnest) top -> string 6/4 (thickest) bottom
  const tabStrings = [...spec.tuning].sort((a, b) => a.string - b.string);
  const tuningLabel = [...spec.tuning]
    .sort((a, b) => b.string - a.string)
    .map((s) => formatNoteName(s.midi + cap, true))
    .join(" - ");

  const lines = [];
  lines.push("==============================================================================");
  lines.push(`  ${p ? p.title : "StemPiano Studio"} — ${inst === "bass" ? "BASS TAB (4 струны)" : "GUITAR TAB (6 струн)"}`);
  lines.push("==============================================================================");
  lines.push(`  Темп: ~${bpm} BPM   |   Тональность: ${keySig}`);
  if (state.transpose !== 0) {
    lines.push(`  Транспозиция: ${state.transpose > 0 ? "+" : ""}${state.transpose} пт`);
  }
  lines.push(`  Строй: ${tuningLabel}${cap > 0 ? ` (Каподастр на ${cap} ладу — лады указаны абсолютные)` : ""}`);
  lines.push("  Обозначения: h = hammer-on, p = pull-off, / = slide");
  lines.push("==============================================================================");
  lines.push("");

  if (!steps.length) {
    lines.push("  (Нет распознанных нот)");
    return lines.join("\n");
  }

  const beatSec = 60 / Math.max(40, bpm);
  const barSec = beatSec * 4;
  const slotsPerBar = 16; // 16th-note resolution
  const slotSec = barSec / slotsPerBar;
  const lastTime = steps[steps.length - 1].end || state.duration || 10;
  const totalBars = Math.max(1, Math.ceil(lastTime / barSec));

  // Bucket steps into (barIdx, slotIdx)
  const grid = Array.from({ length: totalBars }, () =>
    Array.from({ length: slotsPerBar }, () => null)
  );

  for (const stp of steps) {
    const bIdx = Math.min(totalBars - 1, Math.max(0, Math.floor(stp.time / barSec)));
    let sIdx = Math.min(slotsPerBar - 1, Math.max(0, Math.round((stp.time - bIdx * barSec) / slotSec)));
    // Avoid overwriting an occupied slot in the same bar if possible
    if (grid[bIdx][sIdx] && sIdx + 1 < slotsPerBar && !grid[bIdx][sIdx + 1]) {
      sIdx += 1;
    }
    if (!grid[bIdx][sIdx]) {
      grid[bIdx][sIdx] = stp;
    }
  }

  const barsPerRow = 4;
  for (let rowStart = 0; rowStart < totalBars; rowStart += barsPerRow) {
    const rowEnd = Math.min(totalBars, rowStart + barsPerRow);
    // Skip completely empty 4-bar blocks (e.g. silent intro) with a compact rest annotation
    let hasAnyInRow = false;
    for (let b = rowStart; b < rowEnd; b++) {
      if (grid[b].some((cell) => cell !== null)) {
        hasAnyInRow = true;
        break;
      }
    }
    if (!hasAnyInRow) {
      lines.push(`[Такты ${rowStart + 1}–${rowEnd}: пауза инструмента]`);
      lines.push("");
      continue;
    }

    let chordHeader = "    ";
    const rowStrLines = tabStrings.map((s) => `${s.short.padEnd(2, " ")} |`);

    for (let b = rowStart; b < rowEnd; b++) {
      let barChordLine = "";
      let lastBarChord = "";
      for (let sl = 0; sl < slotsPerBar; sl++) {
        const stp = grid[b][sl];
        let colWidth = 3;
        const cellTokens = new Map();
        if (stp) {
          for (const n of stp.notes) {
            const techPrefix = n.technique === "hammer" ? "h" : (n.technique === "pull" ? "p" : (n.technique === "slide" ? "/" : ""));
            const tok = `${techPrefix}${n.fret}`;
            cellTokens.set(n.string, tok);
            if (tok.length + 1 > colWidth) colWidth = tok.length + 1;
          }
        }

        // Chord name above column
        let chToken = "";
        if (stp && stp.chord && stp.chord !== "—" && (stp.notes.length >= 2 || inst === "bass") && stp.chord !== lastBarChord) {
          chToken = stp.chord;
          lastBarChord = stp.chord;
        }
        if (barChordLine.length < sl * 3) {
          barChordLine = barChordLine.padEnd(sl * 3, " ");
        }
        if (chToken) {
          barChordLine += chToken.padEnd(colWidth, " ");
        } else if (barChordLine.length < (sl + 1) * colWidth) {
          barChordLine = barChordLine.padEnd(barChordLine.length + colWidth, " ");
        }

        tabStrings.forEach((sObj, sRowIdx) => {
          const tok = cellTokens.get(sObj.string);
          rowStrLines[sRowIdx] += tok ? tok.padEnd(colWidth, "-") : "-".repeat(colWidth);
        });
      }

      const barLen = rowStrLines[0].length - (chordHeader.length);
      chordHeader += barChordLine.slice(0, Math.max(0, barLen)).padEnd(Math.max(0, barLen), " ") + " ";
      tabStrings.forEach((_s, sRowIdx) => {
        rowStrLines[sRowIdx] += "|";
      });
    }

    lines.push(`[Такты ${rowStart + 1}–${rowEnd} · ${fmtTimeShort(rowStart * barSec)}]`);
    if (chordHeader.trim()) lines.push(chordHeader.trimEnd());
    rowStrLines.forEach((l) => lines.push(l));
    lines.push("");
  }

  return lines.join("\n");
}

function downloadAsciiTab() {
  if (state.instrument === "piano" || !state.project) return;
  const txt = generateAsciiTabText();
  if (!txt) return;
  const blob = new Blob([txt], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const trSuffix = state.transpose !== 0 ? `_${state.transpose > 0 ? "+" : ""}${state.transpose}st` : "";
  const capoSuffix = state.instrument === "guitar" && state.effectiveCapo > 0 ? `_capo${state.effectiveCapo}` : "";
  const a = document.createElement("a");
  a.href = url;
  a.download = `${state.project.id}_${state.instrument}${trSuffix}${capoSuffix}_tab.txt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  showToast("ASCII-табулатура (.txt) сохранена!", "success");
}

function setCapoMode(val) {
  state.capoMode = String(val);
  const sel = document.getElementById("capoSelect");
  if (sel) sel.value = state.capoMode;
  syncEffectiveCapo();
  state._notesCacheKey = "";
  state.waitPressedMidis.clear();
  buildFretboardSVG(true);
  rebuildFilteredSteps();
  syncStepIndexToTime(state.currentTime);
  updateTrainerHeader();
  renderStepStrip();
  updateLiveReadout();
  updateWaitPills();
}

async function triggerInstrumentTranscription(instrument = "all") {
  if (!state.currentProjectId || !state.project) return;
  try {
    const res = await fetch(
      `/api/projects/${encodeURIComponent(state.currentProjectId)}/transcribe?instrument=${encodeURIComponent(instrument)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instrument }),
      }
    );
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(txt || `HTTP ${res.status}`);
    }
    const data = await res.json();
    startJobPolling(data.job.job_id, state.project.title, state.currentProjectId);
    showToast("Запущено распознавание партий...", "success");
  } catch (err) {
    showToast("Ошибка: " + err.message, "error");
  }
}

// ---------------- Stem Mixer UI ----------------
function renderMixerList() {
  const list = document.getElementById("stemsList");
  list.innerHTML = "";
  const p = state.project;
  if (!p) return;

  const stems = p.stems || {};
  const keys = Object.keys(stems);
  if (!keys.length) {
    list.innerHTML = '<div style="color:var(--text-muted);padding:12px;">Дорожки ещё не разделены. Выберите модель ниже и запустите разделение.</div>';
    return;
  }

  // Order stems logically
  const order = ["piano", "vocals", "drums", "bass", "guitar", "other", "instrumental"];
  keys.sort((a, b) => (order.indexOf(a) === -1 ? 99 : order.indexOf(a)) - (order.indexOf(b) === -1 ? 99 : order.indexOf(b)));

  keys.forEach((key) => {
    const info = stems[key];
    const meta = STEM_META[key] || { label: key, icon: "🎚️" };
    const ms = state.mixerState[key] || { volume: 1.0, muted: false, solo: false };
    const effT = getEffectiveStemTranspose(key);
    const q = effT !== 0 ? `?transpose=${effT}` : "";
    const wavHref = effT !== 0 ? `${info.url}${info.url.includes("?") ? "&" : "?"}transpose=${effT}` : info.url;
    const trBadge = effT !== 0
      ? `<span class="badge badge-blue">${effT > 0 ? "+" : ""}${effT} пт</span>`
      : (key === "drums" && state.transpose !== 0 ? '<span class="badge">ориг.</span>' : "");

    const row = document.createElement("div");
    row.className = `stem-row ${ms.solo ? "soloed" : ""} ${ms.muted ? "muted" : ""}`;
    row.innerHTML = `
      <div class="stem-name"><span>${meta.icon}</span><span>${escapeHtml(meta.label)}</span>${trBadge}</div>
      <div class="stem-buttons">
        <button class="btn-ms ${ms.muted ? "active-m" : ""}" data-action="mute" title="Выключить дорожку (Mute)">M</button>
        <button class="btn-ms ${ms.solo ? "active-s" : ""}" data-action="solo" title="Слушать только эту дорожку (Solo)">S</button>
      </div>
      <input type="range" class="stem-volume" min="0" max="1" step="0.01" value="${ms.volume}" />
      <span class="mono stem-pct">${Math.round(ms.volume * 100)}%</span>
      <div class="stem-downloads">
        <a class="btn btn-secondary btn-xs" href="${wavHref}" download>⬇ WAV</a>
        <a class="btn btn-ghost btn-xs" href="/api/projects/${encodeURIComponent(p.id)}/stems/${encodeURIComponent(key)}/mp3${q}" download>MP3</a>
      </div>
    `;

    row.querySelector('[data-action="mute"]').addEventListener("click", () => {
      ms.muted = !ms.muted;
      if (ms.muted) ms.solo = false;
      applyAudioVolumes();
      renderMixerList();
    });

    row.querySelector('[data-action="solo"]').addEventListener("click", () => {
      ms.solo = !ms.solo;
      if (ms.solo) ms.muted = false;
      applyAudioVolumes();
      renderMixerList();
    });

    const slider = row.querySelector(".stem-volume");
    const pctLbl = row.querySelector(".stem-pct");
    slider.addEventListener("input", () => {
      ms.volume = parseFloat(slider.value);
      pctLbl.textContent = `${Math.round(ms.volume * 100)}%`;
      applyAudioVolumes();
    });

    list.appendChild(row);
  });
}

// ---------------- Upload & Background Job Polling ----------------
async function uploadAndSeparate() {
  if (!state.selectedFile) return;

  const btn = document.getElementById("btnStartSeparate");
  btn.disabled = true;
  btn.textContent = "⏳ Загрузка файла...";

  try {
    const fd = new FormData();
    fd.append("file", state.selectedFile);
    fd.append("model", document.getElementById("modelSelect").value);
    fd.append("transcribe", document.getElementById("chkTranscribe").checked ? "true" : "false");

    const res = await fetch("/api/upload", { method: "POST", body: fd });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(txt || `HTTP ${res.status}`);
    }
    const data = await res.json();
    showToast("Файл загружен! Начинается чистое разделение дорожек...", "success");

    // Refresh project list & poll job
    const projectsData = await apiGet("/api/projects");
    state.projects = projectsData.projects || [];
    populateProjectSelectors();

    startJobPolling(data.job.job_id, data.project.title, data.project.id);

    state.selectedFile = null;
    document.getElementById("selectedFileName").classList.add("hidden");
    document.getElementById("fileInput").value = "";
  } catch (err) {
    console.error(err);
    showToast("Ошибка загрузки: " + err.message, "error");
  } finally {
    btn.disabled = !state.selectedFile;
    btn.textContent = "✨ Разделить на чистые дорожки";
  }
}

function startJobPolling(jobId, title, projectIdToLoad = null) {
  if (state.jobPollTimer) clearInterval(state.jobPollTimer);
  state.activeJobId = jobId;

  const banner = document.getElementById("jobBanner");
  banner.classList.remove("hidden");
  document.getElementById("jobBannerTitle").textContent = `Обработка: ${title}`;

  const poll = async () => {
    try {
      const job = await apiGet(`/api/jobs/${encodeURIComponent(jobId)}`);
      document.getElementById("jobBannerStage").textContent = job.stage || "Обработка...";
      document.getElementById("jobProgressFill").style.width = `${job.progress || 0}%`;
      document.getElementById("jobProgressPct").textContent = `${job.progress || 0}%`;

      if (job.status === "completed") {
        clearInterval(state.jobPollTimer);
        state.jobPollTimer = null;
        banner.classList.add("hidden");
        showToast("Готово! Дорожки разделены и ноты готовы.", "success");
        const projectsData = await apiGet("/api/projects");
        state.projects = projectsData.projects || [];
        populateProjectSelectors();
        await loadProject(projectIdToLoad || job.project_id);
      } else if (job.status === "failed") {
        clearInterval(state.jobPollTimer);
        state.jobPollTimer = null;
        banner.classList.add("hidden");
        showToast("Ошибка обработки: " + (job.error || "неизвестная ошибка"), "error");
      }
    } catch (err) {
      console.error("Poll error:", err);
    }
  };

  poll();
  state.jobPollTimer = setInterval(poll, 1400);
}

// ---------------- Loop Controls ----------------
function clearLoop() {
  state.loopA = null;
  state.loopB = null;
  updateTimelineUI();
}

// ---------------- Web MIDI Support ----------------
function initWebMIDI() {
  const badge = document.getElementById("midiStatus");
  if (!navigator.requestMIDIAccess) {
    badge.textContent = "MIDI: не поддерживается браузером";
    return;
  }
  navigator.requestMIDIAccess().then(
    (access) => {
      const bindInputs = () => {
        const inputs = Array.from(access.inputs.values());
        if (inputs.length) {
          badge.textContent = `MIDI: ${inputs[0].name}`;
          badge.classList.add("connected");
          inputs.forEach((inp) => {
            inp.onmidimessage = (msg) => {
              const [status, data1, data2] = msg.data;
              const cmd = status & 0xf0;
              if (cmd === 0x90 && data2 > 0) {
                handleUserKeyPress(data1);
              }
            };
          });
        } else {
          badge.textContent = "MIDI: не подключен";
          badge.classList.remove("connected");
        }
      };
      bindInputs();
      access.onstatechange = bindInputs;
    },
    () => {
      badge.textContent = "MIDI: нет доступа";
    }
  );
}

// ---------------- Event Bindings ----------------
function bindUIEvents() {
  // Tabs
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".nav-tab").forEach((b) => {
        b.classList.remove("active");
        b.setAttribute("aria-selected", "false");
      });
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      btn.setAttribute("aria-selected", "true");
      document.getElementById(`tab-${btn.dataset.tab}`).classList.add("active");
      if (state.isPlaying) {
        if (isPureSynthMode()) {
          audioEngine.stop();
          updateLastSynthIdx(state.currentTime);
        } else if (!audioEngine.isPlaying) {
          audioEngine.play(state.currentTime, getAudibleTrackKeys(), computeGainsMap()).catch(() => {});
        } else {
          applyAudioVolumes(true);
        }
      } else {
        applyAudioVolumes(false);
      }
      if (btn.dataset.tab === "trainer") {
        requestAnimationFrame(() => {
          if (state.instrument === "piano") applyZoomMode();
          else applyFretboardZoom();
          renderTimelineDensity();
        });
      }
    });
  });

  // Instrument switcher (Piano / Guitar / Bass)
  document.querySelectorAll("#instrumentSwitcher .inst-btn").forEach((btn) => {
    btn.addEventListener("click", () => setInstrument(btn.dataset.instrument));
  });

  // Fretboard contextual controls
  document.querySelectorAll("#fretLabelGroup .seg-btn").forEach((b) => {
    b.addEventListener("click", () => {
      document.querySelectorAll("#fretLabelGroup .seg-btn").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      state.fretLabelMode = b.dataset.fretLabel;
      _lastReadoutKey = "";
    });
  });

  document.querySelectorAll("#stringOrderGroup .seg-btn").forEach((b) => {
    b.addEventListener("click", () => {
      document.querySelectorAll("#stringOrderGroup .seg-btn").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      state.stringOrder = b.dataset.stringOrder;
      buildFretboardSVG(true);
    });
  });

  document.querySelectorAll("#neckZoomGroup .seg-btn").forEach((b) => {
    b.addEventListener("click", () => {
      document.querySelectorAll("#neckZoomGroup .seg-btn").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      state.neckZoom = b.dataset.neckZoom;
      applyFretboardZoom();
    });
  });

  document.getElementById("capoSelect")?.addEventListener("change", (e) => {
    setCapoMode(e.target.value);
  });

  document.getElementById("btnTranscribeMissing")?.addEventListener("click", () => {
    triggerInstrumentTranscription("guitar_bass");
  });

  document.getElementById("btnDownloadTab")?.addEventListener("click", downloadAsciiTab);

  // Interactive click & horizontal drag scrubbing on live tablature canvas
  const tabWrap = document.getElementById("tabRollWrapper");
  if (tabWrap) {
    let tabDragging = false;
    let dragStartX = 0;
    let dragStartTime = 0;
    let didDrag = false;
    const hitX = 112;
    const lookAheadSec = 3.8;

    tabWrap.addEventListener("pointerdown", (e) => {
      tabDragging = true;
      didDrag = false;
      dragStartX = e.clientX;
      dragStartTime = state.currentTime;
      tabWrap.setPointerCapture(e.pointerId);
    });
    tabWrap.addEventListener("pointermove", (e) => {
      if (!tabDragging) return;
      const dx = e.clientX - dragStartX;
      if (Math.abs(dx) > 4) didDrag = true;
      if (didDrag) {
        const pxPerSec = Math.max(40, (tabWrap.clientWidth - hitX - 16) / lookAheadSec);
        seekTo(dragStartTime - dx / pxPerSec);
      }
    });
    tabWrap.addEventListener("pointerup", (e) => {
      if (!tabDragging) return;
      tabDragging = false;
      if (!didDrag) {
        const rect = tabWrap.getBoundingClientRect();
        const clickX = e.clientX - rect.left;
        if (clickX > 68) {
          const pxPerSec = Math.max(40, (tabWrap.clientWidth - hitX - 16) / lookAheadSec);
          seekTo(state.currentTime + (clickX - hitX) / pxPerSec);
        }
      }
    });
  }

  document.getElementById("btnOpenUpload").addEventListener("click", () => {
    document.querySelector('.nav-tab[data-tab="stems"]').click();
    document.getElementById("fileInput").click();
  });

  document.getElementById("btnOpenInTrainer").addEventListener("click", () => {
    document.querySelector('.nav-tab[data-tab="trainer"]').click();
  });

  document.getElementById("projectSelect").addEventListener("change", (e) => {
    loadProject(e.target.value);
  });

  // Trainer controls
  document.getElementById("audioSourceSelect").addEventListener("change", (e) => {
    state.audioSource = e.target.value;
    if (state.isPlaying) {
      if (isPureSynthMode()) {
        audioEngine.stop();
        updateLastSynthIdx(state.currentTime);
        state._lastRafTs = performance.now();
      } else if (!audioEngine.isPlaying) {
        audioEngine.play(state.currentTime, getAudibleTrackKeys(), computeGainsMap()).catch(() => {});
      } else {
        applyAudioVolumes(true);
      }
    } else {
      applyAudioVolumes(false);
    }
  });

  // Transposition controls (Trainer + Mixer synchronized)
  document.getElementById("btnTransposeDown")?.addEventListener("click", () => setTranspose(state.transpose - 1));
  document.getElementById("btnTransposeUp")?.addEventListener("click", () => setTranspose(state.transpose + 1));
  document.getElementById("btnTransposeReset")?.addEventListener("click", () => setTranspose(0));
  document.getElementById("transposeSelect")?.addEventListener("change", (e) => setTranspose(e.target.value));

  document.getElementById("btnMixerTransposeDown")?.addEventListener("click", () => setTranspose(state.transpose - 1));
  document.getElementById("btnMixerTransposeUp")?.addEventListener("click", () => setTranspose(state.transpose + 1));
  document.getElementById("btnMixerTransposeReset")?.addEventListener("click", () => setTranspose(0));
  document.getElementById("mixerTransposeSelect")?.addEventListener("change", (e) => setTranspose(e.target.value));

  document.getElementById("chkKeepDrumsUnpitched")?.addEventListener("change", (e) => {
    state.keepDrumsUnpitched = e.target.checked;
    renderMixerList();
    audioEngine.setTranspose(
      state.transpose,
      state.keepDrumsUnpitched,
      getAudibleTrackKeys(),
      computeGainsMap()
    );
  });

  document.querySelectorAll("#handFilterGroup .seg-btn").forEach((b) => {
    b.addEventListener("click", () => {
      document.querySelectorAll("#handFilterGroup .seg-btn").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      state.handFilter = b.dataset.hand;
      rebuildFilteredSteps();
      updateTrainerHeader();
      renderTimelineDensity();
      renderStepStrip();
      syncStepIndexToTime(state.currentTime);
      updateLiveReadout();
      updateWaitPills();
    });
  });

  document.querySelectorAll("#notationGroup .seg-btn").forEach((b) => {
    b.addEventListener("click", () => {
      document.querySelectorAll("#notationGroup .seg-btn").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      state.notation = b.dataset.notation;
      if (state.instrument !== "piano") buildFretboardSVG(true);
      rebuildFilteredSteps();
      renderStepStrip();
      updateLiveReadout();
      updateWaitPills();
    });
  });

  document.querySelectorAll("#zoomGroup .seg-btn").forEach((b) => {
    b.addEventListener("click", () => {
      document.querySelectorAll("#zoomGroup .seg-btn").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      state.zoomMode = b.dataset.zoom;
      applyZoomMode();
    });
  });

  document.querySelectorAll("#learningModeGroup .mode-btn").forEach((b) => {
    b.addEventListener("click", () => setLearningMode(b.dataset.mode));
  });

  document.getElementById("toggleSynthAssist").addEventListener("change", (e) => {
    state.synthAssist = e.target.checked;
  });
  document.getElementById("toggleNextPreview").addEventListener("change", (e) => {
    state.showNextPreview = e.target.checked;
  });

  // Playback buttons
  document.getElementById("btnPlayPause").addEventListener("click", togglePlayback);
  document.getElementById("btnMixerPlay").addEventListener("click", togglePlayback);
  document.getElementById("btnRestart").addEventListener("click", () => {
    if (state.learningMode === "play") seekTo(0);
    else goToStep(0, true);
  });
  document.getElementById("btnPrevStep").addEventListener("click", () => {
    if (state.learningMode === "play") setLearningMode("step");
    goToStep(state.currentStepIndex - 1, true);
  });
  document.getElementById("btnNextStep").addEventListener("click", () => {
    if (state.learningMode === "play") setLearningMode("step");
    goToStep(state.currentStepIndex + 1, true);
  });
  document.getElementById("btnReplayStep").addEventListener("click", playCurrentStepAudio);
  document.getElementById("btnAutoStep").addEventListener("click", toggleAutoStep);

  // Speed presets & slider
  document.querySelectorAll(".speed-btn").forEach((b) => {
    b.addEventListener("click", () => setPlaybackSpeed(parseFloat(b.dataset.speed)));
  });
  document.getElementById("speedSlider").addEventListener("input", (e) => {
    setPlaybackSpeed(parseFloat(e.target.value));
  });
  document.getElementById("mixerSpeed").addEventListener("change", (e) => {
    setPlaybackSpeed(parseFloat(e.target.value));
  });

  // Timeline scrubbing
  const track = document.getElementById("timelineTrack");
  let scrubbing = false;
  const scrubAt = (clientX) => {
    const rect = track.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    seekTo(frac * state.duration);
  };
  track.addEventListener("pointerdown", (e) => {
    scrubbing = true;
    track.setPointerCapture(e.pointerId);
    scrubAt(e.clientX);
  });
  track.addEventListener("pointermove", (e) => {
    if (scrubbing) scrubAt(e.clientX);
  });
  track.addEventListener("pointerup", () => { scrubbing = false; });

  document.getElementById("mixerSeek").addEventListener("input", (e) => {
    seekTo(parseFloat(e.target.value));
  });

  // Loop buttons
  document.getElementById("btnSetLoopA").addEventListener("click", () => {
    state.loopA = state.currentTime;
    if (state.loopB !== null && state.loopB <= state.loopA) state.loopB = null;
    updateTimelineUI();
  });
  document.getElementById("btnSetLoopB").addEventListener("click", () => {
    state.loopB = state.currentTime;
    if (state.loopA === null || state.loopA >= state.loopB) state.loopA = Math.max(0, state.loopB - 8);
    updateTimelineUI();
  });
  document.getElementById("btnLoop4Steps").addEventListener("click", () => {
    const stA = state.filteredSteps[state.currentStepIndex];
    const stB = state.filteredSteps[Math.min(state.filteredSteps.length - 1, state.currentStepIndex + 8)];
    if (stA && stB) {
      state.loopA = stA.time;
      state.loopB = Math.max(stB.end, stB.time + 0.6);
      updateTimelineUI();
      showToast("Цикл установлен на 8 шагов", "success");
    }
  });
  document.getElementById("btnClearLoop").addEventListener("click", clearLoop);

  // Upload & Dropzone
  const dropZone = document.getElementById("dropZone");
  const fileInput = document.getElementById("fileInput");
  const selectFile = (file) => {
    if (!file) return;
    state.selectedFile = file;
    const badge = document.getElementById("selectedFileName");
    badge.textContent = `📎 ${file.name} (${(file.size / (1024 * 1024)).toFixed(2)} МБ)`;
    badge.classList.remove("hidden");
    document.getElementById("btnStartSeparate").disabled = false;
  };

  dropZone.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => selectFile(fileInput.files[0]));
  dropZone.addEventListener("dragover", (e) => { e.preventDefault(); dropZone.classList.add("dragover"); });
  dropZone.addEventListener("dragleave", () => dropZone.classList.remove("dragover"));
  dropZone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropZone.classList.remove("dragover");
    if (e.dataTransfer.files.length) selectFile(e.dataTransfer.files[0]);
  });

  document.getElementById("modelSelect").addEventListener("change", updateModelDescription);
  document.getElementById("btnStartSeparate").addEventListener("click", uploadAndSeparate);

  // Reprocess / Retranscribe
  document.getElementById("btnReprocessStems").addEventListener("click", async () => {
    if (!state.currentProjectId) return;
    const model = document.getElementById("reprocessModelSelect").value;
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(state.currentProjectId)}/separate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, transcribe: true }),
      });
      const data = await res.json();
      startJobPolling(data.job.job_id, state.project.title, state.currentProjectId);
      showToast("Запущено повторное разделение...", "success");
    } catch (err) {
      showToast("Ошибка: " + err.message, "error");
    }
  });

  document.getElementById("btnRetranscribe").addEventListener("click", () => {
    triggerInstrumentTranscription("all");
  });

  // Keyboard shortcuts
  window.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT" || e.target.tagName === "TEXTAREA") return;
    if (e.code === "Space") {
      e.preventDefault();
      togglePlayback();
    } else if (e.code === "ArrowRight") {
      e.preventDefault();
      if (state.learningMode === "play") setLearningMode("step");
      goToStep(state.currentStepIndex + 1, true);
    } else if (e.code === "ArrowLeft") {
      e.preventDefault();
      if (state.learningMode === "play") setLearningMode("step");
      goToStep(state.currentStepIndex - 1, true);
    } else if (e.code === "KeyR") {
      e.preventDefault();
      playCurrentStepAudio();
    } else if (e.code === "Home") {
      e.preventDefault();
      if (state.learningMode === "play") seekTo(0);
      else goToStep(0, true);
    } else if (e.key === "[") {
      e.preventDefault();
      setTranspose(state.transpose - 1);
    } else if (e.key === "]") {
      e.preventDefault();
      setTranspose(state.transpose + 1);
    }
  });

  window.addEventListener("resize", () => {
    renderTimelineDensity();
  });
}

document.addEventListener("DOMContentLoaded", init);
