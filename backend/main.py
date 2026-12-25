"""FastAPI web server for StemPiano Studio (Stem Separation + images.png Piano Trainer)."""

from __future__ import annotations

import json
import logging
import mimetypes
import re
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

# Ensure .mjs ES modules (SignalsmithStretch.mjs) serve with proper JS MIME type on Windows
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("application/wasm", ".wasm")

from fastapi import Body, FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from backend.jobs import (
    ROOT_DIR,
    create_job,
    get_job,
    get_project_jobs,
    list_projects,
    load_project_meta,
    project_dir,
    save_project_meta,
    update_job,
)
from backend.keyboard_map import extract_keyboard_layout
from backend.separator import (
    MODEL_BY_ID,
    SEPARATION_MODELS,
    convert_to_wav,
    convert_wav_to_mp3,
    resolve_model_id,
    separate_stems,
    transpose_midi,
    transpose_wav,
)
from backend.transcriber import transcribe_piano, transcribe_project_instruments

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
logger = logging.getLogger("stempiano")

FRONTEND_DIR = ROOT_DIR / "frontend"
IMAGES_PNG_PATH = ROOT_DIR / "images.png"

app = FastAPI(title="StemPiano Studio", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")

_KEYBOARD_LAYOUT_CACHE: dict[str, Any] | None = None
_KEYBOARD_LAYOUT_MTIME: float | None = None
_WORKER_LOCK = threading.Lock()


def _get_keyboard_layout() -> dict[str, Any]:
    global _KEYBOARD_LAYOUT_CACHE, _KEYBOARD_LAYOUT_MTIME
    mtime = IMAGES_PNG_PATH.stat().st_mtime if IMAGES_PNG_PATH.exists() else None
    if _KEYBOARD_LAYOUT_CACHE is None or _KEYBOARD_LAYOUT_MTIME != mtime:
        _KEYBOARD_LAYOUT_CACHE = extract_keyboard_layout(IMAGES_PNG_PATH)
        _KEYBOARD_LAYOUT_MTIME = mtime
    return _KEYBOARD_LAYOUT_CACHE


def _slugify(name: str) -> str:
    stem = Path(name).stem
    clean = re.sub(r"[^a-zA-Z0-9а-яА-ЯёЁ_-]+", "-", stem).strip("-")
    return (clean[:40] or "track") + "-" + str(uuid.uuid4())[:6]


def _enrich_project(meta: dict[str, Any]) -> dict[str, Any]:
    pid = meta["id"]
    pdir = project_dir(pid)
    stems_dir = pdir / "stems"
    out = dict(meta)

    ver = int(meta.get("updated_at") or 0)
    ver_q = f"?v={ver}" if ver else ""
    orig_wav = pdir / "original.wav"
    if orig_wav.exists():
        out["original_url"] = f"/api/projects/{pid}/original{ver_q}"
    else:
        out["original_url"] = None

    stems_info: dict[str, Any] = {}
    for stem_key, fname in (meta.get("stems") or {}).items():
        if (stems_dir / fname).exists():
            stems_info[stem_key] = {
                "filename": fname,
                "url": f"/api/projects/{pid}/stems/{stem_key}{ver_q}",
            }
    out["stems"] = stems_info
    has_piano_notes = (pdir / "notes.json").exists()
    has_guitar_notes = (pdir / "guitar_notes.json").exists()
    has_bass_notes = (pdir / "bass_notes.json").exists()
    has_piano_midi = (pdir / "piano.mid").exists()
    has_guitar_midi = (pdir / "guitar.mid").exists()
    has_bass_midi = (pdir / "bass.mid").exists()

    out["has_notes"] = has_piano_notes
    out["has_guitar_notes"] = has_guitar_notes
    out["has_bass_notes"] = has_bass_notes
    out["has_midi"] = has_piano_midi
    out["has_guitar_midi"] = has_guitar_midi
    out["has_bass_midi"] = has_bass_midi
    out["midi_available"] = {
        "piano": has_piano_midi,
        "guitar": has_guitar_midi,
        "bass": has_bass_midi,
    }
    return out


def _run_pipeline_job(
    job_id: str,
    project_id: str,
    source_file: Path | None,
    model_id: str,
    do_separate: bool,
    do_transcribe: bool,
    transcribe_instrument: str = "all",
) -> None:
    """Execute FFmpeg conversion, stem separation, and/or multi-instrument transcription sequentially."""
    with _WORKER_LOCK:
        try:
            update_job(job_id, status="running", progress=3, stage="Подготовка аудио...")
            pdir = project_dir(project_id)
            meta = load_project_meta(project_id)
            if not meta:
                raise RuntimeError("Проект не найден")

            orig_wav = pdir / "original.wav"
            if source_file is not None and source_file.exists():
                update_job(job_id, progress=6, stage="FFmpeg: извлечение и конвертация аудио (44.1 kHz Stereo WAV)...")
                duration = convert_to_wav(source_file, orig_wav)
                meta["duration"] = round(duration, 3)
                save_project_meta(project_id, meta)
            elif not orig_wav.exists():
                raise RuntimeError("Отсутствует исходный аудиофайл original.wav")

            duration = float(meta.get("duration", 0.0))

            if do_separate:
                import shutil
                transposed_dir = pdir / "transposed"
                if transposed_dir.exists():
                    shutil.rmtree(transposed_dir, ignore_errors=True)
                stems_dir = pdir / "stems"
                resolved_model = resolve_model_id(model_id)
                stems = separate_stems(
                    orig_wav,
                    stems_dir,
                    model_id=resolved_model,
                    progress_cb=lambda pct, msg: update_job(job_id, progress=pct, stage=msg),
                )
                meta["stems"] = stems
                meta["model_id"] = resolved_model
                meta["model_name"] = MODEL_BY_ID.get(resolved_model, {}).get("name", resolved_model).split("(")[0].strip()
                metrics_file = stems_dir / "metrics.json"
                if metrics_file.exists():
                    try:
                        meta["separation_metrics"] = json.loads(metrics_file.read_text(encoding="utf-8"))
                    except Exception:
                        pass
                save_project_meta(project_id, meta)

            if do_transcribe:
                transcribe_project_instruments(
                    pdir,
                    meta,
                    instrument=transcribe_instrument,
                    progress_cb=lambda pct, msg: update_job(job_id, progress=pct, stage=msg),
                )
                save_project_meta(project_id, meta)

            update_job(job_id, status="completed", progress=100, stage="Готово!")
        except Exception as exc:
            logger.exception("Job %s failed", job_id)
            update_job(job_id, status="failed", error=str(exc), stage=f"Ошибка: {exc}")


# ---------------- Routes ----------------
@app.get("/", response_class=HTMLResponse)
async def serve_index() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "index.html")


