"""Pre-process the attached audio file in the project root with live % and ETA progress reporting."""

from __future__ import annotations

import argparse
import json
import shutil
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from backend.jobs import DATA_DIR, project_dir, save_project_meta
from backend.separator import MODEL_BY_ID, convert_to_wav, resolve_model_id, separate_stems
from backend.transcriber import transcribe_piano

DEFAULT_AUDIO = ROOT / "RBC MUSIC - Его имя - Чудный (HOLYCHORDS).mp3"
DEFAULT_PROJECT_ID = "default-chudnyi"
PROGRESS_FILE = DATA_DIR / "progress.json"


def write_progress(pct: float, stage: str, started_at: float, status: str = "running", detail: str = "") -> None:
    elapsed = max(0.1, time.time() - started_at)
    eta_sec = None
    if 2.0 <= pct < 100.0:
        eta_sec = max(0.0, elapsed * (100.0 - pct) / pct)
    elif pct >= 100.0:
        eta_sec = 0.0

    payload = {
        "status": status,
        "percent": round(float(pct), 1),
        "stage": stage,
        "detail": detail,
        "elapsed_sec": round(elapsed, 1),
        "eta_sec": round(eta_sec, 1) if eta_sec is not None else None,
        "updated_at": time.time(),
    }
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    tmp = PROGRESS_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(PROGRESS_FILE)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default="bs_roformer_sw")
    args = parser.parse_args()
    model_id = resolve_model_id(args.model)

    if not DEFAULT_AUDIO.exists():
        raise FileNotFoundError(f"Attached audio not found: {DEFAULT_AUDIO}")

    started_at = time.time()
    pdir = project_dir(DEFAULT_PROJECT_ID)
    orig_wav = pdir / "original.wav"
    stems_dir = pdir / "stems"
    transposed_dir = pdir / "transposed"
    if transposed_dir.exists():
        shutil.rmtree(transposed_dir, ignore_errors=True)

    try:
        write_progress(5, "Этап 1/3: Конвертация аудио через FFmpeg (44.1 kHz Stereo WAV)", started_at)
        print(f"[ 5%] Converting {DEFAULT_AUDIO.name} to 44.1kHz stereo WAV...", flush=True)
        duration = convert_to_wav(DEFAULT_AUDIO, orig_wav)
        print(f"      Duration: {duration:.2f}s", flush=True)

        meta = save_project_meta(
            DEFAULT_PROJECT_ID,
            {
                "id": DEFAULT_PROJECT_ID,
                "title": "RBC MUSIC — Его имя - Чудный",
                "source_filename": DEFAULT_AUDIO.name,
                "is_default": True,
                "duration": round(duration, 3),
                "stems": {},
                "model_id": model_id,
                "model_name": MODEL_BY_ID[model_id]["name"].split("(")[0].strip(),
                "created_at": time.time(),
            },
        )

        def on_progress(pct: int, msg: str) -> None:
            write_progress(pct, msg, started_at)
            print(f"[{pct:3d}%] {msg}", flush=True)

        on_progress(10, f"Этап 2/3: Чистое разделение дорожек ({model_id})...")
        stems = separate_stems(
            orig_wav,
            stems_dir,
            model_id=model_id,
            progress_cb=on_progress,
        )
        meta["stems"] = stems
        metrics_file = stems_dir / "metrics.json"
        if metrics_file.exists():
            try:
                meta["separation_metrics"] = json.loads(metrics_file.read_text(encoding="utf-8"))
            except Exception:
                pass
        save_project_meta(DEFAULT_PROJECT_ID, meta)
        print(f"      Saved stems: {list(stems.keys())}", flush=True)

        target_audio = orig_wav
        if "piano" in stems and (stems_dir / stems["piano"]).exists():
            target_audio = stems_dir / stems["piano"]
        elif "instrumental" in stems and (stems_dir / stems["instrumental"]).exists():
            target_audio = stems_dir / stems["instrumental"]

        on_progress(80, f"Этап 3/3: Распознавание нот пианино ({target_audio.name})...")
        notes_data = transcribe_piano(
            target_audio,
            pdir / "piano.mid",
            pdir / "notes.json",
            duration=duration,
            progress_cb=on_progress,
        )
        meta["note_count"] = notes_data["note_count"]
        meta["bpm"] = notes_data["bpm"]
        meta["key_signature"] = notes_data["key_signature"]
        save_project_meta(DEFAULT_PROJECT_ID, meta)
        write_progress(
            100,
            f"Готово! Распознано {notes_data['note_count']} нот ({notes_data['key_signature']}, ~{round(notes_data['bpm'])} BPM)",
            started_at,
            status="completed",
        )
        print(
            f"[100%] DONE! {notes_data['note_count']} notes | Key: {notes_data['key_signature']} | BPM: {notes_data['bpm']}",
            flush=True,
        )
    except Exception as exc:
        write_progress(0, f"Ошибка: {exc}", started_at, status="failed")
        raise


if __name__ == "__main__":
    main()
