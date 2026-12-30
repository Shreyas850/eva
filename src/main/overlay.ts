import { app, BrowserWindow, screen } from 'electron';
import { join } from 'node:path';
import type { DrawCommand } from '../shared/types';

/**
 * Full-screen transparent overlay used for pointing/drawing.
 * Click-through, always on top, never takes focus.
 */

let win: BrowserWindow | null = null;
let queue: DrawCommand[] = [];

export function createOverlay(): BrowserWindow {
  if (win && !win.isDestroyed()) return win;

  const display = screen.getPrimaryDisplay();
  win = new BrowserWindow({
    x: display.bounds.x,
    y: display.bounds.y,
    width: display.bounds.width,
    height: display.bounds.height,
    transparent: true,
    frame: false,
    hasShadow: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setIgnoreMouseEvents(true, { forward: true });
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  const url = process.env.EVA_DEV_URL;
  if (url) {
    void win.loadURL(`${url}/overlay.html`);
  } else {
    void win.loadFile(join(app.getAppPath(), 'dist', 'overlay.html'));
  }
  win.once('ready-to-show', () => {
    win?.showInactive();
    for (const cmd of queue) win?.webContents.send('overlay:draw', cmd);
    queue = [];
  });
  win.on('closed', () => {
    win = null;
  });
  return win;
}

export function draw(cmd: DrawCommand): void {
  const w = createOverlay();
  if (w.webContents.isLoading()) {
    queue.push(cmd);
  } else {
    w.webContents.send('overlay:draw', cmd);
  }
}

export function clearOverlay(): void {
  draw({ kind: 'clear' });
}

export function hideOverlay(): void {
  win?.hide();
}
