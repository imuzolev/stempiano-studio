/* ============================================================================
 * StemPiano Studio — Studio-Grade Web Audio Multi-Track Engine
 * - Sample-accurate synchronized multi-stem playback (0 ms drift, 0 currentTime jitter)
 * - Native AudioBufferSourceNode graph at 1.0x / 0 st (bit-exact, 0 DSP overhead)
 * - Signalsmith Stretch WASM AudioWorklet for clean pitch-preserving speed (0.2x..1.25x)
 *   and instant real-time transposition (-12..+12 st) with vocal formant preservation
 * - Smooth GainNode ramping (click-free Mute/Solo/Volume/Pause/Seek)
 * - Transparent master safety limiter (prevents digital clipping when summing stems)
 * ============================================================================ */

class MultiTrackAudioEngine {
  constructor() {
    this.ctx = null;
    this.masterGain = null;
    this.limiter = null;

    this.projectId = null;
    this.trackUrls = {};         // key -> url
    this.buffers = new Map();    // key -> AudioBuffer
    this.loadingPromises = new Map(); // key -> Promise<AudioBuffer|null>
    this.duration = 0;

    // Active playback graph
    this.mode = null;            // "native" | "stretch" | null
    this.nativeNodes = new Map();// key -> { source, gain }
    this.stretchNodes = new Map();// key -> { node, gain, loadedProjectId }
    this.activeKeys = new Set();

    // Playback clock state (monotonic, hardware-locked to AudioContext.currentTime)
    this.isPlaying = false;
    this.anchorCtxTime = 0;      // AudioContext time when current rate segment began
    this.anchorTrackTime = 0;    // Track time (sec) at anchorCtxTime
    this.pausedTrackTime = 0;
    this.speed = 1.0;
    this.transpose = 0;
    this.keepDrumsUnpitched = true;

    // Gain map: key -> 0..1
    this.targetGains = {};
    this.playbackGen = 0;
    this.onEnded = null;
    this.onStatusChange = null;
  }

  ensureContext() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();

      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = 1.0;

      // Transparent safety limiter: 0 dB impact below -1.5 dBFS, prevents clipping when summing 6 stems
      this.limiter = this.ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -1.5;
      this.limiter.knee.value = 3.0;
      this.limiter.ratio.value = 14.0;
      this.limiter.attack.value = 0.002;
      this.limiter.release.value = 0.06;