@app.get("/assets/images.png")
async def serve_keyboard_image() -> FileResponse:
    if not IMAGES_PNG_PATH.exists():
        raise HTTPException(status_code=404, detail="images.png not found")
    return FileResponse(
        IMAGES_PNG_PATH,
        media_type="image/png",
        headers={"Cache-Control": "no-cache, must-revalidate"},
    )


@app.get("/api/keyboard-layout")
async def api_keyboard_layout() -> dict[str, Any]:
    return _get_keyboard_layout()


@app.get("/api/models")
async def api_models() -> dict[str, Any]:
    return {"models": SEPARATION_MODELS}


@app.get("/api/projects")
async def api_list_projects() -> dict[str, Any]:
    items = [_enrich_project(m) for m in list_projects()]
    return {"projects": items}


@app.get("/api/projects/{project_id}")
async def api_get_project(project_id: str) -> dict[str, Any]:
    meta = load_project_meta(project_id)
    if not meta:
        raise HTTPException(status_code=404, detail="Project not found")
    pdir = project_dir(project_id)

    def _read_score(fname: str) -> dict[str, Any] | None:
        fpath = pdir / fname
        if not fpath.exists():
            return None
        try:
            return json.loads(fpath.read_text(encoding="utf-8"))
        except Exception as exc:
            logger.warning("Failed to parse %s: %s", fpath, exc)
            return None

    piano_notes = _read_score("notes.json")
    guitar_notes = _read_score("guitar_notes.json")
    bass_notes = _read_score("bass_notes.json")

    jobs = get_project_jobs(project_id)
    active_job = next((j for j in reversed(jobs) if j["status"] in ("queued", "running")), None)

    return {
        "project": _enrich_project(meta),
        "notes": piano_notes,
        "scores": {
            "piano": piano_notes,
            "guitar": guitar_notes,
            "bass": bass_notes,
        },
        "active_job": active_job,
    }


