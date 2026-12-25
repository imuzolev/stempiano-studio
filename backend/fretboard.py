"""Neural + DSP Guitar (6-string) & Bass (4-string) Transcription and Viterbi Fretboard Optimizer.

Compatible with Python 3.13+ on Windows without TensorFlow:
- Primary polyphonic pitch/onset model: Spotify Basic Pitch ONNX (`basic_pitch_nmp.onnx`) via `onnxruntime`
- Bass fundamental & harmonic resolver: CQT sub-harmonic energy verification + monophonic/dyad cleanup
- Pure DSP fallback: Harmonic-CQT (guitar) and pYIN + onset segmentation (bass) if ONNX is unavailable
- Dynamic Programming (Viterbi) fretboard position & left-hand finger optimizer (`string`, `fret`, `finger`, `technique`)
"""

from __future__ import annotations

import json
import logging
import urllib.request
from pathlib import Path
from typing import Any, Callable

import librosa
import numpy as np
import pretty_midi
import scipy.ndimage
import scipy.signal
import soundfile as sf
import soxr

from backend.jobs import MODELS_DIR
from backend.keyboard_map import midi_to_names
from backend.transcriber import estimate_bpm, estimate_key_signature

logger = logging.getLogger(__name__)
ProgressCallback = Callable[[int, str], None]

# Standard Tunings: string number 1 (thinnest / highest pitch) .. N (thickest / lowest pitch)
GUITAR_TUNING: list[tuple[int, int]] = [
    (1, 64),  # E4
    (2, 59),  # B3
    (3, 55),  # G3
    (4, 50),  # D3
    (5, 45),  # A2
    (6, 40),  # E2
]
GUITAR_MAX_FRET = 22
GUITAR_MIDI_MIN = 40  # E2
GUITAR_MIDI_MAX = 86  # D6 (E4 + 22)
GUITAR_MIDI_PROGRAM = 25  # Acoustic Guitar (steel)

BASS_TUNING: list[tuple[int, int]] = [
    (1, 43),  # G2
    (2, 38),  # D2
    (3, 33),  # A1
    (4, 28),  # E1
]
BASS_MAX_FRET = 20
BASS_MIDI_MIN = 28  # E1
BASS_MIDI_MAX = 67  # G4 (G2 + 20)
BASS_MIDI_PROGRAM = 33  # Electric Bass (finger)

# Basic Pitch ONNX constants
BP_SR = 22050
BP_HOP = 256
BP_WINDOW_SAMPLES = 43844
BP_ANNOT_FRAMES = 172
BP_OVERLAP_HALF_FRAMES = 15  # 15 left + 15 right = 30 overlapping frames
BP_INNER_FRAMES = BP_ANNOT_FRAMES - 2 * BP_OVERLAP_HALF_FRAMES  # 142 frames = 36352 samples
BP_MIDI_OFFSET = 21  # Bin 0 = A0 (MIDI 21) .. Bin 87 = C8 (MIDI 108)
BP_ONNX_FILENAME = "basic_pitch_nmp.onnx"
BP_ONNX_URL = (
    "https://raw.githubusercontent.com/spotify/basic-pitch/main/"
    "basic_pitch/saved_models/icassp_2022/nmp.onnx"
)

_ORT_SESSION: Any = None


def _get_basic_pitch_session() -> Any | None:
    """Load and cache the lightweight 230 KB Basic Pitch ONNX session via onnxruntime."""
    global _ORT_SESSION
    if _ORT_SESSION is not None:
        return _ORT_SESSION

    try:
        import onnxruntime as ort
    except Exception as exc:
        logger.warning("onnxruntime unavailable (%s); using DSP transcription fallback", exc)
        return None

    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    onnx_path = MODELS_DIR / BP_ONNX_FILENAME

    if not onnx_path.exists() or onnx_path.stat().st_size < 50_000:
        try:
            logger.info("Downloading Basic Pitch ONNX weights (%s)...", BP_ONNX_URL)
            tmp_path = onnx_path.with_suffix(".tmp.onnx")
            req = urllib.request.Request(BP_ONNX_URL, headers={"User-Agent": "StemPianoStudio/2.0"})
            with urllib.request.urlopen(req, timeout=20) as resp:
                data = resp.read()
            if len(data) >= 100_000:
                tmp_path.write_bytes(data)
                tmp_path.replace(onnx_path)
        except Exception as exc:
            logger.warning("Could not download %s (%s); falling back to DSP transcriber", BP_ONNX_FILENAME, exc)
            return None

    try:
        sess_opts = ort.SessionOptions()
        sess_opts.intra_op_num_threads = 4
        sess_opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        _ORT_SESSION = ort.InferenceSession(
            str(onnx_path),
            sess_options=sess_opts,
            providers=["CPUExecutionProvider"],
        )
        return _ORT_SESSION
    except Exception as exc:
        logger.warning("Failed to load ONNX session %s (%s)", onnx_path, exc)
        return None


def _load_mono_22k(audio_path: Path, lowpass_hz: float | None = None, highpass_hz: float | None = None) -> np.ndarray:
    """Load audio as mono float32 resampled cleanly to 22050 Hz with optional zero-phase filtering."""
    audio, sr = sf.read(str(audio_path), dtype="float32", always_2d=True)
    mono = np.mean(audio, axis=1, dtype=np.float32)
    if sr != BP_SR:
        mono = soxr.resample(mono, sr, BP_SR).astype(np.float32)

    nyq = 0.5 * BP_SR
    if highpass_hz is not None and 10.0 < highpass_hz < nyq * 0.9:
        sos = scipy.signal.butter(3, highpass_hz / nyq, btype="highpass", output="sos")
        mono = scipy.signal.sosfiltfilt(sos, mono).astype(np.float32)
    if lowpass_hz is not None and 40.0 < lowpass_hz < nyq * 0.95:
        sos = scipy.signal.butter(4, lowpass_hz / nyq, btype="lowpass", output="sos")
        mono = scipy.signal.sosfiltfilt(sos, mono).astype(np.float32)
    return np.ascontiguousarray(mono, dtype=np.float32)


