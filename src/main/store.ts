import { app, safeStorage } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_SETTINGS, type EvaSettings } from '../shared/types';

/**
 * Tiny JSON settings store persisted in the OS user-data dir.
 * The API key is encrypted at rest with Electron safeStorage (OS keychain)
 * when available, and never sent anywhere except to the user's provider.
 */

const ENC_PREFIX = 'enc:';

function encryptKey(plain: string): string {
  if (!plain) return '';
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return ENC_PREFIX + safeStorage.encryptString(plain).toString('base64');
    }
  } catch {
    // fall through to plaintext
  }
  return plain;
}

function decryptKey(stored: string): string {
  if (!stored?.startsWith(ENC_PREFIX)) return stored ?? '';
  try {
    return safeStorage.decryptString(Buffer.from(stored.slice(ENC_PREFIX.length), 'base64'));
  } catch {
    return '';
  }
}
class SettingsStore {
  private file: string;
  private settings: EvaSettings;
  private listeners = new Set<(s: EvaSettings) => void>();

  constructor() {
    const dir = app.getPath('userData');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    this.file = join(dir, 'settings.json');
    this.settings = this.load();
  }

  private load(): EvaSettings {
    try {
      if (existsSync(this.file)) {
        const raw = JSON.parse(readFileSync(this.file, 'utf8'));
        const merged = { ...DEFAULT_SETTINGS, ...raw } as EvaSettings;
        merged.apiKey = decryptKey(merged.apiKey);
        return merged;
      }
    } catch {
      // corrupted file → fall back to defaults
    }
    return { ...DEFAULT_SETTINGS };
  }

  get(): EvaSettings {
    return { ...this.settings };
  }

  set(patch: Partial<EvaSettings>): EvaSettings {
    this.settings = { ...this.settings, ...patch };
    this.save();
    for (const fn of this.listeners) fn(this.get());
    return this.get();
  }

  reset(): EvaSettings {
    this.settings = { ...DEFAULT_SETTINGS };
    this.save();
    for (const fn of this.listeners) fn(this.get());
    return this.get();
  }

  onChange(fn: (s: EvaSettings) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private save(): void {
    try {
      const onDisk = { ...this.settings, apiKey: encryptKey(this.settings.apiKey) };
      writeFileSync(this.file, JSON.stringify(onDisk, null, 2), 'utf8');
    } catch (err) {
      console.error('[store] failed to save settings', err);
    }
  }
}

export const store = new SettingsStore();
