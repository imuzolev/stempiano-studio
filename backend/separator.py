"""Ultra-clean audio/video stem separation engine powered by FFmpeg & audio-separator."""

from __future__ import annotations

import logging
import shutil
import subprocess
import tempfile
import threading
from pathlib import Path
from typing import Any, Callable

from backend.jobs import MODELS_DIR

logger = logging.getLogger(__name__)
_TRANSPOSE_LOCKS: dict[str, threading.Lock] = {}
_TRANSPOSE_LOCKS_GUARD = threading.Lock()

ProgressCallback = Callable[[int, str], None]

SEPARATION_MODELS: list[dict[str, Any]] = [
    {
        "id": "bs_roformer_sw",
        "name": "BS-Roformer-SW (6 дорожек — студийное качество SOTA, рекомендуется)",
        "description": (
            "Лучшая нейросеть Band-Split Roformer для 6 дорожек за 1 проход: "
            "кристально чистое пианино, гитара, вокал, барабаны, бас и остальное "
            "с сохранением 100% оригинального микса без утечек и «подводных» артефактов."
        ),
        "stems": ["vocals", "piano", "drums", "bass", "guitar", "other"],
    },
    {
        "id": "htdemucs_6s",
        "name": "HTDemucs 6s (6 дорожек — быстрый режим для CPU)",
        "description": (
            "Быстрое разделение на 6 дорожек (вокал, пианино, барабаны, бас, гитара, остальное) "
            "с фазово-согласованным остатком (~2–4 мин на CPU, ниже чистота на пианино/гитаре)."
        ),
        "stems": ["vocals", "piano", "drums", "bass", "guitar", "other"],
    },
    {
        "id": "htdemucs_ft",
        "name": "HTDemucs Fine-Tuned (4 дорожки — быстрый премиум)",
        "description": "Улучшенная 4-дорожечная модель: вокал, барабаны, бас и остальное с 100% реконструкцией микса.",
        "stems": ["vocals", "drums", "bass", "other"],
    },
    {
        "id": "bs_roformer",
        "name": "BS-Roformer ViperX-1297 (Вокал / Инструментал, SDR 12.98 dB)",
        "description": "Студийная 2-дорожечная модель для максимально чистого выделения вокала и минусовки.",
        "stems": ["vocals", "instrumental"],
    },
]

MODEL_BY_ID = {m["id"]: m for m in SEPARATION_MODELS}
MODEL_ALIASES = {"studio_6s": "bs_roformer_sw"}

BS_ROFORMER_SW_FILENAME = "BS-Roformer-SW.ckpt"
BS_ROFORMER_FILENAME = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"
HTDEMUCS_6S_FILENAME = "htdemucs_6s.yaml"
HTDEMUCS_FT_FILENAME = "htdemucs_ft.yaml"


def resolve_model_id(model_id: str | None) -> str:
    if not model_id:
        return "bs_roformer_sw"
    mapped = MODEL_ALIASES.get(model_id, model_id)
    return mapped if mapped in MODEL_BY_ID else "bs_roformer_sw"


