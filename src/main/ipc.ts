import { app, BrowserWindow, dialog, globalShortcut, ipcMain, shell, systemPreferences } from 'electron';
import type { AgentEvent, ConfirmRequest, EvaSettings, ToolCall } from '../shared/types';
import { runTurn } from './agent';
import type { InternalMsg } from './ai';
import { testConnection } from './ai';
import { memory } from './memory';
import { embedderFor } from './embeddings';
import { clearAudit, readAudit } from './audit';
import { clearHistoryFile, loadHistory, saveHistory } from './historyStore';
import { store } from './store';
import { synthesizeWithOpenAi, transcribeWithWhisper } from './speech';
import { clearOverlay } from './overlay';

interface PendingConfirm {
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout;
}

let history: InternalMsg[] = [];
let aborter: AbortController | null = null;
const pendingConfirms = new Map<string, PendingConfirm>();
let mainWindow: BrowserWindow | null = null;
let settingsWindow: BrowserWindow | null = null;
let shortcut = '';
let openSettingsFn: (() => void) | null = null;

export function setOpenSettingsHandler(fn: () => void): void {
  openSettingsFn = fn;
}

export function setMainWindow(win: BrowserWindow | null): void {
  mainWindow = win;
}

export function setSettingsWindow(win: BrowserWindow | null): void {
  settingsWindow = win;
}

function broadcast(event: AgentEvent): void {
  for (const win of [mainWindow, settingsWindow]) {
    if (win && !win.isDestroyed()) win.webContents.send('agent:event', event);
  }
}

/** Ask the user (via the main window) before a "confirm"-risk tool runs. */
function askConfirmation(call: ToolCall, description: string): Promise<boolean> {
  const settings = store.get();
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const req: ConfirmRequest = { id, toolName: call.name, description, args: call.args, risk: 'confirm' };

  return new Promise((resolve) => {
    const timeoutMs = Math.max(5, settings.confirmTimeoutSec) * 1000;
    const timer = setTimeout(() => {
      pendingConfirms.delete(id);
      resolve(false); // timeout = deny (safe default)
    }, timeoutMs);
    pendingConfirms.set(id, { resolve, timer });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('tool:confirm-request', req);
      mainWindow.show();
    } else {
      // No window to ask → deny.
      clearTimeout(timer);
      pendingConfirms.delete(id);
      resolve(false);
    }
  });
}

/** Speak text aloud (OpenAI TTS if configured, else ask renderer to use system voices). */
async function speak(text: string): Promise<void> {
  const settings = store.get();
  if (!settings.voiceEnabled || !text.trim()) return;
  if (settings.ttsProvider === 'openai') {
    try {
      const res = await synthesizeWithOpenAi(settings, text);
      broadcast({ type: 'status', status: 'speaking' });
      mainWindow?.webContents.send('speech:play', res);
      return;
    } catch (err) {
      console.error('[ipc] OpenAI TTS failed, falling back to system voices', err);
    }
  }
  mainWindow?.webContents.send('speech:speak-system', text);
}

function configureMemory(): void {
  const s = store.get();
  memory.setEmbedder(s.memoryEnabled && s.semanticMemory ? embedderFor(s) : null);
}

