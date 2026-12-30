import type { EvaSettings } from '../shared/types';

/**
 * Embedding providers for semantic notes memory.
 *  - Ollama: POST {baseUrl}/api/embeddings { model, prompt } (one text per call)
 *  - OpenAI / OpenAI-compatible: POST {baseUrl}/embeddings { model, input[] }
 * Anthropic has no embeddings API → returns null (BM25-only fallback).
 */

export type Embedder = (texts: string[]) => Promise<number[][] | null>;

export function embedderFor(settings: EvaSettings): Embedder | null {
  const model = settings.embeddingModel || 'nomic-embed-text';

  if (settings.provider === 'ollama') {
    const base = (settings.baseUrl || 'http://localhost:11434').replace(/\/$/, '');
    return async (texts) => {
      const out: number[][] = [];
      for (const text of texts) {
        const res = await fetch(`${base}/api/embeddings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, prompt: text.slice(0, 4000) }),
        });
        if (!res.ok) throw new Error(`Ollama embeddings error (${res.status})`);
        const json = (await res.json()) as { embedding?: number[] };
        if (!json.embedding) throw new Error('Ollama returned no embedding');
        out.push(json.embedding);
      }
      return out;
    };
  }

  if (settings.provider === 'openai' || settings.provider === 'custom') {
    if (!settings.apiKey && settings.provider === 'openai') return null;
    const base = (settings.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
    return async (texts) => {
      const res = await fetch(`${base}/embeddings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
        },
        body: JSON.stringify({ model, input: texts.map((t) => t.slice(0, 4000)) }),
      });
      if (!res.ok) throw new Error(`Embeddings error (${res.status}): ${(await res.text()).slice(0, 200)}`);
      const json = (await res.json()) as { data?: { embedding: number[] }[] };
      return json.data?.map((d) => d.embedding) ?? null;
    };
  }

  return null; // anthropic → BM25 only
}

export function cosine(a: number[], b: number[]): number {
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