@app.post("/api/upload")
async def api_upload(
    file: UploadFile = File(...),
    model: str = Form("bs_roformer_sw"),
    transcribe: str = Form("true"),
) -> dict[str, Any]:
    if not file.filename:
        raise HTTPException(status_code=400, detail="Файл не выбран")

    model = resolve_model_id(model)

    pid = _slugify(file.filename)
    pdir = project_dir(pid)
    raw_dir = pdir / "raw"
    raw_dir.mkdir(parents=True, exist_ok=True)

    safe_ext = Path(file.filename).suffix[:10] or ".bin"
    raw_path = raw_dir / f"upload{safe_ext}"
    with raw_path.open("wb") as out_f:
        while True:
            chunk = await file.read(1024 * 1024)
            if not chunk:
                break
            out_f.write(chunk)

    meta = save_project_meta(
        pid,
        {
            "id": pid,
            "title": Path(file.filename).stem,
            "source_filename": file.filename,
            "is_default": False,
            "duration": 0.0,
            "stems": {},
            "model_id": model,
            "model_name": MODEL_BY_ID[model]["name"].split("(")[0].strip(),
            "created_at": time.time(),
        },
    )

    do_transcribe = transcribe.lower() in ("1", "true", "yes", "on")
    job = create_job(pid, "upload_separate", f"Обработка {file.filename}")
    t = threading.Thread(
        target=_run_pipeline_job,
        args=(job["job_id"], pid, raw_path, model, True, do_transcribe),
        daemon=True,
    )
    t.start()

    return {"project": _enrich_project(meta), "job": job}


class SeparateRequest(BaseModel):
    model: str = "bs_roformer_sw"
    transcribe: bool = True


@app.post("/api/projects/{project_id}/separate")
async def api_reseparate(project_id: str, body: SeparateRequest) -> dict[str, Any]:
    meta = load_project_meta(project_id)
    if not meta:
        raise HTTPException(status_code=404, detail="Project not found")
    model = resolve_model_id(body.model)
    job = create_job(project_id, "separate", f"Разделение ({model})")
    t = threading.Thread(
        target=_run_pipeline_job,
        args=(job["job_id"], project_id, None, model, True, body.transcribe),
        daemon=True,
    )
    t.start()
    return {"job": job}


class TranscribeRequest(BaseModel):
    instrument: str = "all"


@app.post("/api/projects/{project_id}/transcribe")
async def api_retranscribe(
    project_id: str,
    instrument: str | None = Query(None),
    body: TranscribeRequest | None = Body(default=None),
) -> dict[str, Any]:
    meta = load_project_meta(project_id)
    if not meta:
        raise HTTPException(status_code=404, detail="Project not found")

    inst = (instrument or (body.instrument if body else "all") or "all").strip().lower()
    if inst not in ("all", "piano", "guitar", "bass", "guitar_bass"):
        raise HTTPException(status_code=400, detail=f"Invalid instrument '{inst}'")

    labels = {
        "all": "Распознавание пианино, гитары и бас-гитары",
        "piano": "Распознавание партии пианино",
        "guitar": "Распознавание партии гитары (6 струн)",
        "bass": "Распознавание партии бас-гитары (4 струны)",
        "guitar_bass": "Распознавание партий гитары и бас-гитары",
    }
    job = create_job(project_id, "transcribe", labels[inst])
    t = threading.Thread(
        target=_run_pipeline_job,
        args=(job["job_id"], project_id, None, meta.get("model_id", "bs_roformer_sw"), False, True, inst),
        daemon=True,
    )
    t.start()
    return {"job": job, "instrument": inst}


@app.get("/api/jobs/{job_id}")
async def api_job_status(job_id: str) -> dict[str, Any]:
    job = get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found")
    return job


def _clamp_transpose(semitones: int) -> int:
    return max(-12, min(12, int(semitones)))


def _transpose_tag(semitones: int) -> str:
    return f"+{semitones}st" if semitones > 0 else f"{semitones}st"


def _resolve_audio_file(project_id: str, stem_key: str, transpose: int) -> Path:
    pdir = project_dir(project_id)
    if stem_key == "original":
        src = pdir / "original.wav"
    else:
        src = pdir / "stems" / f"{stem_key}.wav"
    if not src.exists():
        raise HTTPException(status_code=404, detail=f"Audio '{stem_key}' not found")

    t = _clamp_transpose(transpose)
    if t == 0:
        return src
    dst = pdir / "transposed" / f"st_{t}" / f"{stem_key}.wav"
    return transpose_wav(src, dst, t, stem_key=stem_key)


class PrepareTransposeRequest(BaseModel):
    semitones: int = 0
    targets: list[str] = ["original"]