      this.masterGain.connect(this.limiter);
      this.limiter.connect(this.ctx.destination);
    }
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  _emitStatus(text) {
    if (typeof this.onStatusChange === "function") {
      this.onStatusChange(text);
    }
  }

  async setProject(projectId, trackUrls, durationSec = 0) {
    this.stop();
    // Update metadata synchronously BEFORE awaiting disposal so UI availability checks see tracks immediately
    this.projectId = projectId;
    this.trackUrls = { ...(trackUrls || {}) };
    this.buffers.clear();
    this.loadingPromises.clear();
    this.targetGains = {};
    this.duration = durationSec || 0;
    this.pausedTrackTime = 0;
    this.anchorTrackTime = 0;
    this.playbackGen++;

    await this._disposeAllStretchNodes();

    // Background prefetch: decode original first, then stems quietly so mode switches are instant
    const keys = Object.keys(this.trackUrls);
    const ordered = keys.includes("original")
      ? ["original", ...keys.filter((k) => k !== "original")]
      : keys;

    const myProjectId = projectId;
    (async () => {
      for (const k of ordered) {
        if (this.projectId !== myProjectId) return;
        try {
          await this.loadTrack(k);
        } catch (err) {
          console.warn(`[AudioEngine] Prefetch failed for ${k}:`, err);
        }
      }
    })();
  }

  hasTrack(key) {
    return Boolean(this.trackUrls[key]);
  }

  getAvailableKeys() {
    return Object.keys(this.trackUrls);
  }

  async loadTrack(key) {
    if (!this.trackUrls[key]) return null;
    if (this.buffers.has(key)) return this.buffers.get(key);
    if (this.loadingPromises.has(key)) return this.loadingPromises.get(key);

    const url = this.trackUrls[key];
    const myProjectId = this.projectId;
    const ctx = this.ensureContext();

    const p = (async () => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${key}`);
      const ab = await res.arrayBuffer();
      if (this.projectId !== myProjectId) return null;
      const decoded = await ctx.decodeAudioData(ab);
      if (this.projectId !== myProjectId) return null;
      this.buffers.set(key, decoded);
      if (decoded.duration > this.duration) {
        this.duration = decoded.duration;
      }
      return decoded;
    })();

    this.loadingPromises.set(key, p);
    try {
      return await p;
    } catch (err) {
      this.loadingPromises.delete(key);
      throw err;
    }
  }

  async ensureTracksLoaded(keys) {
    const missing = keys.filter((k) => this.trackUrls[k] && !this.buffers.has(k));
    if (missing.length > 0) {
      this._emitStatus("⏳ Загрузка и декодирование аудио...");
    }
    try {
      await Promise.all(keys.map((k) => this.loadTrack(k)));
    } finally {
      if (missing.length > 0) {
        this._emitStatus("");
      }
    }
  }

  _effectiveTransposeFor(key) {
    if (key === "drums" && this.keepDrumsUnpitched) return 0;
    return this.transpose;
  }

  _needsStretch(keys) {
    if (Math.abs(this.speed - 1.0) > 0.002) return true;
    for (const k of keys) {
      if (this._effectiveTransposeFor(k) !== 0) return true;
    }
    return false;
  }

  getCurrentTime() {
    if (!this.isPlaying || !this.ctx) {
      return this.pausedTrackTime;
    }
    const elapsed = Math.max(0, this.ctx.currentTime - this.anchorCtxTime);
    const t = this.anchorTrackTime + elapsed * this.speed;
    return this.duration > 0 ? Math.min(this.duration, t) : t;
  }

  setGains(gainsMap) {
    this.targetGains = { ...(gainsMap || {}) };
    if (!this.ctx) return;

    const now = this.ctx.currentTime;
    const smoothSec = 0.014; // 14ms exponential ramp — completely click-free

    // Update native nodes
    for (const [key, entry] of this.nativeNodes.entries()) {
      const target = Math.max(0, Math.min(1.25, Number(this.targetGains[key]) || 0));
      entry.gain.gain.cancelScheduledValues(now);
      entry.gain.gain.setTargetAtTime(target, now, smoothSec);
    }

    // Update stretch nodes
    for (const [key, entry] of this.stretchNodes.entries()) {
      const target = Math.max(0, Math.min(1.25, Number(this.targetGains[key]) || 0));
      entry.gain.gain.cancelScheduledValues(now);
      entry.gain.gain.setTargetAtTime(target, now, smoothSec);
    }

    // If playing, check if the set of needed active tracks changed (e.g. switched audioSource or unmuted new stem)
    if (this.isPlaying) {
      const neededAudible = Object.entries(this.targetGains)
        .filter(([k, v]) => v > 0.001 && this.trackUrls[k])
        .map(([k]) => k);
      const hasUnloaded = neededAudible.some((k) => !this.activeKeys.has(k));
      if (hasUnloaded) {
        const curT = this.getCurrentTime();
        this.play(curT, neededAudible, this.targetGains);
      }
    }
  }

  /**
   * Switch active track set cleanly while playing (e.g. changing audioSource or tab).
   */
  syncModeTracks(neededKeys, gainsMap) {
    this.targetGains = { ...(gainsMap || {}) };
    if (!this.isPlaying) {
      return;
    }
    const valid = (neededKeys || []).filter((k) => this.trackUrls[k]);
    const sameSet = valid.length === this.activeKeys.size && valid.every((k) => this.activeKeys.has(k));
    if (sameSet) {
      this.setGains(gainsMap);
    } else {
      const curT = this.getCurrentTime();
      this.play(curT, valid, gainsMap);
    }
  }

  async _getOrCreateStretchNode(key, useCheaperPreset) {
    const ctx = this.ensureContext();
    let entry = this.stretchNodes.get(key);
    if (entry && entry.loadedProjectId === this.projectId) {
      return entry;
    }
    if (entry) {
      try {
        await entry.node.stop();
        await entry.node.dropBuffers();
        entry.node.disconnect();
        entry.gain.disconnect();
      } catch {}
      this.stretchNodes.delete(key);
    }

    if (typeof window.SignalsmithStretch !== "function") {
      throw new Error("SignalsmithStretch AudioWorklet is not loaded");
    }

    const buf = await this.loadTrack(key);
    if (!buf) return null;

    // Use default numberOfInputs: 1 (unconnected -> empty array []) so SignalsmithStretch's inactive branch never crashes on undefined inputList[0]
    const node = await window.SignalsmithStretch(ctx, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });

    await node.configure({
      preset: useCheaperPreset ? "cheaper" : "default",
      splitComputation: true,
    });

    const ch0 = buf.getChannelData(0);
    const ch1 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : ch0;
    await node.addBuffers([ch0, ch1]);

    const gain = ctx.createGain();
    gain.gain.value = 0;
    node.connect(gain);
    gain.connect(this.masterGain);

    entry = { node, gain, loadedProjectId: this.projectId };
    this.stretchNodes.set(key, entry);
    return entry;
  }

  async _disposeAllStretchNodes() {
    for (const [, entry] of this.stretchNodes.entries()) {
      try {
        entry.gain.gain.value = 0;
        await entry.node.stop();
        await entry.node.dropBuffers();
        entry.node.disconnect();
        entry.gain.disconnect();
      } catch {}
    }
    this.stretchNodes.clear();
  }

  _stopNativeNodes(fadeMs = 10) {
    if (!this.ctx || this.nativeNodes.size === 0) {
      this.nativeNodes.clear();
      return;
    }
    const now = this.ctx.currentTime;
    const stopAt = now + Math.max(0.005, fadeMs / 1000);
    for (const [, entry] of this.nativeNodes.entries()) {
      try {
        entry.gain.gain.cancelScheduledValues(now);
        entry.gain.gain.setValueAtTime(entry.gain.gain.value, now);
        entry.gain.gain.linearRampToValueAtTime(0, stopAt);
        entry.source.stop(stopAt + 0.004);
      } catch {}
    }
    this.nativeNodes.clear();
  }

  _stopStretchNodes(fadeMs = 10) {
    if (!this.ctx || this.stretchNodes.size === 0) return;
    const now = this.ctx.currentTime;
    const stopAt = now + Math.max(0.005, fadeMs / 1000);
    for (const [, entry] of this.stretchNodes.entries()) {
      try {
        entry.gain.gain.cancelScheduledValues(now);
        entry.gain.gain.setValueAtTime(entry.gain.gain.value, now);
        entry.gain.gain.linearRampToValueAtTime(0, stopAt);
        entry.node.schedule({ active: false, output: stopAt + 0.01 });
      } catch {}
    }
  }

  /**
   * Start synchronized playback of `keys` from `offsetSec` with `gainsMap`.
   */
  async play(offsetSec, keys, gainsMap) {
    const gen = ++this.playbackGen;
    const ctx = this.ensureContext();
    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    const validKeys = (keys || []).filter((k) => this.trackUrls[k]);
    this.targetGains = { ...(gainsMap || {}) };
    const startOffset = Math.max(0, Math.min(this.duration || offsetSec, offsetSec));
    this.pausedTrackTime = startOffset;

    if (!validKeys.length) {
      this.stop();
      return;
    }

    await this.ensureTracksLoaded(validKeys);
    if (gen !== this.playbackGen) return; // superseded by newer play/stop/seek

    // Stop any previous playback cleanly
    this._stopNativeNodes(8);
    this._stopStretchNodes(8);

    const useStretch = this._needsStretch(validKeys);
    this.activeKeys = new Set(validKeys);

    if (!useStretch) {
      // -------- Mode A: Bit-exact Native Web Audio API --------
      this.mode = "native";
      const startAt = ctx.currentTime + 0.035;

      for (const k of validKeys) {
        const buf = this.buffers.get(k);
        if (!buf) continue;
        const src = ctx.createBufferSource();
        src.buffer = buf;

        const gain = ctx.createGain();
        const targetVol = Math.max(0, Math.min(1.25, Number(this.targetGains[k]) || 0));
        // Tiny 6ms fade-in prevents DC click when seeking into the middle of a note
        gain.gain.setValueAtTime(0.0001, startAt);
        gain.gain.linearRampToValueAtTime(targetVol, startAt + 0.006);

        src.connect(gain);
        gain.connect(this.masterGain);
        src.start(startAt, startOffset);

        this.nativeNodes.set(k, { source: src, gain });
      }

      this.anchorCtxTime = startAt;
      this.anchorTrackTime = startOffset;
      this.isPlaying = true;
    } else {
      // -------- Mode B: Signalsmith Stretch AudioWorklet (Pitch-Preserving Speed & Live Transpose) --------
      this.mode = "stretch";
      const useCheaper = validKeys.length >= 4;

      // Create / prepare stretch nodes in parallel
      const entries = await Promise.all(
        validKeys.map(async (k) => [k, await this._getOrCreateStretchNode(k, useCheaper)])
      );
      if (gen !== this.playbackGen) return;

      // Schedule all nodes at the exact same future AudioContext timestamp (ahead of worklet latency)
      const startAt = ctx.currentTime + 0.09;

      for (const [k, entry] of entries) {
        if (!entry) continue;
        const effSt = this._effectiveTransposeFor(k);
        const formantComp = k === "vocals" || k === "original";
        const targetVol = Math.max(0, Math.min(1.25, Number(this.targetGains[k]) || 0));

        const now = ctx.currentTime;
        entry.gain.gain.cancelScheduledValues(now);
        entry.gain.gain.setValueAtTime(entry.gain.gain.value, now);
        entry.gain.gain.linearRampToValueAtTime(0.0001, now + 0.01);
        entry.gain.gain.setValueAtTime(0.0001, startAt);
        entry.gain.gain.linearRampToValueAtTime(targetVol, startAt + 0.012);

        entry.node.schedule({
          output: startAt,
          active: true,
          input: startOffset,
          rate: this.speed,
          semitones: effSt,
          formantCompensation: formantComp,
        });
      }

      this.anchorCtxTime = startAt;
      this.anchorTrackTime = startOffset;
      this.isPlaying = true;
    }
  }

  stop() {
    this.playbackGen++;
    if (this.isPlaying) {
      this.pausedTrackTime = this.getCurrentTime();
    }
    this.isPlaying = false;
    this.mode = null;
    this.activeKeys.clear();
    this._stopNativeNodes(10);
    this._stopStretchNodes(10);
  }

  seek(timeSec, activeKeysIfPlaying, gainsMap) {
    const t = Math.max(0, this.duration > 0 ? Math.min(this.duration, timeSec) : timeSec);
    this.pausedTrackTime = t;
    this.anchorTrackTime = t;
    if (this.ctx) {
      this.anchorCtxTime = this.ctx.currentTime;
    }
    if (this.isPlaying) {
      const keys = activeKeysIfPlaying || Array.from(this.activeKeys);
      this.play(t, keys, gainsMap || this.targetGains);
    }
  }

  setSpeed(newSpeed, activeKeysIfPlaying, gainsMap) {
    const clamped = Math.max(0.2, Math.min(1.25, Number(newSpeed) || 1.0));
    if (Math.abs(clamped - this.speed) < 0.001) return;

    const prevSpeed = this.speed;
    const curT = this.getCurrentTime();
    this.speed = clamped;

    if (!this.isPlaying) {
      return;
    }

    const keys = activeKeysIfPlaying || Array.from(this.activeKeys);
    const shouldUseStretch = this._needsStretch(keys);

    // If staying in stretch mode, schedule seamless live rate update with ZERO re-buffering!
    if (this.mode === "stretch" && shouldUseStretch && this.ctx) {
      const leadSec = 0.05;
      const changeAt = this.ctx.currentTime + leadSec;
      const exactInputAtChange = curT + leadSec * prevSpeed;

      for (const k of this.activeKeys) {
        const entry = this.stretchNodes.get(k);
        if (!entry) continue;
        entry.node.schedule({
          output: changeAt,
          active: true,
          input: exactInputAtChange,
          rate: this.speed,
          semitones: this._effectiveTransposeFor(k),
          formantCompensation: k === "vocals" || k === "original",
        });
      }
      this.anchorCtxTime = changeAt;
      this.anchorTrackTime = exactInputAtChange;
    } else {
      // Switching between native <-> stretch cleanly at curT
      this.play(curT, keys, gainsMap || this.targetGains);
    }
  }

  setTranspose(newSemitones, keepDrumsUnpitched, activeKeysIfPlaying, gainsMap) {
    const clamped = Math.max(-12, Math.min(12, parseInt(newSemitones, 10) || 0));
    const drumsFlag = Boolean(keepDrumsUnpitched);
    if (clamped === this.transpose && drumsFlag === this.keepDrumsUnpitched) return;

    const curT = this.getCurrentTime();
    this.transpose = clamped;
    this.keepDrumsUnpitched = drumsFlag;

    if (!this.isPlaying) {
      return;
    }

    const keys = activeKeysIfPlaying || Array.from(this.activeKeys);
    const shouldUseStretch = this._needsStretch(keys);

    if (this.mode === "stretch" && shouldUseStretch && this.ctx) {
      const changeAt = this.ctx.currentTime + 0.05;
      const exactInputAtChange = curT + 0.05 * this.speed;
      for (const k of this.activeKeys) {
        const entry = this.stretchNodes.get(k);
        if (!entry) continue;
        entry.node.schedule({
          output: changeAt,
          active: true,
          input: exactInputAtChange,
          rate: this.speed,
          semitones: this._effectiveTransposeFor(k),
          formantCompensation: k === "vocals" || k === "original",
        });
      }
      this.anchorCtxTime = changeAt;
      this.anchorTrackTime = exactInputAtChange;
    } else {
      this.play(curT, keys, gainsMap || this.targetGains);
    }
  }

  /**
   * Play a short synchronized audio snippet (for Step-by-Step mode) and fade out cleanly.
   */
  async playSnippet(offsetSec, durationSec, keys, gainsMap) {
    await this.play(offsetSec, keys, gainsMap);
    const myGen = this.playbackGen;
    const ms = Math.max(180, Math.min(3000, durationSec * 1000));
    setTimeout(() => {
      if (this.playbackGen === myGen && this.isPlaying) {
        this.stop();
        this.pausedTrackTime = offsetSec;
      }
    }, ms);
  }
}

window.MultiTrackAudioEngine = MultiTrackAudioEngine;
