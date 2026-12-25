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

const synth = new PianoSynth();
const audioEngine = new MultiTrackAudioEngine();

// ---------------- Global Application State ----------------
const state = {
  layout: null,           // 88-key exact pixel geometry of images.png
  keyByMidi: new Map(),
  models: [],
  projects: [],
  currentProjectId: null,
  project: null,          // project meta + stems
  score: null,            // { notes, steps, bpm, key, duration, ... }
  filteredSteps: [],

  // Trainer settings
  learningMode: "play",   // "play" | "step" | "wait"
  audioSource: "original",// "original" | "piano" | "piano_vocals" | "synth" | "mixer"
  handFilter: "both",     // "both" | "right" | "left"
  notation: "latin",      // "latin" | "ru"
  zoomMode: "auto",       // "auto" | "full" | "close"
  speed: 1.0,
  transpose: 0,           // -12 .. +12 semitones
  keepDrumsUnpitched: true,
  synthAssist: true,
  showNextPreview: true,

  // Cached transposed notes for 60fps rendering
  _notesCacheKey: "",
  _notesCache: [],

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

  // Wait / Practice mode
  waitPressedMidis: new Set(),
  userPressedMidis: new Set(),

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
        ${p.has_notes ? '<span class="badge badge-amber">🎹 Ноты готовы</span>' : ""}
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

// ---------------- Load Project ----------------
async function loadProject(projectId) {
  stopPlayback();
  clearLoop();

  try {
    const data = await apiGet(`/api/projects/${encodeURIComponent(projectId)}`);
    state.currentProjectId = projectId;
    state.project = data.project;
    state.score = data.notes || null;
    state.duration = (state.score && state.score.duration) || state.project.duration || 0;
    state.currentTime = 0;
    state.currentStepIndex = 0;
    state.transpose = 0;
    state._notesCacheKey = "";
    state.waitPressedMidis.clear();

    populateProjectSelectors();
    populateTransposeSelects();
    setupAudioElements();
    rebuildFilteredSteps();
    updateTrainerHeader();
    applyZoomMode();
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
  const baseKey = state.score && state.score.key_signature;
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
  document.getElementById("trainerTrackTitle").textContent = p.title;
  document.getElementById("mixerProjectTitle").textContent = `Микшер: ${p.title}`;

  const badges = document.getElementById("trainerBadges");
  const sc = state.score;
  const parts = [];
  parts.push(`<span class="badge badge-blue">⏱ ${fmtTimeShort(state.duration)}</span>`);
  if (sc && sc.bpm) parts.push(`<span class="badge">♩ ~${Math.round(sc.bpm)} BPM</span>`);
  if (sc && sc.key_signature) {
    const keyLabel = formatShiftedKey(sc.key_signature, state.transpose, false);
    const shiftSuffix = state.transpose !== 0 ? ` (${state.transpose > 0 ? "+" : ""}${state.transpose} пт)` : "";
    parts.push(`<span class="badge badge-green">🎼 Тональность: ${escapeHtml(keyLabel)}${shiftSuffix}</span>`);
  }
  if (sc && sc.notes) parts.push(`<span class="badge badge-amber">🎹 ${sc.notes.length} нот · ${state.filteredSteps.length} шагов</span>`);
  if (p.model_name) parts.push(`<span class="badge">✨ ${escapeHtml(p.model_name)}</span>`);
  badges.innerHTML = parts.join("");

  const dlMidi = document.getElementById("btnDownloadMidi");
  if (p.has_midi) {
    const q = state.transpose !== 0 ? `?transpose=${state.transpose}` : "";
    dlMidi.href = `/api/projects/${encodeURIComponent(p.id)}/midi${q}`;
    dlMidi.textContent = state.transpose !== 0
      ? `⬇ MIDI (${state.transpose > 0 ? "+" : ""}${state.transpose})`
      : "⬇ MIDI";
    dlMidi.classList.remove("hidden");
  } else {
    dlMidi.classList.add("hidden");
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

  populateTransposeSelects();
  rebuildFilteredSteps();
  updateTrainerHeader();
  applyZoomMode();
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
  const hasPiano = audioEngine.hasTrack("piano");
  const hasVocals = audioEngine.hasTrack("vocals");
  Array.from(sel.options).forEach((opt) => {
    if (opt.value === "piano") opt.disabled = !hasPiano;
    if (opt.value === "piano_vocals") opt.disabled = !(hasPiano && hasVocals);
  });
  if (sel.options[sel.selectedIndex]?.disabled) {
    state.audioSource = "original";
    sel.value = "original";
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

  const stemKeys = Object.keys(state.mixerState);
  const anySolo = stemKeys.some((k) => state.mixerState[k].solo);
  const gains = {};

  for (const key of audioEngine.getAvailableKeys()) {
    let vol = 0;
    if (mode === "synth") {
      vol = 0;
    } else if (mode === "original") {
      vol = key === "original" ? 1.0 : 0;
    } else if (mode === "piano") {
      vol = key === "piano" ? 1.0 : 0;
    } else if (mode === "piano_vocals") {
      vol = (key === "piano" || key === "vocals") ? 1.0 : 0;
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
          // Avoid double-playing instrumental when granular instrument stems exist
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
  if (mode === "synth") return [];
  if (mode === "original") return audioEngine.hasTrack("original") ? ["original"] : [];
  if (mode === "piano") return audioEngine.hasTrack("piano") ? ["piano"] : [];
  if (mode === "piano_vocals") return ["piano", "vocals"].filter((k) => audioEngine.hasTrack(k));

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
    synth.ensure();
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

// ---------------- Filtered Notes & Step Grouping ----------------
function getFilteredNotes() {
  if (!state.score || !state.score.notes) return [];
  const cacheKey = `${state.currentProjectId}:${state.handFilter}:${state.transpose}:${state.score.notes.length}`;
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
    { name: "",     intervals: [0, 4, 7] },
    { name: "m",    intervals: [0, 3, 7] },
    { name: "7",    intervals: [0, 4, 7, 10] },
    { name: "maj7", intervals: [0, 4, 7, 11] },
    { name: "m7",   intervals: [0, 3, 7, 10] },
    { name: "sus4", intervals: [0, 5, 7] },
    { name: "sus2", intervals: [0, 2, 7] },
    { name: "dim",  intervals: [0, 3, 6] },
    { name: "aug",  intervals: [0, 4, 8] },
    { name: "5",    intervals: [0, 7] },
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

  // Play crisp piano synth chord if synthAssist or pure synth source is active
  if (state.synthAssist || state.audioSource === "synth") {
    synth.playChord(step.notes, state.speed);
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

function handleUserKeyPress(midi) {
  synth.playNote(midi, 0.75, 0.8);
  state.userPressedMidis.add(midi);
  setTimeout(() => state.userPressedMidis.delete(midi), 320);

  if (state.learningMode === "wait") {
    const step = state.filteredSteps[state.currentStepIndex];
    if (!step) return;
    const required = new Set(step.notes.map((n) => n.midi));
    if (required.has(midi)) {
      state.waitPressedMidis.add(midi);
      updateWaitPills();
      // Check if all required notes of this step have been hit!
      let allHit = true;
      for (const req of required) {
        if (!state.waitPressedMidis.has(req)) {
          allHit = false;
          break;
        }
      }
      if (allHit) {
        synth.playSuccessChime();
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
  }
}

function updateWaitPills() {
  const wrap = document.getElementById("waitProgressPills");
  if (!wrap) return;
  const step = state.filteredSteps[state.currentStepIndex];
  if (!step) {
    wrap.innerHTML = "";
    return;
  }
  wrap.innerHTML = step.notes
    .map((n) => {
      const done = state.waitPressedMidis.has(n.midi);
      return `<span class="wait-pill ${done ? "done" : ""}">${done ? "✓ " : ""}${formatNoteName(n.midi)}</span>`;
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

function updateLiveReadout() {
  const active = getCurrentlyActiveNotes();
  const left = active.filter((n) => n.hand === "left").sort((a, b) => a.midi - b.midi);
  const right = active.filter((n) => n.hand !== "left").sort((a, b) => a.midi - b.midi);

  document.getElementById("liveChord").textContent = detectChordName(active.map((n) => n.midi));
  document.getElementById("liveLeftNotes").innerHTML = left.length
    ? left.map((n) => `<span class="note-pill left">${formatNoteName(n.midi)}</span>`).join("")
    : "—";
  document.getElementById("liveRightNotes").innerHTML = right.length
    ? right.map((n) => `<span class="note-pill right">${formatNoteName(n.midi)}</span>`).join("")
    : "—";

  const total = state.filteredSteps.length;
  const cur = total ? state.currentStepIndex + 1 : 0;
  document.getElementById("liveStepCounter").textContent = `${cur} / ${total}`;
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
    strip.innerHTML = '<span style="color:var(--text-muted);font-size:12px;">Нет распознанных нот для этого проекта.</span>';
    return;
  }

  // Render up to first 600 steps efficiently via fragment
  const frag = document.createDocumentFragment();
  steps.forEach((st, idx) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `step-chip ${idx === state.currentStepIndex ? "active" : ""}`;
    chip.dataset.stepIdx = String(idx);
    const notesStr = st.notes.map((n) => formatNoteName(n.midi, false)).join(" ");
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
      while (state.lastSynthNoteIdx + 1 < notes.length && notes[state.lastSynthNoteIdx + 1].start <= state.currentTime) {
        state.lastSynthNoteIdx++;
        const n = notes[state.lastSynthNoteIdx];
        synth.playNote(n.midi, Math.max(0.2, (n.end - n.start) / state.speed), (n.velocity || 80) / 127);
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
  updateKeyboardOverlay(activeNotes, nextNotes);
  drawFallingPianoRoll();

  const key = `${state.currentStepIndex}:${activeNotes.map((n) => n.midi).join(",")}:${state.notation}`;
  if (key !== _lastReadoutKey) {
    _lastReadoutKey = key;
    updateLiveReadout();
  }

  requestAnimationFrame(renderLoop);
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
          applyZoomMode();
          renderTimelineDensity();
        });
      }
    });
  });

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

  document.getElementById("btnRetranscribe").addEventListener("click", async () => {
    if (!state.currentProjectId) return;
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(state.currentProjectId)}/transcribe`, {
        method: "POST",
      });
      const data = await res.json();
      startJobPolling(data.job.job_id, state.project.title, state.currentProjectId);
      showToast("Запущено распознавание нот пианино...", "success");
    } catch (err) {
      showToast("Ошибка: " + err.message, "error");
    }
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
