"""High-accuracy neural piano transcription (Transkun) + musical analysis & hand splitting."""

from __future__ import annotations

import json
import logging
import subprocess
import sys
from pathlib import Path
from typing import Any, Callable

import librosa
import numpy as np
import pretty_midi

from backend.keyboard_map import NOTE_NAMES_LATIN, NOTE_NAMES_RU, midi_to_names

logger = logging.getLogger(__name__)
ProgressCallback = Callable[[int, str], None]

# Krumhansl-Schmuckler key profiles
_MAJOR_PROFILE = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
_MINOR_PROFILE = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])


def estimate_key_signature(notes: list[dict[str, Any]]) -> str:
    if not notes:
        return "—"
    hist = np.zeros(12, dtype=np.float64)
    for n in notes:
        dur = max(0.05, float(n["end"]) - float(n["start"]))
        vel = max(0.2, float(n.get("velocity", 80)) / 127.0)
        hist[int(n["midi"]) % 12] += dur * vel
    if hist.sum() <= 0:
        return "—"

    best_score = -1e9
    best_label = "C major"
    for root in range(12):
        maj = np.roll(_MAJOR_PROFILE, root)
        min_ = np.roll(_MINOR_PROFILE, root)
        c_maj = float(np.corrcoef(hist, maj)[0, 1])
        c_min = float(np.corrcoef(hist, min_)[0, 1])
        if c_maj > best_score:
            best_score = c_maj
            best_label = f"{NOTE_NAMES_LATIN[root]} major ({NOTE_NAMES_RU[root]} мажор)"
        if c_min > best_score:
            best_score = c_min
            best_label = f"{NOTE_NAMES_LATIN[root]}m ({NOTE_NAMES_RU[root]} минор)"
    return best_label


def estimate_bpm(audio_path: Path) -> float:
    try:
        y, sr = librosa.load(str(audio_path), sr=22050, mono=True, duration=120.0)
        tempo, _ = librosa.beat.beat_track(y=y, sr=sr)
        val = float(np.asarray(tempo).reshape(-1)[0])
        if 45.0 <= val <= 210.0:
            return round(val, 1)
    except Exception as exc:
        logger.warning("BPM estimation failed: %s", exc)
    return 90.0


