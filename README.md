# StemPiano Studio

Web application for studio-grade 6-stem audio separation, multi-track mixing, neural piano transcription (**Transkun v2**), and an interactive 4K piano trainer with pixel-accurate SVG note/key overlays (`images.png`).

## Features

- **SOTA 6-Stem Separation (`BS-Roformer-SW`)**:
  - Single-pass separation into `vocals`, `piano`, `drums`, `bass`, `guitar`, and `other` via `audio-separator`.
  - Natural gain preservation (no per-stem peak normalization distortion) and phase-coherent residual conservation (`sum(stems) ≈ original`, zero missing instruments, zero clipping).
  - Fast CPU alternatives included (`HTDemucs 6s`, `HTDemucs Fine-Tuned`, `BS-Roformer ViperX-1297`).
- **Neural Piano Transcription (`Transkun v2`)**:
  - Automatic MIDI & JSON score extraction from the isolated piano stem, BPM & key signature detection, and adaptive left/right hand splitting.
- **Studio Web Audio Multi-Track Engine (`Web Audio API` + `Signalsmith Stretch`)**:
  - Sample-accurate synchronized playback across all stems (`AudioBufferSourceNode` + `GainNode` at `1.0×` / `0 st`) with zero `currentTime` jitter and transparent master safety limiting.
  - Real-time pitch-preserving time-stretching (`0.2×`–`1.25×`) and instant transposition (`-12` to `+12` semitones) via local WASM `SignalsmithStretch` AudioWorklet (with vocal formant preservation and optional unpitched drums).
  - Clean FFmpeg `librubberband` + `alimiter` backend export for transposed WAV/MP3 downloads and transposed MIDI export.
- **4K Piano Trainer**:
  - `4200×540` photorealistic 88-key piano keyboard (`images.png`) with exact pixel geometry (`data/keyboard_geometry.json`), falling piano-roll canvas, Web MIDI input, free/step/wait learning modes, and A–B looping.

## Quick Start

1. Ensure **Python 3.11+** and **FFmpeg** (with `librubberband`) are installed and on `PATH`.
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
