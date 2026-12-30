# Eva

A voice-driven desktop assistant for macOS, Windows, and Linux, written in **Rust (Tauri 2)** with a React UI. Hold a shortcut, speak naturally, and Eva looks at your screen, reads your notes folder as its memory, answers out loud, and — only with your permission — points, draws, clicks, types, and performs simple actions for you.

## Install

macOS / Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/Shreyas850/eva/main/get.sh | bash
```

Windows (PowerShell):

```powershell
curl.exe -fsSL https://raw.githubusercontent.com/Shreyas850/eva/main/get.ps1 | powershell -NoProfile -ExecutionPolicy Bypass -Command -
```

Or grab an installer from the [latest release](https://github.com/Shreyas850/eva/releases/latest): `.dmg` (macOS, Apple Silicon + Intel), `-setup.exe` (Windows), `.AppImage` / `.deb` / `.rpm` (Linux).

## Features

- **Press-and-hold to talk** — a global shortcut (`Ctrl/Cmd + Shift + Space` by default) starts listening wherever you are. Speech-to-text via the browser engine (free) or OpenAI Whisper; answers spoken back with system voices or OpenAI TTS.
- **Screen vision** — Eva can take a screenshot and reason about what you're looking at.
- **Notes as source of truth** — point Eva at a folder of `.md`/`.txt` notes. They're indexed locally (BM25 keyword search, no embedding service needed), watched for changes, and the most relevant chunks are injected into every conversation so Eva answers from *your* context instead of guessing.
- **On-screen pointing & drawing** — a transparent, click-through overlay lets Eva place pulsing markers, draw arrows and circles, and highlight regions to guide your eye.
- **Acting, safely** — mouse moves/clicks, typing, key presses, scrolling, opening URLs and apps. Every state-changing action is tagged `confirm` and asks for your approval first (configurable). Read-only and drawing tools run immediately.
- **Your choice of brain** — cloud (OpenAI, Anthropic) or fully local (Ollama, or any OpenAI-compatible endpoint such as LM Studio). API keys stay in the Rust backend and are never exposed to the webview.
- **Settings screen** — five tabs (Model, Voice, Memory, Features & safety, Permissions) to switch providers, pick voices, choose your notes folder, toggle features (screen vision, screen control, drawing, memory, spoken replies), and check OS permission status.
- **Cross-platform, native** — a single Rust binary per platform (~10 MB, no Electron): `.dmg` for macOS, NSIS `.exe` for Windows, AppImage/deb/rpm for Linux.

## Getting started

Requires Node 20+ and a stable Rust toolchain (https://rustup.rs), plus the
[Tauri platform prerequisites](https://v2.tauri.app/start/prerequisites/)
(on Linux: `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev`).

```bash
npm install
npm run dev        # Tauri dev (Rust backend + Vite frontend)
npm run build      # production installers for your platform
npm run typecheck  # frontend types
npm test           # Rust unit tests (cargo test)
```

Cutting a release: tag `v*` (e.g. `git tag v0.2.0 && git push origin v0.2.0`) —
GitHub Actions builds macOS (arm64 + x64), Windows, and Linux installers and
publishes them to a GitHub Release, Jarvis-style.

### First run

1. Open **Settings → Model**, pick a provider and enter an API key (or choose Ollama for a local model), then hit **Test connection**.
2. Open **Settings → Memory** and choose your notes folder. A sample `notes/` folder is included.
3. On macOS, grant **Screen Recording**, **Microphone**, and **Accessibility** permissions (Settings → Permissions links straight to the right panes). On Linux, install `xdotool` for mouse/keyboard control.

## How it works

```
┌────────────┐  voice/text   ┌──────────────┐  tools   ┌──────────────┐
│  Renderer  │ ────────────▶ │ Agent loop   │ ───────▶ │ Screen/input │
│ (React UI) │ ◀──────────── │ (Rust backend) │ ◀─────── │  + overlay   │
└────────────┘  spoken reply └──────┬───────┘          └──────────────┘
                                    │ context
                          ┌─────────▼─────────┐
                          │ Notes memory      │  BM25 over your .md/.txt
                          │ (source of truth) │  files, auto reload
                          └───────────────────┘
```

- **Agent loop** (`src/main/agent.ts`) — gathers relevant note chunks + an optional screenshot, streams the model reply, executes tool calls, and feeds results back (max 12 steps per turn).
- **Tools** (`src/main/tools.ts`) — 15 tools, each with a `safe`/`confirm` risk level and a feature flag. Confirm-risk tools route through a confirmation dialog with timeout-deny.
- **Coordinates** — everything model-facing uses a normalized 0–1000 grid over the primary display; `src/main/screen.ts` maps to real pixels.
- **Input** (`src/main/input.ts`) — no native modules: macOS uses `osascript`/Python Quartz, Windows uses PowerShell + user32, Linux uses `xdotool`.

## Upgrades in this version

- **Semantic memory** — optional embedding-blended search (Ollama `nomic-embed-text` or OpenAI embeddings) on top of BM25, so "launch" finds "release".
- **Wake word** — say "Hey Eva" for hands-free activation; plus barge-in (start talking to silence her), voice speed/pitch controls, and toggle talk mode.
- **Persistent conversations** — history survives restarts; a **remember** tool lets Eva append facts to `eva-memory.md` in your notes (with confirmation).
- **More tools** — read note files, clipboard read/write, web fetch, shell commands (denylist-guarded), multi-display screenshots, and user-defined **workflows** (trigger phrase → step sequence).
- **Verify-after-action** — after clicking/typing/running a command, Eva re-screenshots to check the result and self-correct.
- **Plan mode** — approve multi-step plans once, up front.
- **Safety++** — blocked-apps list, always-allow tool rules, an **action audit log** (Settings → Features & safety), and API keys encrypted at rest via the OS keychain.
- **Engineering** — GitHub Actions CI (typecheck/test/build on macOS/Windows/Linux) and auto-updates via electron-updater on packaged builds.

## Safety model

- `confirm`-risk tools (click, type, key press, scroll, open URL/app) require approval whenever **Require confirmation** is on — the default.
- Confirmation requests time out to *denied* if ignored.
- Feature flags can disable whole capability classes (e.g. turn off screen control entirely and Eva can only talk and draw).
- The webview is sandboxed (no Node, no filesystem); all privileged work happens in the Rust backend behind typed Tauri commands.

## Project layout

```
src-tauri/             Rust backend (Tauri 2)
  src/agent.rs         agent loop          src/memory.rs   notes BM25 + semantic index
  src/ai.rs            LLM providers       src/screen.rs   screenshots (OS-native tools)
  src/tools.rs         tool defs + exec    src/input.rs    OS-native mouse/keyboard
  src/commands.rs      Tauri commands      src/speech.rs   Whisper/TTS
  src/state.rs         app state, confirmation gate, TTS routing
  src/store.rs         settings, audit log, history persistence
src/
  shared/types.ts      frontend contract (settings, providers)
  renderer/            React UI (main window, settings, overlay)
notes/                 sample notes folder
get.sh / get.ps1       one-line installers
```

## License

MIT
