import { app } from 'electron';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AuditEntry } from '../shared/types';

/**
 * Append-only audit log of every tool Eva executes (userData/audit.jsonl).
 * Lets the user review exactly what Eva did, and when.
 */

function file(): string {
  return join(app.getPath('userData'), 'audit.jsonl');
}

export function logAudit(entry: AuditEntry): void {
  try {
    appendFileSync(file(), JSON.stringify(entry) + '\n', 'utf8');
  } catch {
    // best-effort
  }
}

export function readAudit(limit = 100): AuditEntry[] {
  try {
    if (!existsSync(file())) return [];
    const lines = readFileSync(file(), 'utf8').trim().split('\n').filter(Boolean);
    return lines
      .slice(-limit)
      .map((l) => JSON.parse(l) as AuditEntry)
      .reverse();
  } catch {
    return [];
  }
}

export function clearAudit(): void {
  try {
    writeFileSync(file(), '', 'utf8');
  } catch {
    // best-effort
  }
}
