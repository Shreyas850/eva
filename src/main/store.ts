import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_SETTINGS, type EvaSettings } from '../shared/types';

/**
 * Tiny JSON settings store persisted in the OS user-data dir.
 * The API key lives here — it is never sent anywhere except to the
 * provider the user configured.
 */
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
        return { ...DEFAULT_SETTINGS, ...raw };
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
      writeFileSync(this.file, JSON.stringify(this.settings, null, 2), 'utf8');
    } catch (err) {
      console.error('[store] failed to save settings', err);
    }
  }
}

export const store = new SettingsStore();
