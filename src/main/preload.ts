import { contextBridge, ipcRenderer } from 'electron';
import type {
  AgentEvent,
  AuditEntry,
  ConfirmRequest,
  DrawCommand,
  EvaSettings,
  MemoryStatus,
  PermissionStatus,
  TestResult,
  TranscribeResult,
  TtsResult,
} from '../shared/types';

/**
 * Typed bridge between the renderer and the main process.
 * The renderer never touches Node/Electron APIs directly.
 */

const api = {
  // settings
  getSettings: (): Promise<EvaSettings> => ipcRenderer.invoke('settings:get'),
  setSettings: (patch: Partial<EvaSettings>): Promise<EvaSettings> => ipcRenderer.invoke('settings:set', patch),
  resetSettings: (): Promise<EvaSettings> => ipcRenderer.invoke('settings:reset'),

  // memory
  memoryStatus: (): Promise<MemoryStatus> => ipcRenderer.invoke('memory:status'),
  memoryReload: (): Promise<MemoryStatus> => ipcRenderer.invoke('memory:reload'),
  pickNotesFolder: (): Promise<string | null> => ipcRenderer.invoke('memory:pickFolder'),
  onMemoryChanged: (fn: (s: MemoryStatus) => void): (() => void) => {
    const handler = (_: unknown, s: MemoryStatus) => fn(s);
    ipcRenderer.on('memory:changed', handler);
    return () => ipcRenderer.removeListener('memory:changed', handler);
  },

  // agent
  sendMessage: (text: string): Promise<void> => ipcRenderer.invoke('agent:send', text),
  stopAgent: (): Promise<void> => ipcRenderer.invoke('agent:stop'),
  clearHistory: (): Promise<void> => ipcRenderer.invoke('agent:clear'),
  getHistory: (): Promise<{ role: string; content: string }[]> => ipcRenderer.invoke('agent:history'),
  onAgentEvent: (fn: (e: AgentEvent) => void): (() => void) => {
    const handler = (_: unknown, e: AgentEvent) => fn(e);
    ipcRenderer.on('agent:event', handler);
    return () => ipcRenderer.removeListener('agent:event', handler);
  },

  // confirmation (main → renderer → main)
  onConfirmRequest: (fn: (req: ConfirmRequest) => void): (() => void) => {
    const handler = (_: unknown, req: ConfirmRequest) => fn(req);
    ipcRenderer.on('tool:confirm-request', handler);
    return () => ipcRenderer.removeListener('tool:confirm-request', handler);
  },
  respondConfirm: (id: string, approved: boolean): Promise<void> =>
    ipcRenderer.invoke('tool:confirm-response', { id, approved }),

  // speech
  transcribe: (audioBase64: string, mime: string): Promise<TranscribeResult> =>
    ipcRenderer.invoke('speech:transcribe', { audioBase64, mime }),
  synthesize: (text: string): Promise<TtsResult> => ipcRenderer.invoke('speech:synthesize', text),
  onPlayAudio: (fn: (res: TtsResult) => void): (() => void) => {
    const handler = (_: unknown, res: TtsResult) => fn(res);
    ipcRenderer.on('speech:play', handler);
    return () => ipcRenderer.removeListener('speech:play', handler);
  },
  onSpeakSystem: (fn: (text: string) => void): (() => void) => {
    const handler = (_: unknown, text: string) => fn(text);
    ipcRenderer.on('speech:speak-system', handler);
    return () => ipcRenderer.removeListener('speech:speak-system', handler);
  },

  // overlay
  onDraw: (fn: (cmd: DrawCommand) => void): (() => void) => {
    const handler = (_: unknown, cmd: DrawCommand) => fn(cmd);
    ipcRenderer.on('overlay:draw', handler);
    return () => ipcRenderer.removeListener('overlay:draw', handler);
  },
  clearOverlay: (): Promise<void> => ipcRenderer.invoke('overlay:clear'),

  // app
  openSettings: (): Promise<void> => ipcRenderer.invoke('app:openSettings'),
  testConnection: (): Promise<TestResult> => ipcRenderer.invoke('app:testConnection'),
  permissions: (): Promise<PermissionStatus> => ipcRenderer.invoke('app:permissions'),
  openPermissionSettings: (kind: 'screen' | 'accessibility' | 'microphone'): Promise<void> =>
    ipcRenderer.invoke('app:openPermissionSettings', kind),
  getAudit: (): Promise<AuditEntry[]> => ipcRenderer.invoke('app:audit'),
  clearAudit: (): Promise<boolean> => ipcRenderer.invoke('app:auditClear'),
  quit: (): Promise<void> => ipcRenderer.invoke('app:quit'),
  setShortcut: (shortcut: string): Promise<boolean> => ipcRenderer.invoke('app:setShortcut', shortcut),
  onShortcut: (fn: () => void): (() => void) => {
    const handler = () => fn();
    ipcRenderer.on('app:shortcut', handler);
    return () => ipcRenderer.removeListener('app:shortcut', handler);
  },
  onSettingsChanged: (fn: (s: EvaSettings) => void): (() => void) => {
    const handler = (_: unknown, s: EvaSettings) => fn(s);
    ipcRenderer.on('settings:changed', handler);
    return () => ipcRenderer.removeListener('settings:changed', handler);
  },
};

export type EvaApi = typeof api;

contextBridge.exposeInMainWorld('eva', api);
