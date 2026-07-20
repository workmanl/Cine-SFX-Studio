# Cine SFX Studio — Cinematic Sound Effect Designer

A **browser-based, professional sound effect designer** that runs entirely client-side. Design, audition, and export studio-quality cinematic sound effects with no server required. Three specialized synthesis engines:

- **Whoosh** — Whooshes, swooshes, pass-bys, and fly-by effects
- **Impact** — Clicks, hits, slams, booms, and cinematic impacts
- **Braam** — Braams, risers, falls, drones, and cinematic transitions

## Features

### Sound Engines

- **Whoosh** — Two-layer synthesis (noise + tonal) with independent envelopes, filter automation, pitch glide, and stereo panning sweeps
- **Impact** — Four-layer synthesis (transient + noise burst + body + sub) with per-layer envelopes, waveform shaping, and distortion
- **Braam** — Multi-voice detuned oscillators (1–8 voices) with pitch envelopes, noise layer, sub oscillator with optional pitch-follow, filter envelopes, and distortion

### Shared Features

- **Filter automation** — High-pass, low-pass, band-pass filters with linear, exponential, or S-curve sweeps
- **Convolution reverb** — Procedural impulse responses (room, hall, plate)
- **Brick-wall limiter** — Prevents clipping, configurable ceiling
- **150 built-in presets** — 50 per engine covering a wide range of styles and use cases
- **Custom preset saving** — Save your own presets to localStorage, delete anytime
- **Random sound generator** — One-click fully randomized sound with auto-play (per engine)
- **Deterministic seeds** — Reproduce the exact same sound every time
- **WAV export** — 16-bit PCM or 32-bit float at 44.1k / 48k / 96k via OfflineAudioContext
- **Batch export** — Generate N variations (±35% parameter drift) and download as ZIP
- **Preset JSON import/export** — Share presets as JSON files
- **Keyboard shortcuts** — Space = Play, E = Export
- **Real-time waveform visualization** — Live analyser display during playback
- **Three-engine toggle** — Switch between Whoosh, Impact, and Braam from the bottom bar

## Quick Start

Open `index.html` in a browser, or run locally:

```bash
python3 -m http.server 8000
# Open http://localhost:8000
```

No build step required — pure static HTML/CSS/JS.

## Keyboard Shortcuts

| Key | Action |
|-----|--------|
| `Space` | Play / Stop |
| `E` | Export WAV |

## Repo Structure

```
/ (repo root)
  index.html    ← Main app (all three engine panels)
  app.js        ← Audio engines, presets, UI logic
  styles.css    ← Dark theme with per-engine accent colors
  README.md     ← This file
```

## Accent Colors

| Engine | Accent Color |
|--------|-------------|
| Whoosh | Blue (`#00d4ff`) |
| Impact | Orange (`#ff8c00`) |
| Braam | Purple (`#a050ff`) |

## Browser Support

- Chrome / Edge (latest)
- Firefox (latest)
- Safari (latest)

---

*Cine SFX Studio — formerly WhooshLab. See the product plan and roadmap in the Obsidian vault: `apps/CineSFXStudio/`.*
