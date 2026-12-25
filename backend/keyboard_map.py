"""Extracts exact 88-key pixel geometry from images.png for pixel-accurate overlays."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

NOTE_NAMES_LATIN = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
NOTE_NAMES_RU = ["До", "До#", "Ре", "Ре#", "Ми", "Фа", "Фа#", "Соль", "Соль#", "Ля", "Ля#", "Си"]
BLACK_PITCH_CLASSES = {1, 3, 6, 8, 10}


def midi_to_names(midi: int) -> dict[str, Any]:
    pc = midi % 12
    octave = (midi // 12) - 1
    return {
        "midi": midi,
        "pitch_class": pc,
        "octave": octave,
        "name": f"{NOTE_NAMES_LATIN[pc]}{octave}",
        "name_short": NOTE_NAMES_LATIN[pc],
        "name_ru": f"{NOTE_NAMES_RU[pc]}{octave}",
        "name_ru_short": NOTE_NAMES_RU[pc],
        "is_black": pc in BLACK_PITCH_CLASSES,
    }


def extract_keyboard_layout(image_path: str | Path) -> dict[str, Any]:
    """Return exact pixel bounding boxes for all 88 keys (A0..C8) of images.png."""
    img_path = Path(image_path)
    img_raw = Image.open(img_path)
    width, height = img_raw.size

    # Use exact companion geometry JSON if it matches current images.png dimensions
    geom_path = img_path.parent / "data" / "keyboard_geometry.json"
    if geom_path.exists():
        try:
            saved = json.loads(geom_path.read_text(encoding="utf-8"))
            if saved.get("image_width") == width and saved.get("image_height") == height and len(saved.get("keys", [])) == 88:
                return saved
        except Exception:
            pass

    img = img_raw.convert("L")
    arr = np.array(img)
    height, width = arr.shape

    non_white = arr < 240
    ys, xs = np.where(non_white)
    kb_x0, kb_x1 = int(xs.min()), int(xs.max())
    kb_y0, kb_y1 = int(ys.min()), int(ys.max())

    # White key borders in lower section of keyboard (below black keys)
    y_white = kb_y1 - 12
    row_white = arr[y_white, kb_x0 : kb_x1 + 1]
    dark_w = np.where(row_white < 200)[0] + kb_x0
    borders: list[list[int]] = []
    for x in dark_w:
        x_int = int(x)
        if not borders or x_int > borders[-1][1] + 1:
            borders.append([x_int, x_int])
        else:
            borders[-1][1] = x_int

    # Black keys in upper section of keyboard
    y_black = kb_y0 + 20
    row_black = arr[y_black, kb_x0 : kb_x1 + 1]
    dark_b = np.where(row_black < 50)[0] + kb_x0
    blacks: list[list[int]] = []
    for x in dark_b:
        x_int = int(x)
        if not blacks or x_int > blacks[-1][1] + 1:
            blacks.append([x_int, x_int])
        else:
            blacks[-1][1] = x_int

    b_x_mid = (blacks[0][0] + blacks[0][1]) // 2
    col = arr[kb_y0 : kb_y1 + 1, b_x_mid]
    dark_col = np.where(col < 50)[0] + kb_y0
    bk_y0, bk_y1 = int(dark_col.min()), int(dark_col.max())

    wi = 0
    bi = 0
    keys: list[dict[str, Any]] = []
    for midi in range(21, 109):  # A0 (21) to C8 (108)
        info = midi_to_names(midi)
        if info["is_black"]:
            bx0, bx1 = blacks[bi]
            x = float(bx0)
            y = float(bk_y0)
            w = float(bx1 - bx0 + 1)
            h = float(bk_y1 - bk_y0 + 1)
            bi += 1
        else:
            wx0 = borders[wi][1]
            wx1 = borders[wi + 1][0]
            x = float(wx0)
            y = float(kb_y0 + 1)
            w = float(wx1 - wx0)
            h = float((kb_y1 - 1) - (kb_y0 + 1) + 1)
            wi += 1

        keys.append(
            {
                **info,
                "x": x,
                "y": y,
                "w": w,
                "h": h,
                "cx": x + w / 2.0,
            }
        )

    return {
        "image_width": int(width),
        "image_height": int(height),
        "keyboard_bbox": {
            "x": kb_x0,
            "y": kb_y0,
            "w": kb_x1 - kb_x0 + 1,
            "h": kb_y1 - kb_y0 + 1,
            "x1": kb_x1,
            "y1": kb_y1,
        },
        "black_key_y": {"y0": bk_y0, "y1": bk_y1, "h": bk_y1 - bk_y0 + 1},
        "keys": keys,
    }


if __name__ == "__main__":
    layout = extract_keyboard_layout(Path(__file__).resolve().parent.parent / "images.png")
    print(json.dumps({"bbox": layout["keyboard_bbox"], "count": len(layout["keys"])}, indent=2))