def _compute_frame_rms_db(y22: np.ndarray, n_frames: int) -> np.ndarray:
    """Compute per-frame (hop=256) RMS in dBFS to gate silent stem sections cleanly."""
    frame_len = 1024
    padded = np.pad(y22, (frame_len // 2, frame_len // 2 + BP_HOP * 2), mode="constant")
    sq = padded.astype(np.float64) ** 2
    csum = np.concatenate([[0.0], np.cumsum(sq)])
    starts = np.arange(n_frames) * BP_HOP
    ends = np.minimum(len(sq), starts + frame_len)
    means = (csum[ends] - csum[starts]) / np.maximum(1, ends - starts)
    rms = np.sqrt(np.maximum(0.0, means))
    return 20.0 * np.log10(rms + 1e-10)


def _run_basic_pitch_activations(
    y22: np.ndarray,
    progress_cb: ProgressCallback | None = None,
    pct_start: int = 82,
    pct_end: int = 90,
    label: str = "Basic Pitch ONNX",
) -> tuple[np.ndarray, np.ndarray] | None:
    """Run Basic Pitch ONNX over 22.05 kHz mono audio, returning `(onsets, notes)` of shape `(T, 88)`."""
    session = _get_basic_pitch_session()
    if session is None:
        return None

    peak = float(np.max(np.abs(y22))) if len(y22) else 0.0
    if peak < 1e-5:
        n_total = max(1, int(np.ceil(len(y22) / BP_HOP)))
        zeros = np.zeros((n_total, 88), dtype=np.float32)
        return zeros, zeros

    # Normalize audio to clean working level for Basic Pitch neural network while preserving true RMS gate
    y_norm = (y22 / max(peak, 1e-4) * 0.85).astype(np.float32)

    hop_samples = BP_INNER_FRAMES * BP_HOP  # 142 * 256 = 36352
    left_pad = BP_OVERLAP_HALF_FRAMES * BP_HOP  # 15 * 256 = 3840
    n_win = max(1, int(np.ceil(len(y_norm) / hop_samples)))
    needed_len = (n_win - 1) * hop_samples + BP_WINDOW_SAMPLES
    right_pad = max(0, needed_len - (len(y_norm) + left_pad))
    padded = np.pad(y_norm, (left_pad, right_pad), mode="constant")

    windows = np.stack(
        [padded[i * hop_samples : i * hop_samples + BP_WINDOW_SAMPLES] for i in range(n_win)],
        axis=0,
    )[..., np.newaxis]

    inp_name = session.get_inputs()[0].name
    onset_chunks: list[np.ndarray] = []
    note_chunks: list[np.ndarray] = []

    batch_size = 16
    for b in range(0, n_win, batch_size):
        batch = windows[b : b + batch_size]
        outs = session.run(None, {inp_name: batch})
        # Output 0: onsets (B, 172, 88), Output 1: notes (B, 172, 88), Output 2: contours (B, 172, 264)
        o_blk = outs[0][:, BP_OVERLAP_HALF_FRAMES : BP_OVERLAP_HALF_FRAMES + BP_INNER_FRAMES, :]
        n_blk = outs[1][:, BP_OVERLAP_HALF_FRAMES : BP_OVERLAP_HALF_FRAMES + BP_INNER_FRAMES, :]
        onset_chunks.append(o_blk)
        note_chunks.append(n_blk)
        if progress_cb:
            frac = min(1.0, (b + len(batch)) / max(1, n_win))
            pct = pct_start + int(frac * (pct_end - pct_start))
            progress_cb(pct, f"{label}: нейросетевой анализ партитуры ({int(frac * 100)}%)...")

    onsets = np.concatenate(onset_chunks, axis=0).reshape(-1, 88)
    notes = np.concatenate(note_chunks, axis=0).reshape(-1, 88)

    exact_frames = max(1, int(np.ceil(len(y22) / BP_HOP)))
    onsets = onsets[:exact_frames].copy()
    notes = notes[:exact_frames].copy()

    # Silence gate: zero out activations where actual audio stem is silent (<-60 dBFS or >42 dB below stem peak)
    rms_db = _compute_frame_rms_db(y22, exact_frames)
    max_rms_db = float(np.max(rms_db)) if len(rms_db) else -100.0
    gate_thresh_db = max(-60.0, max_rms_db - 42.0)
    silent_mask = rms_db < gate_thresh_db
    onsets[silent_mask, :] = 0.0
    notes[silent_mask, :] = 0.0

    return onsets, notes


def _activations_to_raw_notes(
    onsets: np.ndarray,
    notes: np.ndarray,
    rms_db: np.ndarray,
    duration: float,
    *,
    midi_min: int,
    midi_max: int,
    onset_thresh: float = 0.45,
    frame_thresh: float = 0.30,
    min_note_dur: float = 0.058,
    allow_energy_onsets: bool = True,
) -> list[dict[str, Any]]:
    """Extract note events (midi, start, end, velocity, confidence) from Basic Pitch activations."""
    n_frames = notes.shape[0]
    if n_frames < 3:
        return []

    frame_sec = BP_HOP / float(BP_SR)  # ~0.01161 s
    min_frames = max(3, int(np.ceil(min_note_dur / frame_sec)))
    max_rms_db = float(np.max(rms_db)) if len(rms_db) else -20.0

    # Combine explicit onset head with sharp positive rises in note frame probability
    diff_note = np.zeros_like(notes)
    diff_note[1:] = np.maximum(0.0, notes[1:] - notes[:-1])
    combined_onset = np.maximum(onsets, np.where(notes > frame_thresh + 0.12, diff_note * 1.15, 0.0))

    bin_min = max(0, midi_min - BP_MIDI_OFFSET)
    bin_max = min(87, midi_max - BP_MIDI_OFFSET)

    extracted: list[dict[str, Any]] = []

    for b in range(bin_min, bin_max + 1):
        midi_pitch = b + BP_MIDI_OFFSET
        o_col = combined_onset[:, b]
        n_col = notes[:, b]

        # Local maxima along time for onset peaks
        is_peak = np.zeros(n_frames, dtype=bool)
        if n_frames > 2:
            is_peak[1:-1] = (o_col[1:-1] >= onset_thresh) & (o_col[1:-1] >= o_col[:-2]) & (o_col[1:-1] >= o_col[2:])
            is_peak[0] = o_col[0] >= onset_thresh

        if allow_energy_onsets:
            # Catch smooth legato entries where frame probability rises strongly without percussive transient
            legato_entry = np.zeros(n_frames, dtype=bool)
            legato_entry[2:] = (
                (n_col[2:] >= frame_thresh + 0.22)
                & (n_col[:-2] < frame_thresh * 0.65)
                & (~is_peak[1:-1])
            )
            is_peak |= legato_entry

        peak_indices = np.flatnonzero(is_peak)
        if len(peak_indices) == 0:
            continue

        occupied_until = -1
        for idx_i, start_f in enumerate(peak_indices):
            start_f = int(start_f)
            if start_f <= occupied_until:
                continue

            next_peak_f = int(peak_indices[idx_i + 1]) if idx_i + 1 < len(peak_indices) else n_frames
            end_f = start_f + 1
            gap_tolerance = 2  # bridge up to ~23ms micro-dip
            dips = 0

            while end_f < n_frames:
                # Stop if another distinct re-pluck peak happens on this same pitch
                if end_f >= start_f + min_frames and end_f == next_peak_f and o_col[end_f] >= onset_thresh + 0.06:
                    break
                if n_col[end_f] >= frame_thresh:
                    dips = 0
                    end_f += 1
                else:
                    dips += 1
                    if dips > gap_tolerance:
                        end_f -= dips - 1
                        break
                    end_f += 1

            # Trim trailing sub-threshold frames
            while end_f > start_f + 1 and n_col[end_f - 1] < frame_thresh:
                end_f -= 1

            if end_f - start_f < min_frames:
                continue

            conf = float(np.max(n_col[start_f:end_f]))
            onset_conf = float(o_col[start_f])
            if conf < frame_thresh + 0.04 and onset_conf < onset_thresh + 0.05:
                continue

            st_sec = max(0.0, (start_f + 0.5) * frame_sec)
            en_sec = (end_f + 0.5) * frame_sec
            if duration > 0:
                en_sec = min(duration, en_sec)
            if en_sec - st_sec < min_note_dur:
                continue

            seg_rms = float(np.max(rms_db[start_f:end_f]))
            rel_level = np.clip((seg_rms - (max_rms_db - 34.0)) / 34.0, 0.0, 1.0)
            vel = int(np.clip(34 + 52 * conf + 28 * rel_level, 28, 118))

            extracted.append(
                {
                    "midi": int(midi_pitch),
                    "start": round(st_sec, 3),
                    "end": round(en_sec, 3),
                    "velocity": vel,
                    "confidence": round(0.6 * conf + 0.4 * onset_conf, 4),
                    "onset_conf": round(onset_conf, 4),
                }
            )
            occupied_until = end_f - 1

    extracted.sort(key=lambda x: (x["start"], x["midi"], -x["velocity"]))
    return extracted


# ============================================================================
# DSP Fallbacks (Guaranteed offline operation even if ONNX runtime is absent)
# ============================================================================
def _dsp_transcribe_bass(y22: np.ndarray, duration: float) -> list[dict[str, Any]]:
    """Monophonic pYIN + onset-segmented bass fallback transcriber."""
    if len(y22) < BP_SR // 4 or float(np.max(np.abs(y22))) < 1e-4:
        return []
    f0, voiced_flag, voiced_prob = librosa.pyin(
        y22,
        fmin=librosa.note_to_hz("E1"),
        fmax=librosa.note_to_hz("G4"),
        sr=BP_SR,
        hop_length=BP_HOP,
    )
    rms_db = _compute_frame_rms_db(y22, len(f0))
    gate_db = max(-58.0, float(np.max(rms_db)) - 38.0)
    valid = (~np.isnan(f0)) & voiced_flag & (rms_db >= gate_db)
    midi_track = np.where(valid, np.round(librosa.hz_to_midi(np.where(valid, f0, 41.2))), 0).astype(int)

    # Break notes at pitch changes or onset peaks
    onset_frames = set(
        int(x)
        for x in librosa.onset.onset_detect(y=y22, sr=BP_SR, hop_length=BP_HOP, backtrack=True, units="frames")
    )
    frame_sec = BP_HOP / float(BP_SR)
    notes: list[dict[str, Any]] = []
    cur_midi = 0
    start_f = 0

    def flush(end_f: int) -> None:
        if cur_midi < BASS_MIDI_MIN or cur_midi > BASS_MIDI_MAX:
            return
        st = start_f * frame_sec
        en = min(duration if duration > 0 else end_f * frame_sec, end_f * frame_sec)
        if en - st >= 0.06:
            prob = float(np.nanmean(voiced_prob[start_f:end_f])) if end_f > start_f else 0.7
            vel = int(np.clip(48 + prob * 58, 35, 115))
            notes.append(
                {
                    "midi": int(cur_midi),
                    "start": round(st, 3),
                    "end": round(en, 3),
                    "velocity": vel,
                    "confidence": round(prob, 3),
                    "onset_conf": round(prob, 3),
                }
            )

    for f_i, m_val in enumerate(midi_track):
        re_attack = f_i in onset_frames and cur_midi > 0 and (f_i - start_f) >= 5
        if m_val != cur_midi or re_attack:
            if cur_midi > 0:
                flush(f_i)
            cur_midi = int(m_val)
            start_f = f_i
    if cur_midi > 0:
        flush(len(midi_track))
    return notes


def _dsp_transcribe_guitar(y22: np.ndarray, duration: float) -> list[dict[str, Any]]:
    """Harmonic-suppressed CQT polyphonic guitar fallback transcriber."""
    if len(y22) < BP_SR // 4 or float(np.max(np.abs(y22))) < 1e-4:
        return []
    n_bins = GUITAR_MIDI_MAX - GUITAR_MIDI_MIN + 1  # 47 semitones (E2..D6)
    cqt = np.abs(
        librosa.cqt(
            y22,
            sr=BP_SR,
            hop_length=BP_HOP,
            fmin=librosa.midi_to_hz(GUITAR_MIDI_MIN),
            n_bins=n_bins,
            bins_per_octave=12,
        )
    )
    # Subtract 2nd (+12) and 3rd (+19) harmonic bleed so chords stay clean
    clean = cqt.copy()
    if n_bins > 12:
        clean[12:] = np.maximum(0.0, clean[12:] - 0.42 * cqt[:-12])
    if n_bins > 19:
        clean[19:] = np.maximum(0.0, clean[19:] - 0.25 * cqt[:-19])

    db = librosa.amplitude_to_db(clean + 1e-9, ref=np.max)
    frame_sec = BP_HOP / float(BP_SR)
    thresh = -24.5
    notes: list[dict[str, Any]] = []

    for b in range(n_bins):
        midi_num = GUITAR_MIDI_MIN + b
        active = db[b] > thresh
        in_note = False
        st_f = 0
        for f_i, val in enumerate(active):
            if val and not in_note:
                in_note = True
                st_f = f_i
            elif not val and in_note:
                in_note = False
                st = st_f * frame_sec
                en = min(duration if duration > 0 else f_i * frame_sec, f_i * frame_sec)
                if en - st >= 0.065:
                    pk = float(np.max(db[b, st_f:f_i]))
                    vel = int(np.clip(45 + (pk - thresh) * 2.6, 32, 114))
                    notes.append(
                        {
                            "midi": midi_num,
                            "start": round(st, 3),
                            "end": round(en, 3),
                            "velocity": vel,
                            "confidence": 0.65,
                            "onset_conf": 0.65,
                        }
                    )
        if in_note:
            st = st_f * frame_sec
            en = min(duration if duration > 0 else len(active) * frame_sec, len(active) * frame_sec)
            if en - st >= 0.065:
                notes.append(
                    {
                        "midi": midi_num,
                        "start": round(st, 3),
                        "end": round(en, 3),
                        "velocity": 72,
                        "confidence": 0.6,
                        "onset_conf": 0.6,
                    }
                )
    notes.sort(key=lambda x: (x["start"], x["midi"]))
    return notes


# ============================================================================
# Musical Post-Processing for Bass & Guitar
# ============================================================================
def _refine_bass_notes(raw_notes: list[dict[str, Any]], y22: np.ndarray, duration: float) -> list[dict[str, Any]]:
    """
    Resolve bass overtone octaves using physical CQT sub-harmonic energy verification,
    suppress octave jump glitches, and produce a tight monophonic / occasional-dyad bass line.
    """
    if not raw_notes:
        return []

    # CQT from C1 (MIDI 24) to B4 (MIDI 71) -> 48 semitone bins for physical sub-harmonic check
    cqt_min_midi = 24
    cqt_bins = 48
    cqt = np.abs(
        librosa.cqt(
            y22,
            sr=BP_SR,
            hop_length=BP_HOP,
            fmin=librosa.midi_to_hz(cqt_min_midi),
            n_bins=cqt_bins,
            bins_per_octave=12,
        )
    )
    cqt_db = librosa.amplitude_to_db(cqt + 1e-9, ref=np.max)
    frame_sec = BP_HOP / float(BP_SR)
    n_cqt_frames = cqt_db.shape[1]

    def band_energy_db(midi_val: int, t0: float, t1: float) -> float:
        b = midi_val - cqt_min_midi
        if b < 0 or b >= cqt_bins:
            return -100.0
        f0 = max(0, min(n_cqt_frames - 1, int(t0 / frame_sec)))
        f1 = max(f0 + 1, min(n_cqt_frames, int(np.ceil(t1 / frame_sec))))
        return float(np.percentile(cqt_db[b, f0:f1], 75))

    # Step 1: Resolve true fundamental octave for each candidate note
    resolved: list[dict[str, Any]] = []
    for n in raw_notes:
        m = int(n["midi"])
        st, en = float(n["start"]), float(n["end"])
        if en - st < 0.055:
            continue

        # Check if detected pitch is actually the 2nd (+12) or 4th (+24) harmonic of a deeper bass note
        while m - 12 >= BASS_MIDI_MIN:
            e_cur = band_energy_db(m, st, en)
            e_sub = band_energy_db(m - 12, st, en)
            # A plucked string at pitch m produces NO sub-harmonic at m-12;
            # significant energy at m-12 means the string's true fundamental is m-12!
            if e_sub >= e_cur - 13.5 and e_sub > -44.0:
                m -= 12
            else:
                break

        if m < BASS_MIDI_MIN:
            while m < BASS_MIDI_MIN:
                m += 12
        if m > BASS_MIDI_MAX:
            # Check if 3rd harmonic (+19 semitones) of a low bass root
            if m - 19 >= BASS_MIDI_MIN and band_energy_db(m - 19, st, en) >= band_energy_db(m, st, en) - 10.0:
                continue
            while m > BASS_MIDI_MAX:
                m -= 12

        item = dict(n)
        item["midi"] = m
        item["fund_db"] = round(band_energy_db(m, st, en), 2)
        if item["fund_db"] < -48.0:
            continue
        resolved.append(item)

    if not resolved:
        return []

    # Step 2: Merge duplicate/overlapping identical pitches starting closely
    resolved.sort(key=lambda x: (x["start"], x["midi"], -x["confidence"]))
    merged: list[dict[str, Any]] = []
    for n in resolved:
        dup = False
        for prev in reversed(merged[-8:]):
            if n["start"] - prev["start"] > 0.065:
                break
            if prev["midi"] == n["midi"]:
                prev["end"] = max(prev["end"], n["end"])
                prev["velocity"] = max(prev["velocity"], n["velocity"])
                prev["confidence"] = max(prev["confidence"], n["confidence"])
                dup = True
                break
        if not dup:
            merged.append(n)

    # Step 3: Cluster simultaneous onsets (within 45 ms) and pick fundamental bass voice
    # (allow rare intentional non-octave dyad only when high-confidence & playable, otherwise monophonic)
    clusters: list[list[dict[str, Any]]] = []
    for n in merged:
        if clusters and n["start"] - clusters[-1][0]["start"] <= 0.045:
            clusters[-1].append(n)
        else:
            clusters.append([n])

    mono_line: list[dict[str, Any]] = []
    for cl in clusters:
        # Score candidates by fundamental energy + neural confidence + low-register bass priority
        cl.sort(
            key=lambda x: (
                x["confidence"] * 1.4
                + (x["fund_db"] + 45.0) * 0.035
                - max(0, x["midi"] - 45) * 0.025
            ),
            reverse=True,
        )
        primary = cl[0]
        # If there's a lower note in the cluster within 12 st that also has strong energy, prefer true root
        for cand in cl[1:]:
            if (
                cand["midi"] == primary["midi"] - 12
                and cand["fund_db"] >= primary["fund_db"] - 11.0
                and cand["confidence"] >= 0.34
            ):
                primary = cand
                break

        # Trim previous note so monophonic bass line doesn't overlap across note changes
        if mono_line:
            prev = mono_line[-1]
            # Suppress brief octave-bounce artifact (<120ms +12st tail of same note)
            if (
                primary["midi"] == prev["midi"] + 12
                and (primary["end"] - primary["start"]) < 0.13
                and primary["start"] < prev["end"] + 0.03
                and primary.get("onset_conf", 0) < 0.58
            ):
                prev["end"] = max(prev["end"], primary["end"])
                continue

            if prev["end"] > primary["start"] - 0.015:
                dt_same = primary["start"] - prev["start"]
                if prev["midi"] == primary["midi"] and (
                    primary.get("onset_conf", 0) < 0.52 or (dt_same < 0.115 and primary.get("onset_conf", 0) < 0.66)
                ):
                    prev["end"] = max(prev["end"], primary["end"])
                    prev["velocity"] = max(prev["velocity"], primary["velocity"])
                    continue
                if prev["end"] > primary["start"]:
                    prev["end"] = round(max(prev["start"] + 0.055, primary["start"] - 0.005), 3)

        if primary["end"] - primary["start"] >= 0.055:
            mono_line.append(primary)

        # Optional rare intentional bass dyad (e.g. tenth/fifth double-stop, NOT octave harmonic)
        for cand in cl[1:]:
            interval = abs(cand["midi"] - primary["midi"])
            if (
                interval not in (0, 12, 19, 24)
                and interval >= 5
                and cand["confidence"] >= 0.72
                and cand.get("onset_conf", 0) >= 0.68
                and cand["midi"] >= 38
            ):
                mono_line.append(cand)
                break

    if duration > 0:
        for n in mono_line:
            n["end"] = round(min(duration, max(n["start"] + 0.06, n["end"])), 3)

    mono_line.sort(key=lambda x: (x["start"], x["midi"]))
    return mono_line


def _refine_guitar_notes(raw_notes: list[dict[str, Any]], duration: float) -> list[dict[str, Any]]:
    """
    Clean polyphonic guitar notes: deduplicate close attacks, suppress weak overtone ghosts,
    trim re-plucked overlapping strings, and cap simultaneous polyphony to <= 6 notes.
    """
    if not raw_notes:
        return []

    raw_notes.sort(key=lambda x: (x["start"], x["midi"], -x["velocity"]))

    # 1. Deduplicate identical pitches starting within 45 ms
    deduped: list[dict[str, Any]] = []
    for n in raw_notes:
        pitch = int(n["midi"])
        if pitch < GUITAR_MIDI_MIN or pitch > GUITAR_MIDI_MAX:
            continue
        if float(n["end"]) - float(n["start"]) < 0.055:
            continue
        dup = False
        for prev in reversed(deduped[-16:]):
            if n["start"] - prev["start"] > 0.045:
                break
            if prev["midi"] == pitch:
                prev["end"] = max(prev["end"], n["end"])
                prev["velocity"] = max(prev["velocity"], n["velocity"])
                prev["confidence"] = max(prev.get("confidence", 0.5), n.get("confidence", 0.5))
                dup = True
                break
        if not dup:
            deduped.append(dict(n))

    # 2. Trim overlapping notes of the exact same MIDI pitch when re-plucked later
    last_by_pitch: dict[int, dict[str, Any]] = {}
    for n in deduped:
        p = n["midi"]
        if p in last_by_pitch:
            prev = last_by_pitch[p]
            if prev["end"] > n["start"]:
                prev["end"] = round(max(prev["start"] + 0.055, n["start"] - 0.005), 3)
        last_by_pitch[p] = n

    # 2.5. Suppress brief high-register pick-transient overtones (p >= C5=72) within ±110 ms of sustained fundamentals
    filtered_harmonics: list[dict[str, Any]] = []
    n_ded = len(deduped)
    for idx_n, n in enumerate(deduped):
        p = n["midi"]
        dur_n = float(n["end"]) - float(n["start"])
        if p >= 72 and dur_n < 0.17:
            is_overtone_blip = False
            j = idx_n - 1
            while j >= 0 and n["start"] - deduped[j]["start"] <= 0.115:
                cand = deduped[j]
                if p - cand["midi"] in (12, 19, 24, 28, 31) and (cand["end"] - cand["start"]) >= max(0.28, dur_n * 2.1):
                    is_overtone_blip = True
                    break
                j -= 1
            if not is_overtone_blip:
                j = idx_n + 1
                while j < n_ded and deduped[j]["start"] - n["start"] <= 0.115:
                    cand = deduped[j]
                    if p - cand["midi"] in (12, 19, 24, 28, 31) and (cand["end"] - cand["start"]) >= max(0.28, dur_n * 2.1):
                        is_overtone_blip = True
                        break
                    j += 1
            if is_overtone_blip:
                continue
        filtered_harmonics.append(n)

    # 3. Group simultaneous/strum attacks (within 65 ms) to suppress overtone transients & limit <= 6 strings
    groups: list[list[dict[str, Any]]] = []
    for n in filtered_harmonics:
        if groups and n["start"] - groups[-1][0]["start"] <= 0.065:
            groups[-1].append(n)
        else:
            groups.append([n])

    cleaned: list[dict[str, Any]] = []
    for grp in groups:
        by_pitch = {n["midi"]: n for n in grp}
        kept: list[dict[str, Any]] = []
        for n in grp:
            p = n["midi"]
            dur_n = float(n["end"]) - float(n["start"])
            # Suppress weak 3rd-harmonic (+19 st) ghost if fundamental is stronger and onset is weak
            fund_19 = by_pitch.get(p - 19)
            if (
                fund_19 is not None
                and n.get("onset_conf", 0.5) < 0.42
                and n.get("confidence", 0.5) < fund_19.get("confidence", 0.7) * 0.65
            ):
                continue
            # Suppress brief high-register pick-transient octave harmonics (p >= C5=72 when p-12 or p-24 rings >2x longer)
            if p >= 72:
                fund_oct = by_pitch.get(p - 12) or by_pitch.get(p - 24)
                if fund_oct is not None:
                    dur_f = float(fund_oct["end"]) - float(fund_oct["start"])
                    if (dur_n < 0.16 and dur_f >= dur_n * 2.2) or (
                        p >= 76 and len(grp) >= 3 and min(x["midi"] for x in grp) <= 55 and dur_n < 0.22
                    ):
                        continue
            kept.append(n)

        # At most 6 notes can be plucked simultaneously on a 6-string guitar
        if len(kept) > 6:
            kept.sort(key=lambda x: (x.get("confidence", 0.5), x["velocity"]), reverse=True)
            kept = kept[:6]
        kept.sort(key=lambda x: x["midi"])
        cleaned.extend(kept)

    if duration > 0:
        for n in cleaned:
            n["end"] = round(min(duration, max(n["start"] + 0.06, n["end"])), 3)

    cleaned.sort(key=lambda x: (x["start"], x["midi"]))
    return cleaned


# ============================================================================
# Viterbi Dynamic Programming Fretboard & Left-Hand Fingering Optimizer
# ============================================================================
def _evaluate_chord_voicing(
    assignment: list[tuple[int, int, int]],
    capo: int = 0,
    is_bass: bool = False,
) -> dict[str, Any] | None:
    """
    Validate anatomical playability of a candidate chord voicing `[(note_idx, string, fret), ...]`
    and assign ergonomic left-hand fingers (`0..4`), barre info, hand position, and intrinsic cost.
    Returns None if physically unplayable by a human left hand.
    """
    open_items = [x for x in assignment if x[2] == capo]
    fretted_items = [x for x in assignment if x[2] > capo]

    fingers: dict[int, int] = {}
    techniques: dict[int, str] = {}
    for n_idx, _s, _f in open_items:
        fingers[n_idx] = 0
        techniques[n_idx] = "open"

    if not fretted_items:
        strings = [x[1] for x in assignment]
        str_span = (max(strings) - min(strings)) if len(strings) > 1 else 0
        cost = -0.45 * len(open_items) + 0.12 * str_span
        return {
            "assignment": assignment,
            "fingers": fingers,
            "techniques": techniques,
            "is_barre": False,
            "barre_fret": None,
            "hand_pos": None,
            "span": 0,
            "cost": cost,
        }

    frets = [x[2] for x in fretted_items]
    min_f = min(frets)
    max_f = max(frets)
    span = max_f - min_f
    if span > 4:
        return None

    if len(fretted_items) == 1:
        n_idx, s_num, f_num = fretted_items[0]
        # Provisional finger (refined in context of Viterbi hand anchor after backtrace)
        fingers[n_idx] = 1 if f_num <= capo + 1 else min(4, max(1, f_num - capo))
        techniques[n_idx] = "pluck"
        high_thick_pen = 0.35 if (not is_bass and s_num >= 5 and f_num > 10) else 0.0
        pos_weight = 0.12 if is_bass else 0.14
        cost = pos_weight * (f_num - capo) + high_thick_pen - 0.35 * len(open_items)
        return {
            "assignment": assignment,
            "fingers": fingers,
            "techniques": techniques,
            "is_barre": False,
            "barre_fret": None,
            "hand_pos": float(f_num),
            "span": 0,
            "cost": cost,
        }

    # Multi-note fretted voicing (2..6 fretted strings)
    at_min = [x for x in fretted_items if x[2] == min_f]
    above_min = [x for x in fretted_items if x[2] > min_f]

    # Check if an index-finger barre at min_f is physically valid
    can_barre = False
    if len(at_min) >= 2 and len(above_min) <= 3:
        barred_strings = [x[1] for x in at_min]
        s_low = min(barred_strings)
        s_high = max(barred_strings)
        # No open string can sit underneath the barred string span [s_low .. s_high]
        trapped_open = any(s_low <= o[1] <= s_high for o in open_items)
        if not trapped_open:
            can_barre = True

    if len(fretted_items) > 4:
        if not can_barre:
            return None
        use_barre = True
    elif can_barre and (len(fretted_items) == 4 and len(at_min) >= 2 and len(above_min) >= 1):
        use_barre = True
    elif can_barre and len(at_min) >= 3 and len(above_min) >= 1:
        use_barre = True
    else:
        use_barre = False

    if not use_barre and len(fretted_items) > 4:
        return None

    if use_barre:
        for n_idx, _s, _f in at_min:
            fingers[n_idx] = 1
            techniques[n_idx] = "barre"
        # Sort remaining fretted notes by (fret ascending, thicker string i.e. higher string number first)
        above_sorted = sorted(above_min, key=lambda x: (x[2], -x[1]))
        if len(above_sorted) == 1:
            n_idx, _s, f_val = above_sorted[0]
            fingers[n_idx] = min(4, 1 + max(1, f_val - min_f))
            techniques[n_idx] = "barre"
        elif len(above_sorted) == 2:
            (i0, _s0, f0), (i1, _s1, f1) = above_sorted
            d0, d1 = f0 - min_f, f1 - min_f
            if d0 >= 2 and d1 >= 2:
                fingers[i0], fingers[i1] = 3, 4
            elif d1 >= 3:
                fingers[i0], fingers[i1] = 2, 4
            else:
                fingers[i0], fingers[i1] = 2, 3
            techniques[i0] = techniques[i1] = "barre"
        elif len(above_sorted) == 3:
            for k_i, (n_idx, _s, _f) in enumerate(above_sorted):
                fingers[n_idx] = 2 + k_i
                techniques[n_idx] = "barre"
    else:
        # Non-barre chord (2..4 fretted notes)
        f_sorted = sorted(fretted_items, key=lambda x: (x[2], -x[1]))
        m = len(f_sorted)
        if m == 2:
            (i0, _s0, f0), (i1, _s1, f1) = f_sorted
            diff = f1 - f0
            fingers[i0] = 1
            fingers[i1] = 2 if diff <= 1 else (3 if diff == 2 else 4)
        elif m == 3:
            (i0, _s0, f0), (i1, _s1, f1), (i2, _s2, f2) = f_sorted
            if f2 - f0 <= 2:
                # Classic compact 3-finger open chords (C, G, D, E, A, Am, Dm)
                if f1 - f0 == 2 and f2 - f0 == 2:
                    # Power chord [root, fifth, octave]: fingers 1, 3, 4!
                    fingers[i0], fingers[i1], fingers[i2] = 1, 3, 4
                else:
                    fingers[i0], fingers[i1], fingers[i2] = 1, 2, 3
            else:
                fingers[i0] = 1
                fingers[i1] = 2 if (f1 - f0) <= 1 else 3
                fingers[i2] = 4
        else:  # m == 4
            for k_i, (n_idx, _s, _f) in enumerate(f_sorted):
                fingers[n_idx] = 1 + k_i

        for n_idx, _s, _f in fretted_items:
            techniques[n_idx] = "strum" if len(assignment) >= 3 else "pluck"

    all_strings = [x[1] for x in assignment]
    str_span = max(all_strings) - min(all_strings)
    # Penalize skipped inner muted strings inside a chord
    skipped_strings = max(0, (str_span + 1) - len(assignment))
    pos = float(min_f)
    pos_weight = 0.13 if is_bass else 0.15
    cost = (
        pos_weight * (pos - capo)
        + 0.46 * span
        + (0.85 if span == 4 else 0.0)
        + 0.18 * str_span
        + 0.42 * skipped_strings
        + (0.52 if use_barre else 0.0)
        - 0.44 * len(open_items)
    )
    # Slight penalty if an open string is thinner than a non-barred high-position chord (>5th fret)
    if open_items and min_f >= capo + 6:
        cost += 0.9 * len(open_items)

    return {
        "assignment": assignment,
        "fingers": fingers,
        "techniques": techniques,
        "is_barre": use_barre,
        "barre_fret": min_f if use_barre else None,
        "hand_pos": pos,
        "span": span,
        "cost": cost,
    }


def _generate_step_voicings(
    step_notes: list[dict[str, Any]],
    tuning: list[tuple[int, int]],
    max_fret: int,
    capo: int = 0,
    is_bass: bool = False,
) -> list[dict[str, Any]]:
    """Generate all anatomically valid fretboard voicings for simultaneous notes in one step."""
    min_playable = min(open_m for _, open_m in tuning) + capo
    max_playable = max(open_m for _, open_m in tuning) + max_fret

    options_per_note: list[list[tuple[int, int]]] = []
    for n in step_notes:
        m = int(n["midi"])
        while m < min_playable:
            m += 12
        while m > max_playable:
            m -= 12
        opts: list[tuple[int, int]] = []
        for s_num, open_m in tuning:
            fret = m - open_m
            if capo <= fret <= max_fret:
                opts.append((s_num, fret))
        options_per_note.append(opts)

    if any(len(opts) == 0 for opts in options_per_note):
        return []

    voicings: list[dict[str, Any]] = []
    k = len(step_notes)
    current: list[tuple[int, int, int]] = []
    used_strings: set[int] = set()

    def backtrack(idx: int, min_f: int, max_f: int) -> None:
        if idx == k:
            ev = _evaluate_chord_voicing(list(current), capo=capo, is_bass=is_bass)
            if ev is not None:
                voicings.append(ev)
            return

        for s_num, fret in options_per_note[idx]:
            if s_num in used_strings:
                continue
            nf_min = min_f
            nf_max = max_f
            if fret > capo:
                nf_min = min(nf_min, fret)
                nf_max = max(nf_max, fret)
                if nf_max - nf_min > 4:
                    continue
            used_strings.add(s_num)
            current.append((idx, s_num, fret))
            backtrack(idx + 1, nf_min, nf_max)
            current.pop()
            used_strings.remove(s_num)

    backtrack(0, 999, -999)
    # Keep top 28 lowest-cost voicings per step to bound Viterbi branching tightly
    voicings.sort(key=lambda v: v["cost"])
    return voicings[:28]


def assign_fretboard_fingering(
    notes: list[dict[str, Any]],
    instrument: str = "guitar",
    capo: int = 0,
) -> list[dict[str, Any]]:
    """
    Assign physically playable `(string, fret, finger, technique)` to every note via
    Viterbi Dynamic Programming across steps. Drops unplayable excess cluster notes if needed.
    """
    if not notes:
        return []

    is_bass = instrument == "bass"
    tuning = BASS_TUNING if is_bass else GUITAR_TUNING
    max_fret = BASS_MAX_FRET if is_bass else GUITAR_MAX_FRET
    max_poly = len(tuning)
    capo = max(0, min(12, int(capo)))
    onset_window = 0.065  # Matches frontend step grouping window (65 ms)

    sorted_notes = sorted(notes, key=lambda n: (float(n["start"]), int(n["midi"]), -int(n.get("velocity", 80))))

    # Group into simultaneous onset steps with unique pitches per step
    raw_steps: list[list[dict[str, Any]]] = []
    for n in sorted_notes:
        if raw_steps and float(n["start"]) - float(raw_steps[-1][0]["start"]) <= onset_window:
            existing_same = next((x for x in raw_steps[-1] if int(x["midi"]) == int(n["midi"])), None)
            if existing_same is not None:
                existing_same["end"] = max(float(existing_same["end"]), float(n["end"]))
                existing_same["velocity"] = max(int(existing_same.get("velocity", 80)), int(n.get("velocity", 80)))
            else:
                raw_steps[-1].append(dict(n))
        else:
            raw_steps.append([dict(n)])

    def prune_to_playable(grp: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        if len(grp) > max_poly:
            grp = sorted(grp, key=lambda x: int(x.get("velocity", 80)), reverse=True)[:max_poly]
        work = sorted(grp, key=lambda x: int(x["midi"]))
        voicings = _generate_step_voicings(work, tuning, max_fret, capo=capo, is_bass=is_bass)
        while not voicings and len(work) > 1:
            # Prefer dropping extreme high outlier harmonic if span fails, otherwise lowest velocity
            if len(work) >= 2 and (int(work[-1]["midi"]) - int(work[0]["midi"])) > 28:
                work.pop(-1)
            else:
                weakest_idx = min(range(len(work)), key=lambda i: int(work[i].get("velocity", 80)))
                work.pop(weakest_idx)
            voicings = _generate_step_voicings(work, tuning, max_fret, capo=capo, is_bass=is_bass)
        return work, voicings

    # Prune unplayable clusters, and if pruning the earliest note shifts a step's start within 65 ms of the next step, merge & re-prune
    pruned_notes: list[dict[str, Any]] = []
    for grp in raw_steps:
        work, voicings = prune_to_playable(grp)
        if voicings:
            pruned_notes.extend(work)

    pruned_notes.sort(key=lambda n: (float(n["start"]), int(n["midi"])))
    final_raw_steps: list[list[dict[str, Any]]] = []
    for n in pruned_notes:
        if final_raw_steps and float(n["start"]) - float(final_raw_steps[-1][0]["start"]) <= onset_window:
            if not any(int(x["midi"]) == int(n["midi"]) for x in final_raw_steps[-1]):
                final_raw_steps[-1].append(n)
        else:
            final_raw_steps.append([n])

    steps: list[list[dict[str, Any]]] = []
    step_voicings: list[list[dict[str, Any]]] = []
    for grp in final_raw_steps:
        work, voicings = prune_to_playable(grp)
        if voicings:
            steps.append(work)
            step_voicings.append(voicings)

    if not steps:
        return []

    n_steps = len(steps)
    # Viterbi state: (voicing_idx) carrying effective hand_pos along optimal predecessor
    dp_cost: list[list[float]] = []
    dp_prev: list[list[int]] = []
    dp_eff_pos: list[list[float]] = []

    default_pos = float(max(1, capo + 2))
    first_costs: list[float] = []
    first_pos: list[float] = []
    for v in step_voicings[0]:
        first_costs.append(v["cost"])
        first_pos.append(v["hand_pos"] if v["hand_pos"] is not None else default_pos)
    dp_cost.append(first_costs)
    dp_prev.append([-1] * len(step_voicings[0]))
    dp_eff_pos.append(first_pos)

    for t in range(1, n_steps):
        cur_step = steps[t]
        prev_step = steps[t - 1]
        t_cur = float(cur_step[0]["start"])
        t_prev = float(prev_step[0]["start"])
        dt = max(0.02, t_cur - t_prev)

        # Faster passages penalize hand jumps much more than transitions across rests
        if dt < 0.11:
            shift_weight = 2.85
        elif dt < 0.24:
            shift_weight = 1.75
        elif dt < 0.60:
            shift_weight = 1.15
        elif dt < 1.25:
            shift_weight = 0.68
        else:
            shift_weight = 0.36

        cur_voicings = step_voicings[t]
        prev_voicings = step_voicings[t - 1]

        t_costs = [1e12] * len(cur_voicings)
        t_prev_idx = [0] * len(cur_voicings)
        t_eff_pos = [default_pos] * len(cur_voicings)

        for j, vj in enumerate(cur_voicings):
            vj_map = {s: (step_notes_i, f) for step_notes_i, s, f in vj["assignment"]}
            for i, vi in enumerate(prev_voicings):
                prev_pos = dp_eff_pos[t - 1][i]
                cur_pos = vj["hand_pos"] if vj["hand_pos"] is not None else prev_pos
                pos_diff = abs(cur_pos - prev_pos)

                trans = pos_diff * shift_weight
                if pos_diff > 5:
                    trans += (pos_diff - 5) * 0.65

                # Arpeggio sustain & repeated-note stability incentives
                for p_n_idx, p_str, p_fret in vi["assignment"]:
                    p_note = prev_step[p_n_idx]
                    if p_str in vj_map:
                        c_n_idx, c_fret = vj_map[p_str]
                        c_note = cur_step[c_n_idx]
                        if int(p_note["midi"]) == int(c_note["midi"]) and p_fret == c_fret:
                            # Repeated same pitch stays rock-solid on the exact same string & fret
                            trans -= 0.65
                        elif float(p_note["end"]) > t_cur + 0.08:
                            # Previous note is still ringing in an arpeggio -> prefer another string!
                            trans += 2.15
                    else:
                        # Different string: mild smoothness bonus for adjacent string melodic motion
                        if len(cur_step) == 1 and len(prev_step) == 1:
                            c_str = vj["assignment"][0][1]
                            if abs(c_str - p_str) <= 1 and pos_diff <= 2:
                                trans -= 0.20

                total = dp_cost[t - 1][i] + trans + vj["cost"]
                if total < t_costs[j]:
                    t_costs[j] = total
                    t_prev_idx[j] = i
                    t_eff_pos[j] = cur_pos

        dp_cost.append(t_costs)
        dp_prev.append(t_prev_idx)
        dp_eff_pos.append(t_eff_pos)

    # Backtrace optimal Viterbi path
    chosen_idx = [0] * n_steps
    chosen_idx[-1] = int(np.argmin(dp_cost[-1]))
    for t in range(n_steps - 1, 0, -1):
        chosen_idx[t - 1] = dp_prev[t][chosen_idx[t]]

    # Format enriched output notes with position-aware single-note fingers & legato/slide techniques
    output_notes: list[dict[str, Any]] = []
    last_on_string: dict[int, dict[str, Any]] = {}
    hand_anchor = float(max(1, capo + 1))

    for t in range(n_steps):
        step_grp = steps[t]
        voicing = step_voicings[t][chosen_idx[t]]

        # Update 4-fret hand box anchor smoothly for realistic 1-finger-per-fret single-note assignment
        fretted_in_step = [f for (_idx, _s, f) in voicing["assignment"] if f > capo]
        if len(fretted_in_step) >= 2:
            hand_anchor = float(min(fretted_in_step))
        elif len(fretted_in_step) == 1:
            f_only = fretted_in_step[0]
            if f_only < hand_anchor:
                hand_anchor = float(f_only)
            elif f_only > hand_anchor + 3:
                hand_anchor = float(f_only - 3)

        for n_idx, s_num, fret in voicing["assignment"]:
            src = step_grp[n_idx]
            midi_val = int(src["midi"])
            info = midi_to_names(midi_val)

            if fret == capo:
                finger = 0
                technique = "open"
            elif len(fretted_in_step) == 1:
                finger = int(np.clip(round(fret - hand_anchor) + 1, 1, 4))
                technique = "pluck"
            else:
                finger = int(voicing["fingers"].get(n_idx, 1))
                technique = str(voicing["techniques"].get(n_idx, "pluck"))

            # Detect melodic legato (hammer-on / pull-off) or slide on the same string
            if len(step_grp) == 1 and fret > capo and s_num in last_on_string:
                prev_s = last_on_string[s_num]
                gap = float(src["start"]) - float(prev_s["end"])
                dt_ons = float(src["start"]) - float(prev_s["start"])
                df = fret - int(prev_s["fret"])
                if prev_s["fret"] > capo and -0.05 <= gap <= 0.055 and 0.04 <= dt_ons <= 0.36 and df != 0:
                    if 1 <= df <= 2 and int(src.get("velocity", 80)) <= int(prev_s.get("velocity", 80)) + 6:
                        technique = "hammer"
                    elif -2 <= df <= -1 and int(src.get("velocity", 80)) <= int(prev_s.get("velocity", 80)) + 6:
                        technique = "pull"
                    elif 3 <= abs(df) <= 7:
                        technique = "slide"

            enriched = {
                "midi": midi_val,
                "name": info["name"],
                "name_ru": info["name_ru"],
                "is_black": info["is_black"],
                "start": round(float(src["start"]), 3),
                "end": round(float(src["end"]), 3),
                "velocity": int(src.get("velocity", 80)),
                "string": int(s_num),
                "fret": int(fret),
                "finger": int(finger),
                "technique": technique,
            }
            if voicing["is_barre"] and voicing["barre_fret"] is not None:
                enriched["barre_fret"] = int(voicing["barre_fret"])

            if s_num in last_on_string:
                prev_same_str = last_on_string[s_num]
                if prev_same_str["end"] > enriched["start"]:
                    prev_same_str["end"] = round(max(prev_same_str["start"] + 0.045, enriched["start"] - 0.004), 3)

            output_notes.append(enriched)
            last_on_string[s_num] = enriched

    output_notes.sort(key=lambda n: (n["start"], -n["string"], n["midi"]))
    return output_notes


def _write_instrument_midi(
    notes: list[dict[str, Any]],
    output_midi: Path,
    program: int,
    instrument_name: str,
    bpm: float,
) -> None:
    """Write cleaned transcribed notes to a standard single-instrument MIDI file."""
    output_midi.parent.mkdir(parents=True, exist_ok=True)
    pm = pretty_midi.PrettyMIDI(initial_tempo=max(40.0, min(220.0, float(bpm or 100.0))))
    inst = pretty_midi.Instrument(program=int(program), is_drum=False, name=instrument_name)
    for n in notes:
        st = max(0.0, float(n["start"]))
        en = max(st + 0.055, float(n["end"]))
        vel = int(np.clip(int(n.get("velocity", 80)), 20, 127))
        pitch = int(np.clip(int(n["midi"]), 12, 108))
        inst.notes.append(pretty_midi.Note(velocity=vel, pitch=pitch, start=st, end=en))
    pm.instruments.append(inst)
    pm.write(str(output_midi))


# ============================================================================
# Public High-Level Transcription Entrypoints
# ============================================================================
def resolve_guitar_source(stems_dir: Path, stems: dict[str, str], orig_wav: Path) -> tuple[Path, bool]:
    """Select best audio source for guitar: stems/guitar.wav -> other.wav -> instrumental.wav -> original.wav."""
    for key in ("guitar", "other", "instrumental"):
        fname = stems.get(key)
        if fname and (stems_dir / fname).exists():
            return stems_dir / fname, (key == "guitar")
        cand = stems_dir / f"{key}.wav"
        if cand.exists():
            return cand, (key == "guitar")
    return orig_wav, False


def resolve_bass_source(stems_dir: Path, stems: dict[str, str], orig_wav: Path) -> tuple[Path, bool]:
    """Select best audio source for bass: stems/bass.wav -> low-passed instrumental.wav -> original.wav."""
    fname = stems.get("bass")
    if fname and (stems_dir / fname).exists():
        return stems_dir / fname, True
    cand = stems_dir / "bass.wav"
    if cand.exists():
        return cand, True
    for key in ("instrumental",):
        fn = stems.get(key)
        if fn and (stems_dir / fn).exists():
            return stems_dir / fn, False
        c2 = stems_dir / f"{key}.wav"
        if c2.exists():
            return c2, False
    return orig_wav, False


def transcribe_guitar(
    audio_path: Path,
    output_midi: Path,
    output_json: Path,
    duration: float,
    *,
    is_isolated_stem: bool = True,
    known_bpm: float | None = None,
    known_key: str | None = None,
    progress_cb: ProgressCallback | None = None,
    pct_range: tuple[int, int] = (88, 94),
) -> dict[str, Any]:
    """Transcribe 6-string Guitar stem into `guitar.mid` and `guitar_notes.json` with Viterbi fingering."""
    p0, p1 = pct_range
    if progress_cb:
        progress_cb(p0, f"Распознавание партии гитары ({audio_path.name})...")

    y22 = _load_mono_22k(
        audio_path,
        lowpass_hz=4800.0,
        highpass_hz=72.0,  # Below E2 (82.4 Hz) to reject sub-bass rumble
    )
    if duration <= 0:
        duration = round(len(y22) / float(BP_SR), 3)

    rms_db = _compute_frame_rms_db(y22, max(1, int(np.ceil(len(y22) / BP_HOP))))
    act = _run_basic_pitch_activations(
        y22,
        progress_cb=progress_cb,
        pct_start=p0,
        pct_end=max(p0 + 1, p1 - 1),
        label="Гитара (Basic Pitch ONNX)",
    )

    if act is not None:
        onsets, frame_probs = act
        engine_used = "Basic Pitch ONNX + Viterbi 6-String Optimizer"
        raw_notes = _activations_to_raw_notes(
            onsets,
            frame_probs,
            rms_db,
            duration,
            midi_min=GUITAR_MIDI_MIN,
            midi_max=GUITAR_MIDI_MAX,
            onset_thresh=0.44 if is_isolated_stem else 0.54,
            frame_thresh=0.30 if is_isolated_stem else 0.38,
            min_note_dur=0.058,
            allow_energy_onsets=is_isolated_stem,
        )
    else:
        engine_used = "Harmonic-CQT DSP + Viterbi 6-String Optimizer"
        raw_notes = _dsp_transcribe_guitar(y22, duration)

    cleaned = _refine_guitar_notes(raw_notes, duration)
    fingered = assign_fretboard_fingering(cleaned, instrument="guitar", capo=0)

    bpm = known_bpm if (known_bpm and known_bpm > 0) else estimate_bpm(audio_path)
    key_sig = known_key if (known_key and known_key != "—") else estimate_key_signature(fingered)

    _write_instrument_midi(fingered, output_midi, GUITAR_MIDI_PROGRAM, "Guitar", bpm)

    payload = {
        "instrument": "guitar",
        "strings": 6,
        "tuning": [m for _, m in reversed(GUITAR_TUNING)],  # [40, 45, 50, 55, 59, 64] E2..E4
        "tuning_names": ["E2", "A2", "D3", "G3", "B3", "E4"],
        "max_fret": GUITAR_MAX_FRET,
        "engine": engine_used,
        "source_stem": audio_path.name,
        "duration": round(float(duration), 3),
        "bpm": bpm,
        "key_signature": key_sig,
        "note_count": len(fingered),
        "min_midi": min((n["midi"] for n in fingered), default=40),
        "max_midi": max((n["midi"] for n in fingered), default=64),
        "notes": fingered,
    }
    output_json.parent.mkdir(parents=True, exist_ok=True)
    output_json.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

    if progress_cb:
        progress_cb(p1, f"Гитара готова: {len(fingered)} нот с аппликатурой грифа")
    return payload


def transcribe_bass(
    audio_path: Path,
    output_midi: Path,
    output_json: Path,
    duration: float,
    *,
    is_isolated_stem: bool = True,
    known_bpm: float | None = None,
    known_key: str | None = None,
    progress_cb: ProgressCallback | None = None,
    pct_range: tuple[int, int] = (94, 99),
) -> dict[str, Any]:
    """Transcribe 4-string Bass stem into `bass.mid` and `bass_notes.json` with Viterbi fingering."""
    p0, p1 = pct_range
    if progress_cb:
        progress_cb(p0, f"Распознавание партии бас-гитары ({audio_path.name})...")

    # For fallback full-mix audio, apply steep low-pass at 340 Hz to isolate bass;
    # for isolated bass.wav, keep up to 1350 Hz so overtones aid onset & fundamental tracking.
    lp_hz = 1350.0 if is_isolated_stem else 340.0
    y22 = _load_mono_22k(audio_path, lowpass_hz=lp_hz, highpass_hz=32.0)
    if duration <= 0:
        duration = round(len(y22) / float(BP_SR), 3)

    rms_db = _compute_frame_rms_db(y22, max(1, int(np.ceil(len(y22) / BP_HOP))))
    act = _run_basic_pitch_activations(
        y22,
        progress_cb=progress_cb,
        pct_start=p0,
        pct_end=max(p0 + 1, p1 - 1),
        label="Бас-гитара (Basic Pitch ONNX)",
    )

    if act is not None:
        onsets, frame_probs = act
        engine_used = "Basic Pitch ONNX + Sub-Harmonic CQT + Viterbi 4-String Optimizer"
        # Scan up to MIDI 79 so 2nd-harmonic detections of E2..G3 get folded down to true E1..G2 fundamentals
        raw_notes = _activations_to_raw_notes(
            onsets,
            frame_probs,
            rms_db,
            duration,
            midi_min=BASS_MIDI_MIN,
            midi_max=79,
            onset_thresh=0.40 if is_isolated_stem else 0.50,
            frame_thresh=0.29 if is_isolated_stem else 0.37,
            min_note_dur=0.058,
            allow_energy_onsets=True,
        )
        # Supplement with pYIN if ultra-sub E1..G1 passage was missed by Basic Pitch
        if not raw_notes and float(np.max(np.abs(y22))) > 1e-3:
            raw_notes = _dsp_transcribe_bass(y22, duration)
    else:
        engine_used = "pYIN Fundamental DSP + Viterbi 4-String Optimizer"
        raw_notes = _dsp_transcribe_bass(y22, duration)

    cleaned = _refine_bass_notes(raw_notes, y22, duration)
    fingered = assign_fretboard_fingering(cleaned, instrument="bass", capo=0)

    bpm = known_bpm if (known_bpm and known_bpm > 0) else estimate_bpm(audio_path)
    key_sig = known_key if (known_key and known_key != "—") else estimate_key_signature(fingered)

    _write_instrument_midi(fingered, output_midi, BASS_MIDI_PROGRAM, "Bass", bpm)

    payload = {
        "instrument": "bass",
        "strings": 4,
        "tuning": [m for _, m in reversed(BASS_TUNING)],  # [28, 33, 38, 43] E1..G2
        "tuning_names": ["E1", "A1", "D2", "G2"],
        "max_fret": BASS_MAX_FRET,
        "engine": engine_used,
        "source_stem": audio_path.name,
        "duration": round(float(duration), 3),
        "bpm": bpm,
        "key_signature": key_sig,
        "note_count": len(fingered),
        "min_midi": min((n["midi"] for n in fingered), default=28),
        "max_midi": max((n["midi"] for n in fingered), default=48),
        "notes": fingered,
    }
    output_json.parent.mkdir(parents=True, exist_ok=True)
    output_json.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

    if progress_cb:
        progress_cb(p1, f"Бас-гитара готова: {len(fingered)} нот с аппликатурой грифа")
    return payload
