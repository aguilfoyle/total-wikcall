import {
  DEFAULT_OLLAMA_HOST,
  DEFAULT_OLLAMA_MODEL,
  NATIVE_DIMENSIONS,
  EMBEDDING_DIMENSIONS,
  MAX_EMBED_CHARS,
} from '../shared/constants.js';
import { EmbeddingError, ConnectionError } from '../shared/errors.js';

export interface EmbeddingClientOptions {
  host?: string;
  model?: string;
}

export class EmbeddingClient {
  private host: string;
  private model: string;

  constructor(options: EmbeddingClientOptions = {}) {
    this.host = options.host ?? process.env['OLLAMA_HOST'] ?? DEFAULT_OLLAMA_HOST;
    this.model = options.model ?? process.env['OLLAMA_MODEL'] ?? DEFAULT_OLLAMA_MODEL;
  }

  async embed(text: string): Promise<Float32Array> {
    const truncated = truncateAtWordBoundary(text, MAX_EMBED_CHARS);

    let response: Response;
    try {
      response = await fetch(`${this.host}/api/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.model, input: truncated }),
      });
    } catch (err) {
      throw new ConnectionError(`Failed to connect to Ollama at ${this.host}: ${err}`);
    }

    if (!response.ok) {
      const body = await response.text();
      throw new EmbeddingError(`Ollama embed failed (${response.status}): ${body}`);
    }

    const data = (await response.json()) as { embeddings: number[][] };
    if (!data.embeddings?.[0]) {
      throw new EmbeddingError('Ollama returned no embeddings');
    }

    const raw = new Float32Array(data.embeddings[0]);
    if (raw.length < EMBEDDING_DIMENSIONS) {
      throw new EmbeddingError(`Expected at least ${EMBEDDING_DIMENSIONS} dimensions, got ${raw.length}`);
    }

    return matryoshkaTruncate(raw, EMBEDDING_DIMENSIONS);
  }

  async healthCheck(): Promise<{ ok: boolean; error?: string }> {
    try {
      const response = await fetch(`${this.host}/api/tags`);
      if (!response.ok) return { ok: false, error: `Ollama returned ${response.status}` };

      const data = (await response.json()) as { models: Array<{ name: string }> };
      const hasModel = data.models?.some(m => m.name.startsWith(this.model));
      if (!hasModel) {
        return { ok: false, error: `Model ${this.model} not found. Run: ollama pull ${this.model}` };
      }

      return { ok: true };
    } catch (err) {
      return { ok: false, error: `Cannot reach Ollama at ${this.host}: ${err}` };
    }
  }

  async ensureModel(): Promise<void> {
    const health = await this.healthCheck();
    if (health.ok) return;

    // Try to pull the model
    try {
      const response = await fetch(`${this.host}/api/pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: this.model }),
      });
      if (!response.ok) {
        throw new EmbeddingError(`Failed to pull model ${this.model}: ${response.status}`);
      }
      // Consume the stream to completion
      const reader = response.body?.getReader();
      if (reader) {
        while (true) {
          const { done } = await reader.read();
          if (done) break;
        }
      }
    } catch (err) {
      if (err instanceof EmbeddingError) throw err;
      throw new ConnectionError(`Failed to pull model ${this.model}: ${err}`);
    }
  }
}

export function matryoshkaTruncate(embedding: Float32Array, dims: number): Float32Array {
  const truncated = embedding.slice(0, dims);
  return l2Normalize(truncated);
}

export function l2Normalize(vec: Float32Array): Float32Array {
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm === 0) return vec;
  const result = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) result[i] = vec[i] / norm;
  return result;
}

function truncateAtWordBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const truncated = text.slice(0, maxChars);
  const lastSpace = truncated.lastIndexOf(' ');
  if (lastSpace > maxChars * 0.8) return truncated.slice(0, lastSpace);
  return truncated;
}
