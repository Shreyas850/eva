# Eva

A voice-driven desktop assistant for macOS, Windows, and Linux. Hold a shortcut, speak naturally, and Eva looks at your screen, reads your notes folder as its memory, answers out loud, and — only with your permission — points, draws, clicks, types, and performs simple actions for you.

## Features

- **Press-and-hold to talk** — a global shortcut (`Ctrl/Cmd + Shift + Space` by default) starts listening wherever you are. Speech-to-text via the browser engine (free) or OpenAI Whisper; answers spoken back with system voices or OpenAI TTS.
- **Screen vision** — Eva can take a screenshot and reason about what you're looking at.
- **Notes as source of truth** — point Eva at a folder of `.md`/`.txt` notes. They're indexed locally (BM25 keyword search, no embedding service needed), watched for changes, and the most relevant chunks are injected into every conversation so Eva answers from *your* context instead of guessing.
- **On-screen pointing & drawing** — a transparent, click-through overlay lets Eva place pulsing markers, draw arrows and circles, and highlight regions to guide your eye.
- **Acting, safely** — mouse moves/clicks, typing, key presses, scrolling, opening URLs and apps. Every state-changing action is tagged `confirm` and asks for your approval first (configurable). Read-only and drawing tools run immediately.
- **Your choice of brain** — cloud (OpenAI, Anthropic) or fully local (Ollama, or any OpenAI-compatible endpoint such as LM Studio). API keys stay in the main process and are never exposed to the renderer.
- **Settings screen** — five tabs (Model, Voice, Memory, Features & safety, Permissions) to switch providers, pick voices, choose your notes folder, toggle features (screen vision, screen control, drawing, memory, spoken replies), and check OS permission status.
- **Cross-platform** — packaged with electron-builder for macOS (dmg/zip), Windows (NSIS/portable), and Linux (AppImage/deb).

## Getting started

```bash
npm install
npm run dev     # Vite dev server + Electron
```

Other scripts:

```bash
npm start       # build, then run the packaged-style app
npm run build   # production build (dist/ + dist-electron/)
npm run dist    # build + package installers for your platform
npm run typecheck
npm test        # notes-memory unit tests (node --test)
```

### First run

1. Open **Settings → Model**, pick a provider and enter an API key (or choose Ollama for a local model), then hit **Test connection**.
2. Open **Settings → Memory** and choose your notes folder. A sample `notes/` folder is included.
3. On macOS, grant **Screen Recording**, **Microphone**, and **Accessibility** permissions (Settings → Permissions links straight to the right panes). On Linux, install `xdotool` for mouse/keyboard control.

## How it works

```
┌────────────┐  voice/text   ┌──────────────┐  tools   ┌──────────────┐
│  Renderer  │ ────────────▶ │ Agent loop   │ ───────▶ │ Screen/input │
│ (React UI) │ ◀──────────── │ (main proc.) │ ◀─────── │  + overlay   │
└────────────┘  spoken reply └──────┬───────┘          └──────────────┘
                                    │ context
                          ┌─────────▼─────────┐
                          │ Notes memory      │  BM25 over your .md/.txt
                          │ (source of truth) │  files, fs.watch reload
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
- The renderer is sandboxed (`contextIsolation`, no Node integration); all privileged work happens in the main process behind a typed IPC bridge.

## Project layout

```
src/
  shared/types.ts      IPC contract, settings, providers
  main/                Electron main process
    agent.ts           agent loop        memory.ts   notes BM25 index
    ai.ts              LLM providers     screen.ts   screenshots
    tools.ts           tool defs + exec  input.ts    OS-native input
    overlay.ts         drawing window    speech.ts   Whisper/TTS
    ipc.ts             handlers, confirmation gate, shortcuts
    store.ts           settings persistence
  renderer/            React UI (main window, settings, overlay)
notes/                 sample notes folder
tests/                 memory unit tests
```

## License

MIT