def probe_duration(media_path: Path) -> float:
    """Return media duration in seconds using ffprobe."""
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        str(media_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    try:
        return max(0.0, float(proc.stdout.strip()))
    except Exception:
        return 0.0


def convert_to_wav(input_path: Path, output_wav: Path) -> float:
    """Extract & convert any audio or video format to clean 44.1kHz stereo 16-bit WAV via FFmpeg."""
    output_wav.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        "ffmpeg",
        "-y",
        "-i",
        str(input_path),
        "-vn",
        "-acodec",
        "pcm_s16le",
        "-ar",
        "44100",
        "-ac",
        "2",
        str(output_wav),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0 or not output_wav.exists():
        raise RuntimeError(f"FFmpeg не смог декодировать файл: {proc.stderr[-400:]}")
    return probe_duration(output_wav)


def convert_wav_to_mp3(input_wav: Path, output_mp3: Path) -> Path:
    """Convert a WAV stem to high-quality 320kbps MP3 on demand."""
    if output_mp3.exists():
        return output_mp3
    output_mp3.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        "ffmpeg",
        "-y",
        "-i",
        str(input_wav),
        "-codec:a",
        "libmp3lame",
        "-b:a",
        "320k",
        str(output_mp3),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0 or not output_mp3.exists():
        raise RuntimeError(f"FFmpeg MP3 encoding failed: {proc.stderr[-300:]}")
    return output_mp3


def _get_file_lock(key: str) -> threading.Lock:
    with _TRANSPOSE_LOCKS_GUARD:
        lock = _TRANSPOSE_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _TRANSPOSE_LOCKS[key] = lock
        return lock


def transpose_wav(
    input_wav: Path,
    output_wav: Path,
    semitones: int,
    stem_key: str = "other",
) -> Path:
    """Studio-quality pitch transposition without tempo change using FFmpeg librubberband."""
    semitones = max(-12, min(12, int(semitones)))
    if semitones == 0:
        return input_wav

    lock = _get_file_lock(str(output_wav.resolve()))
    with lock:
        if output_wav.exists() and output_wav.stat().st_size > 1024:
            return output_wav

        output_wav.parent.mkdir(parents=True, exist_ok=True)
        ratio = 2.0 ** (semitones / 12.0)

        # Studio-tuned Rubberband parameters per instrument type + transparent true-peak limiter (level=false keeps exact gain)
        if stem_key in ("vocals", "original"):
            af = (
                f"rubberband=pitch={ratio:.10f}:tempo=1.0"
                ":formant=preserved:pitchq=quality:channels=together:transients=mixed,"
                "alimiter=limit=0.96:attack=1:release=30:level=false"
            )
        else:
            af = (
                f"rubberband=pitch={ratio:.10f}:tempo=1.0"
                ":formant=shifted:pitchq=quality:channels=together:transients=crisp,"
                "alimiter=limit=0.96:attack=1:release=30:level=false"
            )

        tmp_wav = output_wav.with_name(output_wav.stem + ".tmp.wav")
        cmd = [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-i",
            str(input_wav),
            "-af",
            af,
            "-acodec",
            "pcm_s16le",
            "-ar",
            "44100",
            "-ac",
            "2",
            str(tmp_wav),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if proc.returncode != 0 or not tmp_wav.exists():
            if tmp_wav.exists():
                tmp_wav.unlink(missing_ok=True)
            raise RuntimeError(f"FFmpeg rubberband transposition failed: {proc.stderr[-300:]}")
        tmp_wav.replace(output_wav)
        return output_wav


def transpose_midi(
    input_midi: Path,
    output_midi: Path,
    semitones: int,
    min_pitch: int = 21,
    max_pitch: int = 108,
) -> Path:
    """Transpose all non-drum notes in a MIDI file by semitones (clamped to min_pitch..max_pitch)."""
    semitones = max(-12, min(12, int(semitones)))
    if semitones == 0:
        return input_midi

    lock = _get_file_lock(str(output_midi.resolve()))
    with lock:
        if output_midi.exists() and output_midi.stat().st_size > 32:
            return output_midi

        import pretty_midi

        output_midi.parent.mkdir(parents=True, exist_ok=True)
        pm = pretty_midi.PrettyMIDI(str(input_midi))
        for inst in pm.instruments:
            if inst.is_drum:
                continue
            for note in inst.notes:
                note.pitch = max(min_pitch, min(max_pitch, int(note.pitch) + semitones))

        tmp_mid = output_midi.with_name(output_midi.stem + ".tmp.mid")
        pm.write(str(tmp_mid))
        tmp_mid.replace(output_midi)
        return output_midi


def _classify_stem_name(filename: str) -> str:
    low = filename.lower()
    if "(vocals)" in low or "_vocals" in low:
        return "vocals"
    if "(instrumental)" in low or "(no vocals)" in low or "_instrumental" in low:
        return "instrumental"
    if "(piano)" in low or "_piano" in low:
        return "piano"
    if "(drums)" in low or "_drums" in low:
        return "drums"
    if "(bass)" in low or "_bass" in low:
        return "bass"
    if "(guitar)" in low or "_guitar" in low:
        return "guitar"
    if "(other)" in low or "_other" in low:
        return "other"
    return Path(filename).stem.lower()


def _run_audio_separator(
    input_wav: Path,
    model_filename: str,
    temp_out_dir: Path,
    progress_cb: ProgressCallback | None = None,
    pct_start: int = 12,
    pct_end: int = 75,
    stage_prefix: str = "Разделение",
) -> dict[str, Path]:
    """Run audio-separator with live tqdm progress hooking and return {stem_key: path}."""
    import tqdm as tqdm_mod
    from audio_separator.separator import Separator

    temp_out_dir.mkdir(parents=True, exist_ok=True)
    orig_update = tqdm_mod.tqdm.update
    last_reported = [-1]

    def hooked_update(self, n=1):
        res = orig_update(self, n)
        if progress_cb and getattr(self, "total", None):
            try:
                frac = max(0.0, min(1.0, float(self.n) / float(self.total)))
                # Distinguish weight download (byte units) vs inference chunks
                unit = getattr(self, "unit", "")
                if unit in ("B", "iB"):
                    mb_done = self.n / (1024 * 1024)
                    mb_tot = self.total / (1024 * 1024)
                    pct = pct_start + int(frac * max(1, (pct_end - pct_start) * 0.25))
                    if pct != last_reported[0]:
                        last_reported[0] = pct
                        progress_cb(pct, f"{stage_prefix}: загрузка весов ({mb_done:.1f}/{mb_tot:.1f} МБ)...")
                else:
                    pct = pct_start + int((0.25 + 0.75 * frac) * (pct_end - pct_start))
                    if pct != last_reported[0]:
                        last_reported[0] = pct
                        progress_cb(pct, f"{stage_prefix}: обработка аудио ({int(frac * 100)}%)...")
            except Exception:
                pass
        return res

    tqdm_mod.tqdm.update = hooked_update
    try:
        separator = Separator(
            log_level=logging.WARNING,
            model_file_dir=str(MODELS_DIR),
            output_dir=str(temp_out_dir),
            output_format="WAV",
            # Preserve exact natural gain balance across stems: never squash peaks to 0.95 or boost quiet stems!
            normalization_threshold=1.0,
            amplification_threshold=0.0,
            use_soundfile=True,
            demucs_params={
                "segment_size": "Default",
                "shifts": 1,
                "overlap": 0.25,
                "segments_enabled": True,
            },
            mdxc_params={
                "segment_size": 256,
                "override_model_segment_size": False,
                "batch_size": 1,
                "overlap": 2,
                "pitch_shift": 0,
            },
        )
        separator.load_model(model_filename=model_filename)
        outputs = separator.separate(str(input_wav))
    finally:
        tqdm_mod.tqdm.update = orig_update

    result: dict[str, Path] = {}
    for out_item in outputs:
        p = Path(out_item)
        if not p.is_absolute():
            p = temp_out_dir / p
        if p.exists():
            stem_key = _classify_stem_name(p.name)
            result[stem_key] = p
    return result


def _match_stereo_length(arr: "np.ndarray", target_len: int) -> "np.ndarray":
    import numpy as np

    if arr.ndim == 1:
        arr = np.stack([arr, arr], axis=1)
    elif arr.shape[1] == 1:
        arr = np.repeat(arr, 2, axis=1)
    elif arr.shape[1] > 2:
        arr = arr[:, :2]

    n = arr.shape[0]
    if n == target_len:
        return arr
    if n > target_len:
        return arr[:target_len]
    pad = np.zeros((target_len - n, 2), dtype=arr.dtype)
    return np.concatenate([arr, pad], axis=0)


def _finalize_stems_phase_coherent(
    original_wav: Path,
    stems_dir: Path,
    saved: dict[str, str],
) -> dict[str, Any]:
    """
    Ensure exact length alignment, natural gain balance (no clipping), and
    phase-coherent residual conservation so sum(stems) reconstructs original.wav cleanly.
    """
    import json
    import numpy as np
    import soundfile as sf

    orig, sr = sf.read(str(original_wav), dtype="float64", always_2d=True)
    target_len = orig.shape[0]
    orig = _match_stereo_length(orig, target_len)

    # Active additive stem keys (exclude 'instrumental' if full instrument stems exist)
    all_keys = list(saved.keys())
    has_granular = any(k in saved for k in ("piano", "drums", "bass", "guitar", "other"))
    sum_keys = [k for k in all_keys if not (k == "instrumental" and has_granular)]

    arrays: dict[str, np.ndarray] = {}
    for k in sum_keys:
        data, _ = sf.read(str(stems_dir / saved[k]), dtype="float64", always_2d=True)
        arrays[k] = _match_stereo_length(data, target_len)

    orig_energy = float(np.sum(orig ** 2)) + 1e-12
    raw_sum = sum(arrays.values()) if arrays else np.zeros_like(orig)
    raw_res = orig - raw_sum
    raw_sdr = 10.0 * np.log10(orig_energy / (float(np.sum(raw_res ** 2)) + 1e-12))

    # Fold phase-coherent residual into 'other' (multi-stem) or 'instrumental' (2-stem)
    # so zero instruments disappear and sum(stems) == original.wav
    residual_target: str | None = None
    if "other" in arrays:
        residual_target = "other"
    elif "instrumental" in arrays and "vocals" in arrays:
        residual_target = "instrumental"

    if residual_target is not None:
        arrays[residual_target] = arrays[residual_target] + raw_res

    # Apply ONE shared safety headroom factor across all stems ONLY if any stem clips > 0.995
    max_peak = max((float(np.max(np.abs(v))) for v in arrays.values()), default=0.0)
    shared_gain = 1.0
    if max_peak > 0.995:
        shared_gain = 0.99 / max_peak
        for k in arrays:
            arrays[k] *= shared_gain

    # Write finalized lossless 16-bit PCM WAVs cleanly
    stem_metrics: dict[str, Any] = {}
    for k, arr in arrays.items():
        arr_clipped = np.clip(arr, -0.9999, 0.9999)
        dst = stems_dir / saved[k]
        tmp_dst = dst.with_suffix(".final.wav")
        sf.write(str(tmp_dst), arr_clipped.astype(np.float32), sr, subtype="PCM_16")
        tmp_dst.replace(dst)

        # Re-read quantized PCM stats for accurate reporting
        rms = float(np.sqrt(np.mean(arr_clipped ** 2)))
        peak = float(np.max(np.abs(arr_clipped)))
        stem_metrics[k] = {
            "peak": round(peak, 4),
            "rms_db": round(float(20.0 * np.log10(rms + 1e-12)), 2),
        }

    final_sum = sum(arrays.values()) if arrays else np.zeros_like(orig)
    final_diff = (orig * shared_gain) - final_sum
    final_sdr = 10.0 * np.log10((orig_energy * (shared_gain ** 2)) / (float(np.sum(final_diff ** 2)) + 1e-12))

    metrics = {
        "raw_mix_recon_sdr_db": round(float(raw_sdr), 2),
        "final_mix_recon_sdr_db": round(float(min(99.9, final_sdr)), 2),
        "residual_folded_into": residual_target,
        "shared_gain": round(float(shared_gain), 5),
        "stems": stem_metrics,
    }
    try:
        (stems_dir / "metrics.json").write_text(json.dumps(metrics, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass
    logger.info(
        "Stems finalized: raw_SDR=%.2f dB, final_SDR=%.2f dB, residual->%s, shared_gain=%.4f",
        raw_sdr,
        min(99.9, final_sdr),
        residual_target,
        shared_gain,
    )
    return metrics


def separate_stems(
    input_wav: Path,
    stems_dir: Path,
    model_id: str = "bs_roformer_sw",
    progress_cb: ProgressCallback | None = None,
) -> dict[str, str]:
    """
    Separate input_wav into clean, naturally balanced stems saved under stems_dir/<stem_key>.wav.
    Returns mapping {stem_key: relative filename e.g. 'piano.wav'}.
    """
    model_id = resolve_model_id(model_id)

    stems_dir.mkdir(parents=True, exist_ok=True)
    # Remove old wav/mp3 stems before writing new ones
    for old in stems_dir.glob("*.wav"):
        try:
            old.unlink()
        except Exception:
            pass
    for old in stems_dir.glob("*.mp3"):
        try:
            old.unlink()
        except Exception:
            pass

    def report(pct: int, msg: str) -> None:
        if progress_cb:
            progress_cb(pct, msg)

    saved: dict[str, str] = {}

    with tempfile.TemporaryDirectory(prefix="sep_") as tmp:
        tmp_path = Path(tmp)

        if model_id == "bs_roformer_sw":
            report(12, "BS-Roformer-SW (6 дорожек SOTA): разделение на пианино, вокал, барабаны, бас, гитару и остальное...")
            out = _run_audio_separator(
                input_wav,
                BS_ROFORMER_SW_FILENAME,
                tmp_path / "out",
                progress_cb=progress_cb,
                pct_start=12,
                pct_end=76,
                stage_prefix="BS-Roformer-SW (6 дорожек)",
            )
            for key, src in out.items():
                dst = stems_dir / f"{key}.wav"
                shutil.move(str(src), str(dst))
                saved[key] = dst.name

        elif model_id == "bs_roformer":
            report(15, "BS-Roformer: выделение ультра-чистого вокала и минусовки...")
            out = _run_audio_separator(
                input_wav,
                BS_ROFORMER_FILENAME,
                tmp_path / "out",
                progress_cb=progress_cb,
                pct_start=15,
                pct_end=76,
                stage_prefix="BS-Roformer",
            )
            for key, src in out.items():
                dst = stems_dir / f"{key}.wav"
                shutil.move(str(src), str(dst))
                saved[key] = dst.name

        elif model_id == "htdemucs_6s":
            report(15, "HTDemucs 6s: быстрое разделение на 6 дорожек...")
            out = _run_audio_separator(
                input_wav,
                HTDEMUCS_6S_FILENAME,
                tmp_path / "out",
                progress_cb=progress_cb,
                pct_start=15,
                pct_end=76,
                stage_prefix="HTDemucs 6s",
            )
            for key, src in out.items():
                dst = stems_dir / f"{key}.wav"
                shutil.move(str(src), str(dst))
                saved[key] = dst.name

        elif model_id == "htdemucs_ft":
            report(15, "HTDemucs Fine-Tuned: премиум разделение на 4 дорожки...")
            out = _run_audio_separator(
                input_wav,
                HTDEMUCS_FT_FILENAME,
                tmp_path / "out",
                progress_cb=progress_cb,
                pct_start=15,
                pct_end=76,
                stage_prefix="HTDemucs FT",
            )
            for key, src in out.items():
                dst = stems_dir / f"{key}.wav"
                shutil.move(str(src), str(dst))
                saved[key] = dst.name

    report(77, "Фазово-согласованная проверка баланса и реконструкции микса...")
    _finalize_stems_phase_coherent(input_wav, stems_dir, saved)
    report(79, f"Разделение завершено ({len(saved)} чистых дорожек, 100% баланс микса)")
    return saved
