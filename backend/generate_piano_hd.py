"""Generate a studio-photorealistic 4K (4200x540) 88-key grand piano keyboard image (images.png)
and save exact pixel-accurate key geometry to data/keyboard_geometry.json.
"""

from __future__ import annotations

import json
import shutil
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
OUT_IMAGE = ROOT / "images.png"
BACKUP_IMAGE = ROOT / "images_legacy.png"
GEOMETRY_JSON = ROOT / "data" / "keyboard_geometry.json"

NOTE_NAMES_LATIN = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
NOTE_NAMES_RU = ["До", "До#", "Ре", "Ре#", "Ми", "Фа", "Фа#", "Соль", "Соль#", "Ля", "Ля#", "Си"]
BLACK_PITCH_CLASSES = {1, 3, 6, 8, 10}

# Authentic grand-piano optical offsets for black keys (fraction of white key width from the border)
BLACK_OFFSET_RATIO = {
    1: -0.07,   # C# slightly left
    3: +0.07,   # D# slightly right
    6: -0.09,   # F# slightly left
    8:  0.00,   # G# centered
    10: +0.09,  # A# slightly right
}


def midi_to_info(midi: int) -> dict:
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


def generate_hd_piano() -> dict:
    # Backup original images.png once if not already backed up
    if OUT_IMAGE.exists() and not BACKUP_IMAGE.exists():
        shutil.copy2(OUT_IMAGE, BACKUP_IMAGE)

    # 4K studio dimensions: 52 white keys * 80 px = 4160 px + 20 px side lacquer cheeks
    CHEEK = 20
    WHITE_W = 80
    NUM_WHITE = 52
    W = CHEEK * 2 + NUM_WHITE * WHITE_W  # 4200 px
    H = 540

    TOP_FALLBOARD = 22
    FELT_Y0 = 22
    FELT_Y1 = 33
    KEY_Y0 = 33
    WHITE_Y1 = 522
    WHITE_H = WHITE_Y1 - KEY_Y0          # 489 px
    BLACK_W = 48
    BLACK_H = 312
    BLACK_Y1 = KEY_Y0 + BLACK_H          # 345 px

    rng = np.random.default_rng(42)
    canvas = np.zeros((H, W, 3), dtype=np.float32)

    # 1. Dark piano lacquer frame & bottom keybed lip
    y_grid = np.linspace(0, 1, H, dtype=np.float32)[:, None]
    bg_val = 14.0 + 10.0 * np.exp(-((y_grid - 0.02) / 0.03) ** 2)
    canvas[:, :, 0] = bg_val
    canvas[:, :, 1] = bg_val + 1.0
    canvas[:, :, 2] = bg_val + 3.5

    # Subtle studio sheen across top glossy ebony fallboard (y = 0..22)
    fb_y = np.linspace(0, 1, TOP_FALLBOARD, dtype=np.float32)[:, None]
    fb_sheen = 18.0 + 26.0 * (1.0 - fb_y) ** 2.2
    canvas[0:TOP_FALLBOARD, :, 0] = fb_sheen
    canvas[0:TOP_FALLBOARD, :, 1] = fb_sheen + 1.5
    canvas[0:TOP_FALLBOARD, :, 2] = fb_sheen + 4.0
    # Crisp specular hairline along fallboard lower edge
    canvas[TOP_FALLBOARD - 2 : TOP_FALLBOARD, :, :] = [52, 56, 66]

    # 2. Authentic Steinway crimson velvet felt strip (y = 22..33)
    felt_h = FELT_Y1 - FELT_Y0
    felt_y = np.linspace(0, 1, felt_h, dtype=np.float32)[:, None]
    felt_curve = np.sin(felt_y * np.pi)
    felt_noise = rng.normal(0.0, 4.5, size=(felt_h, W - 2 * CHEEK))
    canvas[FELT_Y0:FELT_Y1, CHEEK : W - CHEEK, 0] = np.clip(95.0 + 78.0 * felt_curve + felt_noise, 40, 200)
    canvas[FELT_Y0:FELT_Y1, CHEEK : W - CHEEK, 1] = np.clip(12.0 + 18.0 * felt_curve + felt_noise * 0.25, 5, 60)
    canvas[FELT_Y0:FELT_Y1, CHEEK : W - CHEEK, 2] = np.clip(20.0 + 22.0 * felt_curve + felt_noise * 0.3, 8, 70)

    # 3. Render 52 studio-lit Ivory White Keys
    keys_meta: list[dict] = []
    white_idx = 0

    # Precompute vertical shading profile for white keys (photorealistic overhead softbox + rounded front lip)
    wy = np.linspace(0.0, 1.0, WHITE_H, dtype=np.float32)[:, None]
    # Top shadow cast by red felt strip
    top_ao = 1.0 - 0.16 * np.exp(-wy / 0.045)
    # Gentle warm studio overhead lighting curve
    body_lit = 0.94 + 0.06 * np.sin(np.clip((wy - 0.05) / 0.85, 0, 1) * np.pi)
    # 3D rounded front bevel (last 22 pixels of white key)
    front_lip = np.ones_like(wy)
    lip_rows = 22
    t_lip = np.linspace(0.0, 1.0, lip_rows, dtype=np.float32)[:, None]
    # Specular highlight right at the front crease, then shading down the vertical front face
    front_lip[-lip_rows:] = 1.03 - 0.22 * (t_lip ** 1.35)
    front_lip[-lip_rows : -lip_rows + 3] = 1.055  # Crisp micro specular catchlight on key nose

    white_y_profile = top_ao * body_lit * front_lip

    # Horizontal micro-bevel profile per white key (80px wide)
    gap_left = 2
    gap_right = 2
    key_inner_w = WHITE_W - gap_left - gap_right  # 76 px
    wx = np.linspace(0.0, 1.0, key_inner_w, dtype=np.float32)[None, :]
    # Soft curved ivory edges + slight side chamfer highlight
    edge_shade = 1.0 - 0.045 * (np.exp(-wx / 0.04) + np.exp(-(1.0 - wx) / 0.04))
    edge_spec = 0.018 * (np.exp(-((wx - 0.05) / 0.025) ** 2) + np.exp(-((wx - 0.95) / 0.025) ** 2))
    white_x_profile = edge_shade + edge_spec

    base_ivory = np.array([250.0, 249.0, 245.0], dtype=np.float32)  # Natural warm concert ivory

    # Track white key x-positions for black key placement
    white_x_by_index: list[int] = []

    for midi in range(21, 109):
        info = midi_to_info(midi)
        if not info["is_black"]:
            x0 = CHEEK + white_idx * WHITE_W
            white_x_by_index.append(x0)

            # Dark recessed key gap background
            canvas[KEY_Y0:WHITE_Y1, x0 : x0 + WHITE_W, :] = [28.0, 30.0, 36.0]
            # Slight subtle warm reflection in lower key gap
            canvas[WHITE_Y1 - 24 : WHITE_Y1, x0 : x0 + WHITE_W, :] = [48.0, 50.0, 56.0]

            # Slight unique per-key studio luminance micro-variation (like real acoustic keys)
            key_var = float(rng.uniform(-1.2, 1.2))
            shade = white_y_profile * white_x_profile  # (WHITE_H, key_inner_w)
            micro_grain = rng.normal(0.0, 0.55, size=shade.shape).astype(np.float32)

            ix0 = x0 + gap_left
            ix1 = x0 + WHITE_W - gap_right
            for c in range(3):
                canvas[KEY_Y0:WHITE_Y1, ix0:ix1, c] = np.clip(
                    (base_ivory[c] + key_var) * shade + micro_grain, 0, 255
                )

            # Soft rounded bottom corners on key front face
            for corner_dx, corner_dy in ((0, 0), (1, 0), (0, 1)):
                canvas[WHITE_Y1 - 1 - corner_dy, ix0 + corner_dx, :] *= 0.65
                canvas[WHITE_Y1 - 1 - corner_dy, ix1 - 1 - corner_dx, :] *= 0.65

            keys_meta.append(
                {
                    **info,
                    "x": float(ix0),
                    "y": float(KEY_Y0),
                    "w": float(key_inner_w),
                    "h": float(WHITE_H),
                    "cx": float(ix0 + key_inner_w / 2.0),
                }
            )
            white_idx += 1

    # Soft shadow underneath white keys onto keybed
    for dy in range(1, H - WHITE_Y1):
        fade = np.exp(-dy / 4.5)
        canvas[WHITE_Y1 + dy, CHEEK : W - CHEEK, :] = np.clip(
            18.0 + 18.0 * (1.0 - fade), 0, 255
        )

    # Convert to PIL to paint ultra-smooth Gaussian drop shadows for black keys
    base_img = Image.fromarray(np.clip(canvas, 0, 255).astype(np.uint8), mode="RGB").convert("RGBA")
    shadow_layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    shadow_draw = ImageDraw.Draw(shadow_layer)

    # Compute exact black key coordinates first
    black_rects: list[tuple[dict, int, int, int, int]] = []
    w_seen = 0
    for midi in range(21, 109):
        info = midi_to_info(midi)
        if not info["is_black"]:
            w_seen += 1
        else:
            # Border is between white key (w_seen - 1) and white key (w_seen)
            border_x = CHEEK + w_seen * WHITE_W
            offset_px = int(round(BLACK_OFFSET_RATIO[info["pitch_class"]] * WHITE_W))
            bx0 = border_x - BLACK_W // 2 + offset_px
            by0 = KEY_Y0
            bx1 = bx0 + BLACK_W
            by1 = BLACK_Y1
            black_rects.append((info, bx0, by0, bx1, by1))

            # Realistic directional studio drop shadow (slightly right & downward onto white keys)
            shadow_draw.rounded_rectangle(
                [bx0 + 3, by0 + 2, bx1 + 11, by1 + 14],
                radius=7,
                fill=(8, 10, 16, 115),
            )
            # Tighter contact occlusion shadow right along the key base
            shadow_draw.rounded_rectangle(
                [bx0 - 2, by0 + 1, bx1 + 4, by1 + 5],
                radius=4,
                fill=(5, 7, 12, 130),
            )

    # Blur shadow layer for natural soft studio lighting
    shadow_layer = shadow_layer.filter(ImageFilter.GaussianBlur(radius=6.5))
    # Clip shadow so it doesn't bleed above KEY_Y0
    shadow_arr = np.array(shadow_layer)
    shadow_arr[0:KEY_Y0, :, 3] = 0
    shadow_layer = Image.fromarray(shadow_arr, mode="RGBA")
    composed = Image.alpha_composite(base_img, shadow_layer).convert("RGB")
    arr = np.array(composed, dtype=np.float32)

    # 4. Render 36 3D Glossy Ebony Black Keys with realistic chamfers & specular reflections
    # Outer body geometry: side bevels (6px left/right), front angled slope (34px bottom), glossy flat top face
    side_b = 6
    front_b = 34
    top_b = 6

    for info, bx0, by0, bx1, by1 in black_rects:
        bw = bx1 - bx0
        bh = by1 - by0
        key_patch = np.zeros((bh, bw, 3), dtype=np.float32)

        # Base dark satin ebony
        key_patch[:, :, 0] = 16.0
        key_patch[:, :, 1] = 17.0
        key_patch[:, :, 2] = 21.0

        # Left chamfer face (subtle studio rim light)
        for dx in range(side_b):
            t = dx / max(1, side_b - 1)
            val = 14.0 + 28.0 * (t ** 1.2)
            key_patch[:, dx, :] = [val, val + 1.0, val + 3.0]

        # Right chamfer face (deeper shadow side)
        for dx in range(side_b):
            t = dx / max(1, side_b - 1)
            val = 28.0 - 18.0 * (t ** 1.1)
            key_patch[:, bw - side_b + dx, :] = [val, val + 0.5, val + 2.0]

        # Angled front nose face (y = bh - front_b .. bh) — realistic glossy diagonal catchlight!
        fy = np.linspace(0.0, 1.0, front_b, dtype=np.float32)[:, None]
        # Bright specular sheen near upper bend of the angled nose, darkening to deep ebony at bottom
        front_val = 58.0 * np.exp(-((fy - 0.14) / 0.24) ** 2) + 22.0 * (1.0 - fy) + 8.0
        fx = np.linspace(-1.0, 1.0, bw - 2 * side_b, dtype=np.float32)[None, :]
        front_curve = 1.0 - 0.18 * (fx ** 2)
        for c, boost in enumerate((0.0, 1.2, 3.5)):
            key_patch[bh - front_b : bh, side_b : bw - side_b, c] = np.clip(
                front_val * front_curve + boost, 6, 125
            )

        # Glossy flat top face (y = top_b .. bh - front_b, x = side_b .. bw - side_b)
        th = bh - front_b - top_b
        tw = bw - 2 * side_b
        ty = np.linspace(0.0, 1.0, th, dtype=np.float32)[:, None]
        tx = np.linspace(-1.0, 1.0, tw, dtype=np.float32)[None, :]

        # Subtle overhead studio softbox reflection gradient along ebony top surface
        top_grad = (
            18.0
            + 20.0 * (1.0 - ty) ** 1.6
            + 16.0 * np.exp(-((ty - 0.88) / 0.12) ** 2)
            + 10.0 * np.exp(-((tx + 0.25) / 0.55) ** 2) * (0.4 + 0.6 * ty)
        )
        # Subtle ebony grain
        ebony_grain = rng.normal(0.0, 0.8, size=(th, tw)).astype(np.float32)
        for c, boost in enumerate((0.0, 1.0, 3.0)):
            key_patch[top_b : bh - front_b, side_b : bw - side_b, c] = np.clip(
                top_grad + boost + ebony_grain, 10, 95
            )

        # Crisp specular highlight ridge right between top face and angled nose!
        ridge_y = bh - front_b
        key_patch[ridge_y - 2 : ridge_y + 1, side_b : bw - side_b, 0] = 74.0
        key_patch[ridge_y - 2 : ridge_y + 1, side_b : bw - side_b, 1] = 78.0
        key_patch[ridge_y - 2 : ridge_y + 1, side_b : bw - side_b, 2] = 88.0

        # Subtle crisp highlight along left/right inner top bevel edges
        key_patch[top_b : bh - front_b, side_b, :] += 14.0
        key_patch[top_b : bh - front_b, bw - side_b - 1, :] += 7.0

        # Soften outer 2px bottom corners of black key by blending into underlying pixels
        arr[by0:by1, bx0:bx1, :] = key_patch

        keys_meta.append(
            {
                **info,
                "x": float(bx0),
                "y": float(by0),
                "w": float(bw),
                "h": float(bh),
                "cx": float(bx0 + bw / 2.0),
            }
        )

    # Sort keys strictly by MIDI 21..108
    keys_meta.sort(key=lambda k: k["midi"])

    # Glossy ebony side cheek blocks with gentle inner specular line
    arr[:, 0:CHEEK, :] = [14, 16, 20]
    arr[:, CHEEK - 2 : CHEEK, :] = [38, 42, 50]
    arr[:, W - CHEEK : W, :] = [14, 16, 20]
    arr[:, W - CHEEK : W - CHEEK + 2, :] = [38, 42, 50]

    final_img = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), mode="RGB")
    final_img.save(OUT_IMAGE, format="PNG", optimize=True)

    layout = {
        "image_width": W,
        "image_height": H,
        "keyboard_bbox": {
            "x": CHEEK,
            "y": KEY_Y0,
            "w": W - 2 * CHEEK,
            "h": WHITE_H,
            "x1": W - CHEEK,
            "y1": WHITE_Y1,
        },
        "black_key_y": {"y0": KEY_Y0, "y1": BLACK_Y1, "h": BLACK_H},
        "keys": keys_meta,
    }
    GEOMETRY_JSON.parent.mkdir(parents=True, exist_ok=True)
    GEOMETRY_JSON.write_text(json.dumps(layout, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Generated 4K photorealistic keyboard: {OUT_IMAGE} ({W}x{H}), {len(keys_meta)} exact keys!")
    return layout


if __name__ == "__main__":
    generate_hd_piano()
