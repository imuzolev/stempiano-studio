"""Project & background job persistence for Stem Separator & Piano Trainer."""

from __future__ import annotations

import json
import threading
import time
import uuid
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
PROJECTS_DIR = DATA_DIR / "projects"
MODELS_DIR = DATA_DIR / "models"

PROJECTS_DIR.mkdir(parents=True, exist_ok=True)
MODELS_DIR.mkdir(parents=True, exist_ok=True)

_LOCK = threading.RLock()
_ACTIVE_JOBS: dict[str, dict[str, Any]] = {}


def project_dir(project_id: str) -> Path:
    d = PROJECTS_DIR / project_id
    d.mkdir(parents=True, exist_ok=True)
    return d


def meta_path(project_id: str) -> Path:
    return project_dir(project_id) / "meta.json"


def save_project_meta(project_id: str, meta: dict[str, Any]) -> dict[str, Any]:
    with _LOCK:
        meta["id"] = project_id
        meta["updated_at"] = time.time()
        p = meta_path(project_id)
        tmp = p.with_suffix(".tmp")
        tmp.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(p)
        return meta


def load_project_meta(project_id: str) -> dict[str, Any] | None:
    p = meta_path(project_id)
    if not p.exists():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None


def list_projects() -> list[dict[str, Any]]:
    projects: list[dict[str, Any]] = []
    if not PROJECTS_DIR.exists():
        return projects
    for entry in PROJECTS_DIR.iterdir():
        if entry.is_dir():
            meta = load_project_meta(entry.name)
            if meta:
                projects.append(meta)
    # Put featured/default project first, then newest first
    projects.sort(key=lambda m: (not m.get("is_default", False), -float(m.get("created_at", 0))))
    return projects


def create_job(project_id: str, kind: str, description: str) -> dict[str, Any]:
    job_id = str(uuid.uuid4())[:12]
    job = {
        "job_id": job_id,
        "project_id": project_id,
        "kind": kind,
        "description": description,
        "status": "queued",
        "progress": 0,
        "stage": "В очереди...",
        "error": None,
        "created_at": time.time(),
        "updated_at": time.time(),
    }
    with _LOCK:
        _ACTIVE_JOBS[job_id] = job
    return job


def update_job(
    job_id: str,
    *,
    status: str | None = None,
    progress: int | None = None,
    stage: str | None = None,
    error: str | None = None,
) -> dict[str, Any] | None:
    with _LOCK:
        job = _ACTIVE_JOBS.get(job_id)
        if not job:
            return None
        if status is not None:
            job["status"] = status
        if progress is not None:
            job["progress"] = max(0, min(100, int(progress)))
        if stage is not None:
            job["stage"] = stage
        if error is not None:
            job["error"] = error
        job["updated_at"] = time.time()
        return dict(job)


def get_job(job_id: str) -> dict[str, Any] | None:
    with _LOCK:
        job = _ACTIVE_JOBS.get(job_id)
        return dict(job) if job else None


def get_project_jobs(project_id: str) -> list[dict[str, Any]]:
    with _LOCK:
        return [dict(j) for j in _ACTIVE_JOBS.values() if j["project_id"] == project_id]
