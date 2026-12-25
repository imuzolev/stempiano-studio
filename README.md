# StemPiano Studio

Web application for studio-grade 6-stem audio separation, multi-track mixing, neural music transcription, and an interactive **Piano · 6-String Guitar · 4-String Bass Trainer** with real-time transposition and time-stretching.

## Features

- **SOTA 6-Stem Separation (`BS-Roformer-SW`)**:
  - Single-pass separation into `vocals`, `piano`, `drums`, `bass`, `guitar`, and `other` via `audio-separator`.
  - Natural gain preservation (no per-stem peak normalization distortion) and phase-coherent residual conservation (`sum(stems) ≈ original`, zero missing instruments, zero clipping).
  - Fast CPU alternatives included (`HTDemucs 6s`, `HTDemucs Fine-Tuned`, `BS-Roformer ViperX-1297`).
- **Multi-Instrument Neural & DSP Transcription + Viterbi Fretboard Optimizer**:
  - **Piano (`Transkun v2`)**: Automatic `piano.mid` & `notes.json` extraction from the isolated piano stem, BPM & key signature detection, and adaptive left/right hand splitting.
  - **6-String Guitar (`Basic Pitch ONNX` + Viterbi DP)**: Polyphonic chord, arpeggio, and lead transcription from `stems/guitar.wav` into `guitar.mid` & `guitar_notes.json` (standard tuning `E2–A2–D3–G3–B3–E4`, frets `0..22`), with harmonic transient filtering.
  - **4-String Bass (`Basic Pitch ONNX` + Sub-Harmonic CQT + Viterbi DP)**: Fundamental-verified bass line transcription from `stems/bass.wav` into `bass.mid` & `bass_notes.json` (standard tuning `E1–A1–D2–G2`, frets `0..20`), octave-jump suppression, and DSP fallbacks (`Harmonic-CQT` / `pYIN`).
  - **Dynamic Programming Fingering (`(string, fret, finger, technique)`)**: Enforces ≤ 1 note per string, ≤ 4-fret chord stretch, automatic index-finger `barre` detection, minimal left-hand shifting along the neck, legato/slide tagging, and instant client-side JS recalculation on live `-12..+12` transposition or virtual capo (`0..7`).
- **Interactive Multi-Instrument Trainer (`🎹 Пианино` · `🎸 Гитара` · `🎸 Бас-гитара`)**:
  - **4K Piano Stage**: `4200×540` photorealistic 88-key piano keyboard ([images.png](file:///d:/ivantuz/work/piano/images.png)) with exact pixel geometry (`data/keyboard_geometry.json`) and falling piano-roll canvas.
  - **60 FPS Scrolling Tablature & Studio Fretboard**: Real-time horizontal scrolling tab (measure/beat grid, chord headers, sustain capsules, legato `h`/`p` arcs, click/drag scrubbing) paired with an interactive rosewood/ebony SVG fretboard featuring 3D fret wires, pearl inlays, physical standing-wave string vibration, open (`0`) & muted (`✕`) indicators, barre bars, next-step ghost previews, classic `6×5` guitar chord diagrams, smart capo suggestions, and ASCII `⬇ TAB (.txt)` export.
  - **Learning Modes & Synths**: Free play, step-by-step navigation, interactive wait-for-note training (via mouse clicks on keys/frets or Web MIDI), A–B looping, and built-in Web Audio `PianoSynth`, Karplus-Strong `GuitarSynth`, and fingerstyle `BassSynth`.
- **Studio Web Audio Multi-Track Engine (`Web Audio API` + `Signalsmith Stretch`)**:
  - Sample-accurate synchronized playback across all stems, real-time pitch-preserving speed (`0.2×`–`1.25×`), instant transposition (`-12` to `+12` st), smart practice presets (`Только инструмент`, `Бас + Барабаны`, `Минус без инструмента`), and FFmpeg `librubberband` WAV/MP3 + per-instrument MIDI export.

## Quick Start

1. Ensure **Python 3.11+** (tested on **Python 3.13.5** on Windows without TensorFlow) and **FFmpeg** (with `librubberband`) are installed and on `PATH`.
2. Create a virtual environment and install dependencies:
   ```bash
   python -m venv .venv
   .venv\Scripts\activate
   pip install -r requirements.txt
   ```
3. Start the server:
   ```powershell
   .\start.ps1
   ```
   Then open `http://127.0.0.1:8000/` in your browser.
