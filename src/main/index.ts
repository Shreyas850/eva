import { app, BrowserWindow, Menu, nativeImage, Tray } from 'electron';
import { join } from 'node:path';
import { memory } from './memory';
import { registerIpc, registerShortcut, setMainWindow, setOpenSettingsHandler, setSettingsWindow, unregisterShortcut } from './ipc';
import { createOverlay } from './overlay';
import { store } from './store';

// Single-instance lock so Eva doesn't run twice.
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

let mainWin: BrowserWindow | null = null;
let settingsWin: BrowserWindow | null = null;
let tray: Tray | null = null;

function rendererUrl(path: string): string {
  const dev = process.env.EVA_DEV_URL;
  return dev ? `${dev}${path}` : '';
}

function loadRenderer(win: BrowserWindow, path: string, file: string): void {
  const dev = process.env.EVA_DEV_URL;
  if (dev) void win.loadURL(`${dev}${path}`);
  else void win.loadFile(join(app.getAppPath(), 'dist', file));
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 420,
    height: 640,
    minWidth: 360,
    minHeight: 480,
    frame: false,
    transparent: process.platform === 'darwin',
    hasShadow: true,
    resizable: true,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    trafficLightPosition: { x: 14, y: 14 },
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  loadRenderer(win, '/', 'index.html');
  win.on('closed', () => {
    mainWin = null;
    setMainWindow(null);
  });
  return win;
}

function createSettingsWindow(): BrowserWindow {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show();
    settingsWin.focus();
    return settingsWin;
  }
  const win = new BrowserWindow({
    width: 920,
    height: 640,
    minWidth: 760,
    minHeight: 520,
    title: 'Eva Settings',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  loadRenderer(win, '/settings.html', 'settings.html');
  win.on('closed', () => {
    settingsWin = null;
    setSettingsWindow(null);
  });
  settingsWin = win;
  setSettingsWindow(win);
  return win;
}

function createTray(): void {
  const icon = nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.setToolTip('Eva');
  const menu = Menu.buildFromTemplate([
    { label: 'Show Eva', click: () => mainWin?.show() },
    { label: 'Settings…', click: () => createSettingsWindow() },
    { type: 'separator' },
    { label: 'Quit Eva', click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', () => mainWin?.show());
}

app.whenReady().then(() => {
  registerIpc();
  setOpenSettingsHandler(() => createSettingsWindow());

  // Load notes memory.
  const settings = store.get();
  memory.load(settings.notesFolder);
  memory.setOnChange(() => {
    mainWin?.webContents.send('memory:changed', memory.status());
  });

  mainWin = createMainWindow();
  setMainWindow(mainWin);
  createOverlay();
  createTray();
  registerShortcut(settings.shortcut);

  // Auto-update check (packaged builds only; no-op in dev).
  if (app.isPackaged) {
    void import('electron-updater')
      .then(({ autoUpdater }) => {
        autoUpdater.autoDownload = true;
        return autoUpdater.checkForUpdatesAndNotify();
      })
      .catch(() => {
        // updates are best-effort
      });
  }

  if (settings.startMinimized) mainWin.hide();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWin = createMainWindow();
      setMainWindow(mainWin);
    }
  });
});

app.on('window-all-closed', () => {
  // Eva lives in the tray; only quit explicitly (or on macOS convention).
  if (process.platform !== 'darwin') {
    // keep running in tray
  }
});

app.on('before-quit', () => {
  unregisterShortcut();
  tray?.destroy();
  tray = null;
});
