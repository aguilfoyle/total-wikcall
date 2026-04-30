import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { matryoshkaTruncate, l2Normalize, EmbeddingClient } from './index.js';
import { EMBEDDING_DIMENSIONS, NATIVE_DIMENSIONS } from '../shared/constants.js';

describe('matryoshka truncation', () => {
  it('truncates to target dimensions', () => {
    const full = new Float32Array(NATIVE_DIMENSIONS);
    for (let i = 0; i < NATIVE_DIMENSIONS; i++) full[i] = Math.random() - 0.5;

    const truncated = matryoshkaTruncate(full, EMBEDDING_DIMENSIONS);
    assert.equal(truncated.length, EMBEDDING_DIMENSIONS);
  });

  it('result is L2-normalized', () => {
    const full = new Float32Array(NATIVE_DIMENSIONS);
    for (let i = 0; i < NATIVE_DIMENSIONS; i++) full[i] = Math.random() - 0.5;

    const truncated = matryoshkaTruncate(full, EMBEDDING_DIMENSIONS);

    let norm = 0;
    for (let i = 0; i < truncated.length; i++) norm += truncated[i] * truncated[i];
    norm = Math.sqrt(norm);

    assert.ok(Math.abs(norm - 1.0) < 1e-5, `Expected norm ~1.0, got ${norm}`);
  });
});

describe('l2Normalize', () => {
  it('normalizes a vector to unit length', () => {
    const vec = new Float32Array([3, 4, 0]);
    const normalized = l2Normalize(vec);

    let norm = 0;
    for (let i = 0; i < normalized.length; i++) norm += normalized[i] * normalized[i];
    assert.ok(Math.abs(Math.sqrt(norm) - 1.0) < 1e-6);

    assert.ok(Math.abs(normalized[0] - 0.6) < 1e-6);
    assert.ok(Math.abs(normalized[1] - 0.8) < 1e-6);
  });

  it('handles zero vector', () => {
    const vec = new Float32Array([0, 0, 0]);
    const normalized = l2Normalize(vec);
    assert.deepEqual([...normalized], [0, 0, 0]);
  });
});

describe('EmbeddingClient', () => {
  it('constructs with defaults', () => {
    const client = new EmbeddingClient();
    assert.ok(client);
  });

  it('constructs with custom options', () => {
    const client = new EmbeddingClient({ host: 'http://custom:1234', model: 'custom-model' });
    assert.ok(client);
  });

  it('embed returns 256-dim Float32Array (requires Ollama running)', async () => {
    const client = new EmbeddingClient();
    const health = await client.healthCheck();
    if (!health.ok) {
      console.log(`  Skipping live embed test: ${health.error}`);
      return;
    }

    const embedding = await client.embed('Test embedding text');
    assert.equal(embedding.length, EMBEDDING_DIMENSIONS);
    assert.ok(embedding instanceof Float32Array);

    // Verify L2 normalized
    let norm = 0;
    for (let i = 0; i < embedding.length; i++) norm += embedding[i] * embedding[i];
    assert.ok(Math.abs(Math.sqrt(norm) - 1.0) < 1e-4, `Norm should be ~1.0, got ${Math.sqrt(norm)}`);
  });
});
