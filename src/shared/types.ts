/**
 * Shared types between the main process and the renderer.
 * Everything that crosses the IPC boundary is defined here.
 */

// ---------------------------------------------------------------------------
// Providers & models
// ---------------------------------------------------------------------------

export type ProviderId = 'openai' | 'anthropic' | 'ollama' | 'custom';

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  description: string;
  defaultModel: string;
  defaultBaseUrl: string;
  requiresApiKey: boolean;
  supportsVision: boolean;
  supportsTools: boolean;
  local: boolean;
}

export const PROVIDERS: ProviderInfo[] = [
  {
    id: 'openai',
    label: 'OpenAI (cloud)',
    description: 'GPT models via the OpenAI API. Best quality + vision + tools.',
    defaultModel: 'gpt-4o-mini',
    defaultBaseUrl: 'https://api.openai.com/v1',
    requiresApiKey: true,
    supportsVision: true,
    supportsTools: true,
    local: false,
  },
  {
    id: 'anthropic',
    label: 'Anthropic (cloud)',
    description: 'Claude models via the Anthropic API.',
    defaultModel: 'claude-sonnet-4-5',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    requiresApiKey: true,
    supportsVision: true,
    supportsTools: true,
    local: false,
  },
  {
    id: 'ollama',
    label: 'Ollama (local)',
    description: 'Run models on your own machine. Private, free, no API key. Needs Ollama running locally.',
    defaultModel: 'llama3.1:8b',
    defaultBaseUrl: 'http://localhost:11434',
    requiresApiKey: false,
    supportsVision: true,
    supportsTools: true,
    local: true,
  },
  {
    id: 'custom',
    label: 'Custom endpoint (OpenAI-compatible)',
    description: 'Any OpenAI-compatible API: LM Studio, llama.cpp, Together, Groq, OpenRouter, etc.',
    defaultModel: 'gpt-4o-mini',
    defaultBaseUrl: 'http://localhost:1234/v1',
    requiresApiKey: false,
    supportsVision: true,
    supportsTools: true,
    local: false,
  },
];

// ---------------------------------------------------------------------------
// Voice
// ---------------------------------------------------------------------------

export type SttProvider = 'webspeech' | 'whisper';
export type TtsProvider = 'system' | 'openai';

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export interface EvaSettings {
  /** AI provider */
  provider: ProviderId;
  /** Model id */
  model: string;
  /** API key (stored locally, never leaves your machine except to the provider) */
  apiKey: string;
  /** Base URL for ollama/custom providers */
  baseUrl: string;

  /** Voice */
  voiceEnabled: boolean;
  sttProvider: SttProvider;
  ttsProvider: TtsProvider;
  ttsVoice: string;
  autoSpeak: boolean;

  /** Memory (notes folder) */
  notesFolder: string;
  memoryEnabled: boolean;
  memoryTopK: number;

  /** Features */
  screenVision: boolean;
  screenControl: boolean;
  drawing: boolean;

  /** Safety */
  requireConfirmation: boolean;
  confirmTimeoutSec: number;

  /** UI */
  shortcut: string;
  theme: 'dark' | 'light';
  startMinimized: boolean;
}

export const DEFAULT_SETTINGS: EvaSettings = {
  provider: 'openai',
  model: 'gpt-4o-mini',
  apiKey: '',
  baseUrl: 'https://api.openai.com/v1',

  voiceEnabled: true,
  sttProvider: 'webspeech',
  ttsProvider: 'system',
  ttsVoice: 'default',
  autoSpeak: true,

  notesFolder: '',
  memoryEnabled: true,
  memoryTopK: 6,

  screenVision: true,
  screenControl: true,
  drawing: true,

  requireConfirmation: true,
  confirmTimeoutSec: 20,

  shortcut: 'CommandOrControl+Shift+Space',
  theme: 'dark',
  startMinimized: false,
};

// ---------------------------------------------------------------------------
// Chat / agent
// ---------------------------------------------------------------------------

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  /** data URL of an attached screenshot, if any */
  image?: string;
  /** tool call id (for tool results) */
  toolCallId?: string;
  toolName?: string;
}

export type AgentEvent =
  | { type: 'status'; status: string }
  | { type: 'token'; text: string }
  | { type: 'tool'; name: string; args: Record<string, unknown>; phase: 'start' | 'done' | 'denied' | 'error'; result?: string }
  | { type: 'final'; text: string }
  | { type: 'error'; message: string };

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export type ToolRisk = 'safe' | 'confirm';

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  risk: ToolRisk;
  /** feature flag that must be enabled for this tool to be offered */
  feature?: 'screenVision' | 'screenControl' | 'drawing' | 'memoryEnabled';
}

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

export interface MemoryChunk {
  id: string;
  path: string;
  title: string;
  text: string;
  score: number;
}

export interface MemoryStatus {
  folder: string;
  files: number;
  chunks: number;
  ready: boolean;
  error?: string;
}

// ---------------------------------------------------------------------------
// Confirmation
// ---------------------------------------------------------------------------

export interface ConfirmRequest {
  id: string;
  toolName: string;
  description: string;
  args: Record<string, unknown>;
  risk: ToolRisk;
}

// ---------------------------------------------------------------------------
// Overlay drawing
// ---------------------------------------------------------------------------

export type DrawCommand =
  | { kind: 'arrow'; x1: number; y1: number; x2: number; y2: number; color?: string; ttlMs?: number }
  | { kind: 'circle'; x: number; y: number; r: number; color?: string; ttlMs?: number }
  | { kind: 'highlight'; x: number; y: number; r: number; color?: string; ttlMs?: number }
  | { kind: 'point'; x: number; y: number; color?: string; ttlMs?: number }
  | { kind: 'clear' };

/** Coordinates are normalized 0–1000 across the primary display. */

// ---------------------------------------------------------------------------
// Speech
// ---------------------------------------------------------------------------

export interface TranscribeResult {
  text: string;
  provider: string;
}

export interface TtsResult {
  /** base64 audio (mp3/wav) or empty when using system voices */
  audioBase64: string;
  mime: string;
}

export interface TestResult {
  ok: boolean;
  message: string;
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export interface PermissionStatus {
  screenRecording: 'granted' | 'denied' | 'not-determined' | 'unknown';
  accessibility: 'granted' | 'denied' | 'not-determined' | 'unknown';
  microphone: 'granted' | 'denied' | 'not-determined' | 'unknown';
  platform: NodeJS.Platform;
}
