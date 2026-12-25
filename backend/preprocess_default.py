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

from backend.jobs import DATA_DIR, load_project_meta, project_dir, save_project_meta
from backend.separator import MODEL_BY_ID, convert_to_wav, resolve_model_id, separate_stems
from backend.transcriber import transcribe_project_instruments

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
    parser.add_argument(
        "--transcribe-only",
        action="store_true",
        help="Skip stem separation and transcribe instruments from existing stems in default-chudnyi.",
    )
    parser.add_argument(
        "--instrument",
        default="all",
        choices=["all", "piano", "guitar", "bass", "guitar_bass"],
        help="Which instrument(s) to transcribe.",
    )
    args = parser.parse_args()
    model_id = resolve_model_id(args.model)

    started_at = time.time()
    pdir = project_dir(DEFAULT_PROJECT_ID)
    orig_wav = pdir / "original.wav"
    stems_dir = pdir / "stems"

    try:
        def on_progress(pct: int, msg: str) -> None:
            write_progress(pct, msg, started_at)
            print(f"[{pct:3d}%] {msg}", flush=True)

        if args.transcribe_only:
            meta = load_project_meta(DEFAULT_PROJECT_ID)
            if not meta:
                raise RuntimeError(f"Default project metadata not found in {pdir}")
            on_progress(10, f"Распознавание инструментов ({args.instrument}) на готовых стемах...")
            transcribe_project_instruments(
                pdir,
                meta,
                instrument=args.instrument,
                progress_cb=on_progress,
            )
            save_project_meta(DEFAULT_PROJECT_ID, meta)
            summary = (
                f"Готово! Пианино: {meta.get('note_count', 0)} нот | "
                f"Гитара: {meta.get('guitar_note_count', 0)} нот | "
                f"Бас: {meta.get('bass_note_count', 0)} нот"
            )
            write_progress(100, summary, started_at, status="completed")
            print(f"[100%] {summary}", flush=True)
            return

        if not DEFAULT_AUDIO.exists():
            raise FileNotFoundError(f"Attached audio not found: {DEFAULT_AUDIO}")

        transposed_dir = pdir / "transposed"
        if transposed_dir.exists():
            shutil.rmtree(transposed_dir, ignore_errors=True)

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

        on_progress(80, "Этап 3/3: Распознавание нот пианино, гитары и бас-гитары...")
        transcribe_project_instruments(
            pdir,
            meta,
            instrument=args.instrument,
            progress_cb=on_progress,
        )
        save_project_meta(DEFAULT_PROJECT_ID, meta)
        summary = (
            f"Готово! Пианино: {meta.get('note_count', 0)} | "
            f"Гитара: {meta.get('guitar_note_count', 0)} | "
            f"Бас: {meta.get('bass_note_count', 0)} нот "
            f"({meta.get('key_signature')}, ~{round(float(meta.get('bpm') or 90))} BPM)"
        )
        write_progress(100, summary, started_at, status="completed")
        print(f"[100%] DONE! {summary}", flush=True)
    except Exception as exc:
        write_progress(0, f"Ошибка: {exc}", started_at, status="failed")
        raise


if __name__ == "__main__":
    main()
