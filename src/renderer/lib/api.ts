import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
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
} from '../../shared/types';

/**
 * Eva frontend API — same typed surface the UI always used, now backed by
 * Tauri commands/events (Rust backend) instead of Electron IPC.
 */

function on<T>(event: string, fn: (payload: T) => void): () => void {
  let unlisten: UnlistenFn | undefined;
  let cancelled = false;
  void listen<T>(event, (e) => fn(e.payload)).then((f) => {
    if (cancelled) f();
    else unlisten = f;
  });
  return () => {
    cancelled = true;
    unlisten?.();
  };
}

export const api = {
  // settings
  getSettings: (): Promise<EvaSettings> => invoke('settings_get'),
  setSettings: (patch: Partial<EvaSettings>): Promise<EvaSettings> => invoke('settings_set', { patch }),
  resetSettings: (): Promise<EvaSettings> => invoke('settings_reset'),

  // memory
  memoryStatus: (): Promise<MemoryStatus> => invoke('memory_status'),
  memoryReload: (): Promise<MemoryStatus> => invoke('memory_reload'),
  pickNotesFolder: (): Promise<string | null> => invoke('memory_pick_folder'),
  onMemoryChanged: (fn: (s: MemoryStatus) => void): (() => void) => on('memory:changed', fn),

  // agent
  sendMessage: (text: string): Promise<void> => invoke('agent_send', { text }),
  stopAgent: (): Promise<void> => invoke('agent_stop'),
  clearHistory: (): Promise<void> => invoke('agent_clear'),
  getHistory: (): Promise<{ role: string; content: string }[]> => invoke('agent_history'),
  onAgentEvent: (fn: (e: AgentEvent) => void): (() => void) => on('agent:event', fn),

  // confirmation
  onConfirmRequest: (fn: (req: ConfirmRequest) => void): (() => void) => on('tool:confirm-request', fn),
  respondConfirm: (id: string, approved: boolean): Promise<void> =>
    invoke('tool_confirm_response', { id, approved }),

  // speech
  transcribe: (audioBase64: string, mime: string): Promise<TranscribeResult> =>
    invoke('speech_transcribe', { audioBase64, mime }),
  synthesize: (text: string): Promise<TtsResult> => invoke('speech_synthesize', { text }),
  onPlayAudio: (fn: (res: TtsResult) => void): (() => void) => on('speech:play', fn),
  onSpeakSystem: (fn: (text: string) => void): (() => void) => on('speech:speak-system', fn),

  // overlay
  onDraw: (fn: (cmd: DrawCommand) => void): (() => void) => on('overlay:draw', fn),
  clearOverlay: (): Promise<void> => invoke('overlay_clear'),

  // app
  openSettings: (): Promise<void> => invoke('app_open_settings'),
  testConnection: (): Promise<TestResult> => invoke('app_test_connection'),
  permissions: (): Promise<PermissionStatus> => invoke('app_permissions'),
  openPermissionSettings: (kind: 'screen' | 'accessibility' | 'microphone'): Promise<void> =>
    invoke('app_open_permission_settings', { kind }),
  quit: (): Promise<void> => invoke('app_quit'),
  setShortcut: (shortcut: string): Promise<boolean> => invoke('app_set_shortcut', { shortcut }),
  getAudit: (): Promise<AuditEntry[]> => invoke('app_audit'),
  clearAudit: (): Promise<boolean> => invoke('app_audit_clear'),
  onShortcut: (fn: () => void): (() => void) => on('app:shortcut', () => fn()),
  onSettingsChanged: (fn: (s: EvaSettings) => void): (() => void) => on('settings:changed', fn),
};

export type EvaApi = typeof api;