export function registerIpc(): void {
  // Restore persisted conversation history.
  if (store.get().persistHistory) history = loadHistory();
  configureMemory();

  // -- settings -------------------------------------------------------------
  ipcMain.handle('settings:get', () => store.get());
  ipcMain.handle('settings:set', (_e, patch: Partial<EvaSettings>) => {
    const next = store.set(patch);
    if (patch.notesFolder !== undefined) memory.load(next.notesFolder);
    if (patch.shortcut !== undefined) registerShortcut(next.shortcut);
    configureMemory();
    return next;
  });
  ipcMain.handle('settings:reset', () => {
    const next = store.reset();
    memory.load(next.notesFolder);
    registerShortcut(next.shortcut);
    configureMemory();
    return next;
  });

  // -- audit ------------------------------------------------------------------
  ipcMain.handle('app:audit', () => readAudit(100));
  ipcMain.handle('app:auditClear', () => {
    clearAudit();
    return true;
  });
  store.onChange((s) => {
    for (const win of [mainWindow, settingsWindow]) {
      if (win && !win.isDestroyed()) win.webContents.send('settings:changed', s);
    }
  });

  // -- memory ---------------------------------------------------------------
  ipcMain.handle('memory:status', () => memory.status());
  ipcMain.handle('memory:reload', () => memory.reload());
  ipcMain.handle('memory:pickFolder', async () => {
    const res = await dialog.showOpenDialog({
      properties: ['openDirectory'],
      title: 'Choose your notes folder',
    });
    return res.canceled ? null : res.filePaths[0];
  });

  // -- agent ----------------------------------------------------------------
  ipcMain.handle('agent:send', async (_e, text: string) => {
    if (aborter) aborter.abort();
    aborter = new AbortController();
    const signal = aborter.signal;
    try {
      const { history: next } = await runTurn(text, history, {
        settings: () => store.get(),
        emit: broadcast,
        confirm: askConfirmation,
        speak,
      }, signal);
      history = next;
      if (store.get().persistHistory) saveHistory(history);
      // Speak the final reply if enabled.
      const settings = store.get();
      if (settings.autoSpeak && settings.voiceEnabled) {
        const lastAssistant = [...next].reverse().find((m) => m.role === 'assistant' && m.content);
        if (lastAssistant) await speak(lastAssistant.content);
      }
    } catch (err) {
      if ((err as Error).message !== 'Aborted.') {
        broadcast({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      } else {
        broadcast({ type: 'status', status: 'Stopped.' });
      }
    } finally {
      aborter = null;
    }
  });
  ipcMain.handle('agent:stop', () => aborter?.abort());
  ipcMain.handle('agent:clear', () => {
    history = [];
    clearHistoryFile();
  });
  ipcMain.handle('agent:history', () =>
    history
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content)
      .map((m) => ({ role: m.role, content: m.content })),
  );

  // -- confirmation ---------------------------------------------------------
  ipcMain.handle('tool:confirm-response', (_e, { id, approved }: { id: string; approved: boolean }) => {
    const pending = pendingConfirms.get(id);
    if (pending) {
      clearTimeout(pending.timer);
      pendingConfirms.delete(id);
      pending.resolve(approved);
    }
  });

  // -- speech ---------------------------------------------------------------
  ipcMain.handle('speech:transcribe', async (_e, { audioBase64, mime }: { audioBase64: string; mime: string }) => {
    const settings = store.get();
    return transcribeWithWhisper(settings, Buffer.from(audioBase64, 'base64'), mime);
  });
  ipcMain.handle('speech:synthesize', async (_e, text: string) => {
    const settings = store.get();
    return synthesizeWithOpenAi(settings, text);
  });

  // -- overlay --------------------------------------------------------------
  ipcMain.handle('overlay:clear', () => clearOverlay());

  // -- app ------------------------------------------------------------------
  ipcMain.handle('app:openSettings', () => openSettingsFn?.());
  ipcMain.handle('app:testConnection', () => testConnection(store.get()));
  ipcMain.handle('app:permissions', () => permissions());
  ipcMain.handle('app:openPermissionSettings', (_e, kind: 'screen' | 'accessibility' | 'microphone') => {
    if (process.platform === 'darwin') {
      const map = {
        screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
        accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
        microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
      } as const;
      void shell.openExternal(map[kind]);
    } else if (process.platform === 'win32') {
      void shell.openExternal('ms-settings:privacy-microphone');
    }
  });
  ipcMain.handle('app:quit', () => {
    // eslint-disable-next-line no-restricted-syntax
    (globalThis as { __evaQuit?: boolean }).__evaQuit = true;
    // Use app.exit via the main module's quit path.
    const { app } = require('electron') as typeof import('electron');
    app.quit();
  });
  ipcMain.handle('app:setShortcut', (_e, next: string) => registerShortcut(next));
}

function permissions(): {
  screenRecording: 'granted' | 'denied' | 'not-determined' | 'unknown';
  accessibility: 'granted' | 'denied' | 'not-determined' | 'unknown';
  microphone: 'granted' | 'denied' | 'not-determined' | 'unknown';
  platform: NodeJS.Platform;
} {
  const platform = process.platform;
  if (platform !== 'darwin') {
    return { screenRecording: 'unknown', accessibility: 'unknown', microphone: 'unknown', platform };
  }
  const normalize = (s: string): 'granted' | 'denied' | 'not-determined' | 'unknown' =>
    s === 'restricted' ? 'denied' : (s as 'granted' | 'denied' | 'not-determined' | 'unknown');
  const screenRecording = normalize(systemPreferences.getMediaAccessStatus('screen'));
  const microphone = normalize(systemPreferences.getMediaAccessStatus('microphone'));
  // Electron has no direct accessibility check; expose as unknown.
  return { screenRecording, accessibility: 'unknown', microphone, platform };
}

export function registerShortcut(next: string): boolean {
  if (shortcut) globalShortcut.unregister(shortcut);
  shortcut = next;
  if (!next) return true;
  try {
    return globalShortcut.register(next, () => {
      mainWindow?.webContents.send('app:shortcut');
      mainWindow?.show();
      mainWindow?.focus();
    });
  } catch {
    return false;
  }
}

export function unregisterShortcut(): void {
  if (shortcut) globalShortcut.unregister(shortcut);
  shortcut = '';
}
