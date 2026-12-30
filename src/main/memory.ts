import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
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

function cosineSim(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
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
  private vectors = new Map<string, number[]>();
  private embedder: ((texts: string[]) => Promise<number[][] | null>) | null = null;
  private queryVector: number[] | null = null;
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
    this.vectors.clear();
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

  /** Configure an embedding function for semantic (hybrid) search. */
  setEmbedder(fn: ((texts: string[]) => Promise<number[][] | null>) | null): void {
    this.embedder = fn;
    this.vectors.clear();
    if (fn) void this.indexEmbeddings();
  }

  /** Embed all chunks (fire-and-forget friendly). Safe to call repeatedly. */
  async indexEmbeddings(): Promise<void> {
    if (!this.embedder || this.chunks.length === 0) return;
    try {
      const missing = this.chunks.filter((c) => !this.vectors.has(c.id));
      if (missing.length === 0) return;
      const vecs = await this.embedder(missing.map((c) => `${c.title}\n${c.text}`));
      if (!vecs) return;
      missing.forEach((c, i) => {
        if (vecs[i]) this.vectors.set(c.id, vecs[i]);
      });
    } catch (err) {
      console.error('[memory] embedding index failed, BM25 only', err);
    }
  }

  /** Pre-compute the query embedding so sync search() can use it. */
  async prepareQuery(query: string): Promise<void> {
    this.queryVector = null;
    if (!this.embedder) return;
    try {
      const vecs = await this.embedder([query]);
      this.queryVector = vecs?.[0] ?? null;
    } catch {
      this.queryVector = null;
    }
  }

  /**
   * Retrieve the most relevant chunks for a query.
   * BM25 scoring, blended with embedding cosine similarity when available
   * (call prepareQuery() first to enable the semantic half).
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
      // Semantic blend: cosine similarity scaled to a comparable range.
      const vec = this.vectors.get(chunk.id);
      if (vec && this.queryVector) {
        score = score * 0.6 + cosineSim(this.queryVector, vec) * 6;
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

  /**
   * Remember a fact permanently: append it to `eva-memory.md` in the notes
   * folder (your notes stay the source of truth — Eva writes to them too,
   * only with confirmation). Returns the file path written.
   */
  remember(fact: string): string {
    if (!this.folder || !existsSync(this.folder)) {
      throw new Error('No notes folder configured. Set one in Settings → Memory first.');
    }
    const file = join(this.folder, 'eva-memory.md');
    const date = new Date().toISOString().slice(0, 10);
    const entry = `\n- [${date}] ${fact.trim()}\n`;
    if (!existsSync(file)) {
      writeFileSync(file, `# Eva's memory\n\nFacts Eva has remembered at the user's request.\n${entry}`, 'utf8');
    } else {
      appendFileSync(file, entry, 'utf8');
    }
    this.reload();
    return file;
  }

  /** Absolute path of the notes folder (for read_file tool scoping). */
  folderPath(): string {
    return this.folder;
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