def assign_hands(notes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """
    Musically assign each note to 'left' (bass/accompaniment) or 'right' (melody/upper harmony).
    Uses adaptive split around C4 (MIDI 60) considering simultaneous chord spread.
    """
    if not notes:
        return notes

    notes.sort(key=lambda n: (n["start"], n["midi"]))

    # Group near-simultaneous notes (within 65ms) to inspect chord spread
    groups: list[list[dict[str, Any]]] = []
    for note in notes:
        if groups and note["start"] - groups[-1][0]["start"] <= 0.065:
            groups[-1].append(note)
        else:
            groups.append([note])

    split_pivot = 60.0  # Middle C (C4)
    for grp in groups:
        grp.sort(key=lambda n: n["midi"])
        if len(grp) == 1:
            n = grp[0]
            n["hand"] = "left" if n["midi"] < split_pivot else "right"
        else:
            lowest = grp[0]["midi"]
            highest = grp[-1]["midi"]
            span = highest - lowest
            if span <= 12:
                # Tight chord: assign whole cluster to hand based on midpoint
                mid = (lowest + highest) / 2.0
                hand = "left" if mid < split_pivot else "right"
                for n in grp:
                    n["hand"] = hand
            else:
                # Wide voicing: find biggest interval gap near middle C
                best_gap = -1
                best_cut = None
                for i in range(len(grp) - 1):
                    gap = grp[i + 1]["midi"] - grp[i]["midi"]
                    mid_between = (grp[i]["midi"] + grp[i + 1]["midi"]) / 2.0
                    # Prefer gap near C4 (54..66)
                    proximity = max(0.0, 12.0 - abs(mid_between - 60.0)) * 0.35
                    score = gap + proximity
                    if score > best_gap:
                        best_gap = score
                        best_cut = i
                if best_cut is not None:
                    for i, n in enumerate(grp):
                        n["hand"] = "left" if i <= best_cut else "right"
                else:
                    for n in grp:
                        n["hand"] = "left" if n["midi"] < split_pivot else "right"
    return notes


def _run_transkun_native(audio_path: Path, output_midi: Path, progress_cb: ProgressCallback | None = None) -> None:
    """Run Transkun v2 neural piano transcription directly in Python (avoids removed pkg_resources)."""
    import moduleconf
    import soundfile as sf
    import soxr
    import torch

    # Compatibility shim for PyTorch >= 2.16 where torch.jit.script was removed
    if not hasattr(torch.jit, "script"):
        torch.jit.script = lambda fn, *args, **kwargs: fn
    if not hasattr(torch.jit, "ignore"):
        torch.jit.ignore = lambda fn, *args, **kwargs: fn

    import transkun
    from transkun.Data import writeMidi

    pkg_dir = Path(transkun.__file__).resolve().parent
    weight_path = pkg_dir / "pretrained" / "2.0.pt"
    conf_path = pkg_dir / "pretrained" / "2.0.conf"

    if progress_cb:
        progress_cb(83, "Transkun v2: загрузка нейросети распознавания фортепиано...")

    conf_manager = moduleconf.parseFromFile(str(conf_path))
    TransKun = conf_manager["Model"].module.TransKun
    conf = conf_manager["Model"].config

    checkpoint = torch.load(str(weight_path), map_location="cpu", weights_only=False)
    model = TransKun(conf=conf).to("cpu")
    if "best_state_dict" in checkpoint:
        model.load_state_dict(checkpoint["best_state_dict"], strict=False)
    else:
        model.load_state_dict(checkpoint["state_dict"], strict=False)
    model.eval()

    audio, fs = sf.read(str(audio_path), dtype="float32", always_2d=True)
    if fs != model.fs:
        audio = soxr.resample(audio, fs, model.fs)

    if progress_cb:
        progress_cb(86, "Transkun v2: анализ аккордов, нот и динамики (на CPU ~30–90 сек)...")

    x = torch.from_numpy(np.ascontiguousarray(audio, dtype=np.float32)).to("cpu")
    with torch.no_grad():
        notes_est = model.transcribe(x, discardSecondHalf=False)

    output_midi_obj = writeMidi(notes_est)
    output_midi_obj.write(str(output_midi))


def _parse_and_clean_midi(midi_path: Path, duration: float) -> list[dict[str, Any]]:
    pm = pretty_midi.PrettyMIDI(str(midi_path))
    raw_notes: list[dict[str, Any]] = []

    for inst in pm.instruments:
        if inst.is_drum:
            continue
        for note in inst.notes:
            pitch = int(note.pitch)
            if pitch < 21 or pitch > 108:
                continue
            start = max(0.0, float(note.start))
            end = min(duration if duration > 0 else float(note.end), float(note.end))
            dur = end - start
            vel = int(note.velocity)

            # Filter micro-artifacts & inaudible bleed
            if dur < 0.055 and vel < 40:
                continue
            if vel < 20:
                continue

            end = max(start + 0.08, end)
            info = midi_to_names(pitch)
            raw_notes.append(
                {
                    "midi": pitch,
                    "name": info["name"],
                    "name_ru": info["name_ru"],
                    "is_black": info["is_black"],
                    "start": round(start, 3),
                    "end": round(end, 3),
                    "velocity": vel,
                }
            )

    # Deduplicate overlapping identical pitches starting within 40ms
    raw_notes.sort(key=lambda n: (n["start"], n["midi"], -n["velocity"]))
    deduped: list[dict[str, Any]] = []
    for n in raw_notes:
        if deduped:
            # Check recent notes of same midi
            duplicate = False
            for prev in reversed(deduped[-16:]):
                if n["start"] - prev["start"] > 0.05:
                    break
                if prev["midi"] == n["midi"]:
                    prev["end"] = max(prev["end"], n["end"])
                    prev["velocity"] = max(prev["velocity"], n["velocity"])
                    duplicate = True
                    break
            if duplicate:
                continue
        deduped.append(n)

    return assign_hands(deduped)


def _fallback_cqt_transcribe(audio_path: Path, output_midi: Path, duration: float) -> list[dict[str, Any]]:
    """Lightweight CQT polyphonic fallback transcriber if neural model fails."""
    y, sr = librosa.load(str(audio_path), sr=22050, mono=True)
    hop = 512
    cqt = np.abs(librosa.cqt(y, sr=sr, hop_length=hop, fmin=librosa.note_to_hz("A0"), n_bins=88, bins_per_octave=12))
    cqt_db = librosa.amplitude_to_db(cqt, ref=np.max)
    times = librosa.frames_to_time(np.arange(cqt.shape[1]), sr=sr, hop_length=hop)

    thresh = -26.0
    pm = pretty_midi.PrettyMIDI()
    piano = pretty_midi.Instrument(program=0)

    for idx in range(88):
        midi_num = 21 + idx
        active = cqt_db[idx] > thresh
        in_note = False
        start_i = 0
        for f_i, val in enumerate(active):
            if val and not in_note:
                in_note = True
                start_i = f_i
            elif not val and in_note:
                in_note = False
                st = float(times[start_i])
                en = float(times[f_i])
                if en - st >= 0.09:
                    peak = float(np.max(cqt_db[idx, start_i:f_i]))
                    vel = int(np.clip(50 + (peak - thresh) * 2.5, 35, 115))
                    piano.notes.append(pretty_midi.Note(velocity=vel, pitch=midi_num, start=st, end=en))
        if in_note:
            st = float(times[start_i])
            en = float(times[-1])
            if en - st >= 0.09:
                piano.notes.append(pretty_midi.Note(velocity=75, pitch=midi_num, start=st, end=en))

    pm.instruments.append(piano)
    pm.write(str(output_midi))
    return _parse_and_clean_midi(output_midi, duration)


def transcribe_piano(
    audio_path: Path,
    output_midi: Path,
    output_json: Path,
    duration: float,
    progress_cb: ProgressCallback | None = None,
) -> dict[str, Any]:
    """Transcribe piano audio into cleaned MIDI + structured JSON for the images.png trainer."""
    def report(pct: int, msg: str) -> None:
        if progress_cb:
            progress_cb(pct, msg)

    report(82, "Нейросеть Transkun распознаёт ноты, аккорды и длительности пианино...")
    output_midi.parent.mkdir(parents=True, exist_ok=True)

    engine_used = "Transkun v2 (Neural Piano Transcription)"
    try:
        _run_transkun_native(audio_path, output_midi, progress_cb=progress_cb)
        notes = _parse_and_clean_midi(output_midi, duration)
    except Exception as exc:
        logger.warning("Transkun failed (%s); falling back to CQT transcriber", exc)
        engine_used = "CQT Polyphonic Fallback"
        notes = _fallback_cqt_transcribe(audio_path, output_midi, duration)

    report(93, "Анализ тональности, темпа BPM и разделение на левую/правую руку...")
    bpm = estimate_bpm(audio_path)
    key_sig = estimate_key_signature(notes)

    payload = {
        "engine": engine_used,
        "duration": round(float(duration), 3),
        "bpm": bpm,
        "key_signature": key_sig,
        "note_count": len(notes),
        "min_midi": min((n["midi"] for n in notes), default=48),
        "max_midi": max((n["midi"] for n in notes), default=72),
        "notes": notes,
    }
    output_json.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    report(100, f"Готово! Распознано {len(notes)} нот ({key_sig}, ~{round(bpm)} BPM)")
    return payload


def transcribe_project_instruments(
    pdir: Path,
    meta: dict[str, Any],
    *,
    instrument: str = "all",
    progress_cb: ProgressCallback | None = None,
) -> dict[str, Any]:
    """
    Transcribe Piano, 6-string Guitar, and/or 4-string Bass for a project directory
    and update `meta` in-place with note counts, BPM, and key signature.
    """
    from backend.fretboard import (
        resolve_bass_source,
        resolve_guitar_source,
        transcribe_bass,
        transcribe_guitar,
    )

    inst = (instrument or "all").strip().lower()
    if inst not in ("all", "piano", "guitar", "bass", "guitar_bass"):
        raise ValueError(f"Unsupported instrument '{instrument}'")

    orig_wav = pdir / "original.wav"
    stems_dir = pdir / "stems"
    stems = meta.get("stems") or {}
    duration = float(meta.get("duration") or 0.0)

    # Clear cached transposed MIDIs for instruments being re-transcribed
    transposed_dir = pdir / "transposed"
    if transposed_dir.exists():
        targets_to_clean: list[str] = []
        if inst in ("all", "piano"):
            targets_to_clean.append("piano.mid")
        if inst in ("all", "guitar", "guitar_bass"):
            targets_to_clean.append("guitar.mid")
        if inst in ("all", "bass", "guitar_bass"):
            targets_to_clean.append("bass.mid")
        for fname in targets_to_clean:
            for cached_mid in transposed_dir.glob(f"*/{fname}"):
                cached_mid.unlink(missing_ok=True)

    results: dict[str, Any] = {}

    # 1. Piano transcription (Transkun v2)
    if inst in ("all", "piano"):
        piano_src = orig_wav
        if "piano" in stems and (stems_dir / stems["piano"]).exists():
            piano_src = stems_dir / stems["piano"]
        elif (stems_dir / "piano.wav").exists():
            piano_src = stems_dir / "piano.wav"
        elif "instrumental" in stems and (stems_dir / stems["instrumental"]).exists():
            piano_src = stems_dir / stems["instrumental"]

        if piano_src.exists():
            def piano_cb(pct: int, msg: str) -> None:
                if not progress_cb:
                    return
                if inst == "all":
                    # Map 80..100 -> 80..88 to leave 88..100 for guitar & bass
                    scaled = 80 + int(max(0, pct - 80) * 0.4)
                    progress_cb(min(88, scaled), msg)
                else:
                    progress_cb(pct, msg)

            p_data = transcribe_piano(
                piano_src,
                pdir / "piano.mid",
                pdir / "notes.json",
                duration=duration,
                progress_cb=piano_cb,
            )
            meta["note_count"] = p_data.get("note_count", 0)
            meta["bpm"] = p_data.get("bpm")
            meta["key_signature"] = p_data.get("key_signature")
            results["piano"] = p_data

    # Load existing BPM / key_signature from notes.json if not yet in meta
    if (not meta.get("bpm") or not meta.get("key_signature")) and (pdir / "notes.json").exists():
        try:
            existing_p = json.loads((pdir / "notes.json").read_text(encoding="utf-8"))
            meta.setdefault("bpm", existing_p.get("bpm"))
            meta.setdefault("key_signature", existing_p.get("key_signature"))
        except Exception:
            pass

    known_bpm = float(meta["bpm"]) if meta.get("bpm") else None
    known_key = str(meta["key_signature"]) if meta.get("key_signature") else None

    # 2. Guitar transcription (Basic Pitch ONNX + Viterbi 6-String)
    if inst in ("all", "guitar", "guitar_bass"):
        guitar_src, is_iso_g = resolve_guitar_source(stems_dir, stems, orig_wav)
        if guitar_src.exists():
            g_range = (88, 94) if inst == "all" else ((12, 54) if inst == "guitar_bass" else (12, 96))
            g_data = transcribe_guitar(
                guitar_src,
                pdir / "guitar.mid",
                pdir / "guitar_notes.json",
                duration=duration,
                is_isolated_stem=is_iso_g,
                known_bpm=known_bpm,
                known_key=known_key,
                progress_cb=progress_cb,
                pct_range=g_range,
            )
            meta["guitar_note_count"] = g_data.get("note_count", 0)
            if not meta.get("bpm"):
                meta["bpm"] = g_data.get("bpm")
                known_bpm = meta["bpm"]
            if not meta.get("key_signature") or meta.get("key_signature") == "—":
                meta["key_signature"] = g_data.get("key_signature")
                known_key = meta["key_signature"]
            results["guitar"] = g_data

    # 3. Bass transcription (Basic Pitch ONNX + Sub-Harmonic CQT + Viterbi 4-String)
    if inst in ("all", "bass", "guitar_bass"):
        bass_src, is_iso_b = resolve_bass_source(stems_dir, stems, orig_wav)
        if bass_src.exists():
            b_range = (94, 99) if inst == "all" else ((55, 98) if inst == "guitar_bass" else (12, 96))
            b_data = transcribe_bass(
                bass_src,
                pdir / "bass.mid",
                pdir / "bass_notes.json",
                duration=duration,
                is_isolated_stem=is_iso_b,
                known_bpm=known_bpm,
                known_key=known_key,
                progress_cb=progress_cb,
                pct_range=b_range,
            )
            meta["bass_note_count"] = b_data.get("note_count", 0)
            if not meta.get("bpm"):
                meta["bpm"] = b_data.get("bpm")
            if not meta.get("key_signature") or meta.get("key_signature") == "—":
                meta["key_signature"] = b_data.get("key_signature")
            results["bass"] = b_data

    return results
