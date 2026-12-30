import { app } from 'electron';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InternalMsg } from './ai';

/**
 * Persists conversation history (userData/history.json) so Eva remembers
 * context across restarts. Capped to the most recent messages.
 */

const MAX_MESSAGES = 60;

function file(): string {
  return join(app.getPath('userData'), 'history.json');
}

export function loadHistory(): InternalMsg[] {
  try {
    if (!existsSync(file())) return [];
    const raw = JSON.parse(readFileSync(file(), 'utf8')) as InternalMsg[];
    // Only keep plain text turns (drop tool/image payloads from storage).
    return raw
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .slice(-MAX_MESSAGES);
  } catch {
    return [];
  }
}

export function saveHistory(history: InternalMsg[]): void {
  try {
    const clean = history
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content)
      .map((m) => ({ role: m.role, content: m.content }))
      .slice(-MAX_MESSAGES);
    writeFileSync(file(), JSON.stringify(clean, null, 2), 'utf8');
  } catch {
    // best-effort
  }
}

export function clearHistoryFile(): void {
  try {
    writeFileSync(file(), '[]', 'utf8');
  } catch {
    // best-effort
  }
}
