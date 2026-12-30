import { existsSync, readdirSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import { basename, extname, join, relative } from 'node:path';
import type { MemoryChunk, MemoryStatus } from '../shared/types';

/**
 * Notes memory — your notes folder is Eva's source of truth.
 *
 * Eva indexes every .md/.txt file in the folder, splits them into chunks
 * (by heading, then by paragraph), and retrieves the most relevant chunks
 * for each question with a BM25-style keyword score. The chunks are
 * injected into the system prompt so Eva answers from *your* context
 * instead of guessing.
 */

const SUPPORTED = new Set(['.md', '.markdown', '.txt']);
const MAX_FILE_BYTES = 512 * 1024;
const MAX_CHUNK_CHARS = 1800;

interface IndexedChunk {
  id: string;
  path: string;
  title: string;
  text: string;
  tokens: string[];
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1);
}

function chunkText(path: string, title: string, text: string): IndexedChunk[] {
  const chunks: IndexedChunk[] = [];
  // Split on headings first, then hard-wrap long sections.
  const sections = text.split(/\n(?=#{1,3}\s)/g);
  let i = 0;
  for (const section of sections) {
    const trimmed = section.trim();
    if (!trimmed) continue;
    if (trimmed.length <= MAX_CHUNK_CHARS) {
      chunks.push({
        id: `${path}#${i++}`,
        path,
        title,
        text: trimmed,
        tokens: tokenize(trimmed),
      });
    } else {
      // paragraph-level split for long sections
      const paras = trimmed.split(/\n{2,}/);
      let buf = '';
      for (const p of paras) {
        if ((buf + '\n\n' + p).length > MAX_CHUNK_CHARS && buf) {
          chunks.push({ id: `${path}#${i++}`, path, title, text: buf, tokens: tokenize(buf) });
          buf = p;
        } else {
          buf = buf ? buf + '\n\n' + p : p;
        }
      }
      if (buf) chunks.push({ id: `${path}#${i++}`, path, title, text: buf, tokens: tokenize(buf) });
    }
  }
  return chunks;
}

export class NotesMemory {
  private folder = '';
  private chunks: IndexedChunk[] = [];
  private docFreq = new Map<string, number>();
  private avgLen = 0;
  private watchers: FSWatcher[] = [];
  private error: string | undefined;
  private onChange: (() => void) | null = null;

  setOnChange(fn: () => void): void {
    this.onChange = fn;
  }

  /** Point the memory at a folder and (re)index it. */
  load(folder: string): MemoryStatus {
    this.folder = folder;
    this.stopWatching();
    this.chunks = [];
    this.docFreq.clear();
    this.error = undefined;

    if (!folder) {
      this.error = 'No notes folder configured. Set one in Settings → Memory.';
      return this.status();
    }
    if (!existsSync(folder)) {
      this.error = `Notes folder does not exist: ${folder}`;
      return this.status();
    }

    try {
      const files = this.collect(folder);
      for (const file of files) {
        try {
          const stat = statSync(file);
          if (stat.size > MAX_FILE_BYTES) continue;
          const text = readFileSync(file, 'utf8');
          const title = this.titleFor(file, text);
          this.chunks.push(...chunkText(relative(folder, file), title, text));
        } catch {
          // skip unreadable files
        }
      }
      this.buildIndex();
      this.startWatching();
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    }
    return this.status();
  }

  reload(): MemoryStatus {
    return this.load(this.folder);
  }

  status(): MemoryStatus {
    return {
      folder: this.folder,
      files: new Set(this.chunks.map((c) => c.path)).size,
      chunks: this.chunks.length,
      ready: !this.error && this.chunks.length > 0,
      error: this.error,
    };
  }

  /**
   * Retrieve the most relevant chunks for a query.
   * BM25 scoring over the indexed chunks.
   */
  search(query: string, topK = 6): MemoryChunk[] {
    if (this.chunks.length === 0) return [];
    const qTokens = tokenize(query);
    if (qTokens.length === 0) return [];

    const N = this.chunks.length;
    const k1 = 1.4;
    const b = 0.75;
    const scored: { chunk: IndexedChunk; score: number }[] = [];

    for (const chunk of this.chunks) {
      let score = 0;
      const tf = new Map<string, number>();
      for (const t of chunk.tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
      const dl = chunk.tokens.length || 1;

      for (const qt of qTokens) {
        const f = tf.get(qt);
        if (!f) continue;
        const df = this.docFreq.get(qt) ?? 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * dl) / (this.avgLen || 1))));
      }
      // Title matches count extra — titles are strong signals.
      const titleTokens = tokenize(chunk.title);
      for (const qt of qTokens) {
        if (titleTokens.includes(qt)) score += 2.5;
      }
      if (score > 0) scored.push({ chunk, score });
    }

    scored.sort((a, b2) => b2.score - a.score);
    return scored.slice(0, topK).map(({ chunk, score }) => ({
      id: chunk.id,
      path: chunk.path,
      title: chunk.title,
      text: chunk.text,
      score: Math.round(score * 100) / 100,
    }));
  }

  /** Render retrieved chunks as prompt context. */
  formatContext(chunks: MemoryChunk[]): string {
    if (chunks.length === 0) return '';
    return chunks
      .map((c) => `--- Note: ${c.path} (${c.title}) ---\n${c.text}`)
      .join('\n\n');
  }

  // -- internals ------------------------------------------------------------

  private collect(dir: string): string[] {
    const out: string[] = [];
    const walk = (d: string) => {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue;
        const full = join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (SUPPORTED.has(extname(entry.name).toLowerCase())) out.push(full);
      }
    };
    walk(dir);
    return out;
  }

  private titleFor(file: string, text: string): string {
    const heading = text.match(/^#\s+(.+)$/m);
    if (heading) return heading[1].trim();
    return basename(file, extname(file));
  }

  private buildIndex(): void {
    this.docFreq.clear();
    let totalLen = 0;
    for (const chunk of this.chunks) {
      totalLen += chunk.tokens.length;
      const seen = new Set(chunk.tokens);
      for (const t of seen) this.docFreq.set(t, (this.docFreq.get(t) ?? 0) + 1);
    }
    this.avgLen = this.chunks.length ? totalLen / this.chunks.length : 0;
  }

  /** Close all watchers (useful in tests or on app shutdown). */
  close(): void {
    this.stopWatching();
  }

  private startWatching(): void {
    if (!this.folder) return;
    try {
      let timer: NodeJS.Timeout | null = null;
      const onEvent = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          this.reload();
          this.onChange?.();
        }, 400);
        timer.unref();
      };
      // Watch the root plus immediate subdirectories using non-recursive
      // watchers (avoids Node's recursive-watch extra handles on Linux).
      const dirs = [this.folder];
      try {
        for (const entry of readdirSync(this.folder, { withFileTypes: true })) {
          if (entry.isDirectory()) dirs.push(join(this.folder, entry.name));
        }
      } catch {
        // ignore
      }
      for (const dir of dirs) {
        const w = watch(dir, onEvent);
        w.unref();
        w.on('error', () => this.stopWatching());
        this.watchers.push(w);
      }
    } catch {
      // watching is best-effort
    }
  }

  private stopWatching(): void {
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    this.watchers = [];
  }
}

export const memory = new NotesMemory();