@app.post("/api/projects/{project_id}/prepare-transpose")
def api_prepare_transpose(project_id: str, body: PrepareTransposeRequest) -> dict[str, Any]:
    meta = load_project_meta(project_id)
    if not meta:
        raise HTTPException(status_code=404, detail="Project not found")
    t = _clamp_transpose(body.semitones)
    if t == 0:
        return {"semitones": 0, "ready": body.targets}

    pdir = project_dir(project_id)
    valid_targets: list[str] = []
    for key in dict.fromkeys(body.targets):
        if key == "original" and (pdir / "original.wav").exists():
            valid_targets.append(key)
        elif re.match(r"^[a-zA-Z0-9_-]+$", key) and (pdir / "stems" / f"{key}.wav").exists():
            valid_targets.append(key)

    if len(valid_targets) <= 1:
        for k in valid_targets:
            _resolve_audio_file(project_id, k, t)
    else:
        with ThreadPoolExecutor(max_workers=min(4, len(valid_targets))) as pool:
            futs = [pool.submit(_resolve_audio_file, project_id, k, t) for k in valid_targets]
            for f in futs:
                f.result()

    return {"semitones": t, "ready": valid_targets}


@app.get("/api/projects/{project_id}/original")
def api_stream_original(project_id: str, transpose: int = Query(0, ge=-12, le=12)) -> FileResponse:
    wav = _resolve_audio_file(project_id, "original", transpose)
    suffix = f"_{_transpose_tag(transpose)}" if transpose != 0 else ""
    return FileResponse(
        wav,
        media_type="audio/wav",
        filename=f"{project_id}_original{suffix}.wav",
        headers={"Cache-Control": "no-cache"},
    )


@app.get("/api/projects/{project_id}/stems/{stem_key}")
def api_stream_stem(
    project_id: str,
    stem_key: str,
    transpose: int = Query(0, ge=-12, le=12),
) -> FileResponse:
    if not re.match(r"^[a-zA-Z0-9_-]+$", stem_key):
        raise HTTPException(status_code=400, detail="Invalid stem key")
    wav = _resolve_audio_file(project_id, stem_key, transpose)
    suffix = f"_{_transpose_tag(transpose)}" if transpose != 0 else ""
    return FileResponse(
        wav,
        media_type="audio/wav",
        filename=f"{project_id}_{stem_key}{suffix}.wav",
        headers={"Cache-Control": "no-cache"},
    )


@app.get("/api/projects/{project_id}/stems/{stem_key}/mp3")
def api_download_stem_mp3(
    project_id: str,
    stem_key: str,
    transpose: int = Query(0, ge=-12, le=12),
) -> FileResponse:
    if not re.match(r"^[a-zA-Z0-9_-]+$", stem_key):
        raise HTTPException(status_code=400, detail="Invalid stem key")
    wav = _resolve_audio_file(project_id, stem_key, transpose)
    pdir = project_dir(project_id)
    if transpose == 0:
        mp3_path = pdir / "stems" / f"{stem_key}.mp3"
    else:
        mp3_path = pdir / "transposed" / f"st_{transpose}" / f"{stem_key}.mp3"
    mp3 = convert_wav_to_mp3(wav, mp3_path)
    suffix = f"_{_transpose_tag(transpose)}" if transpose != 0 else ""
    return FileResponse(mp3, media_type="audio/mpeg", filename=f"{project_id}_{stem_key}{suffix}.mp3")


_MIDI_SPECS: dict[str, tuple[str, int, int]] = {
    "piano": ("piano.mid", 21, 108),
    "guitar": ("guitar.mid", 28, 108),
    "bass": ("bass.mid", 16, 96),
}


@app.get("/api/projects/{project_id}/midi")
def api_download_midi(
    project_id: str,
    instrument: str = Query("piano"),
    transpose: int = Query(0, ge=-12, le=12),
) -> FileResponse:
    inst = (instrument or "piano").strip().lower()
    if inst not in _MIDI_SPECS:
        raise HTTPException(status_code=400, detail="Invalid instrument (expected piano, guitar, or bass)")
    midi_fname, min_p, max_p = _MIDI_SPECS[inst]

    pdir = project_dir(project_id)
    midi = pdir / midi_fname
    if not midi.exists():
        raise HTTPException(status_code=404, detail=f"MIDI for '{inst}' not found")
    t = _clamp_transpose(transpose)
    if t != 0:
        midi = transpose_midi(
            midi,
            pdir / "transposed" / f"st_{t}" / midi_fname,
            t,
            min_pitch=min_p,
            max_pitch=max_p,
        )
    suffix = f"_{_transpose_tag(t)}" if t != 0 else ""
    return FileResponse(midi, media_type="audio/midi", filename=f"{project_id}_{inst}{suffix}.mid")
