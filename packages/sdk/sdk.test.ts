import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import node_fs from 'node:fs';
import node_path from 'node:path';
import node_os from 'node:os';
import { TotalWikcall } from './index.js';
import { ValidationError } from '../shared/errors.js';

function tmpDbPath(): string {
  return node_path.join(node_os.tmpdir(), `tw-sdk-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}

describe('TotalWikcall SDK', () => {
  let brain: TotalWikcall;
  let dbPath: string;
  let ollamaAvailable = false;

  beforeEach(async () => {
    dbPath = tmpDbPath();
    brain = new TotalWikcall({ dbPath });

    const health = await brain.healthCheck();
    ollamaAvailable = health.ollama.ok;
    if (!ollamaAvailable) {
      console.log('  Ollama not available, skipping live embedding tests');
    }
  });

  afterEach(() => {
    brain.close();
    try { node_fs.unlinkSync(dbPath); } catch {}
    try { node_fs.unlinkSync(dbPath + '-wal'); } catch {}
    try { node_fs.unlinkSync(dbPath + '-shm'); } catch {}
  });

  it('health check reports db status', async () => {
    const health = await brain.healthCheck();
    assert.equal(health.db, true);
  });

  it('gets empty stats initially', () => {
    const stats = brain.getStats();
    assert.equal(stats.totalEntries, 0);
    assert.equal(stats.totalEmbeddings, 0);
  });

  it('add validates input', async () => {
    await assert.rejects(
      () => brain.add({ title: '', content: 'test' }),
      (err: Error) => err instanceof ValidationError
    );
  });

  it('search validates input', async () => {
    await assert.rejects(
      () => brain.search({ query: '' }),
      (err: Error) => err instanceof ValidationError
    );
  });

  it('full round trip: add, search, update, delete (requires Ollama)', async () => {
    if (!ollamaAvailable) return;

    // Add
    const entry = await brain.add({
      title: 'TypeScript Generics',
      content: 'Generics allow creating reusable components that work with multiple types instead of a single one.',
      tags: ['typescript', 'generics'],
      domain: 'dev',
      category: 'reference',
    });
    assert.ok(entry.id);
    assert.equal(entry.title, 'TypeScript Generics');
    assert.equal(entry.domain, 'dev');

    // Search semantically
    const results = await brain.search({ query: 'how do generics work in TypeScript' });
    assert.ok(results.length > 0);
    assert.equal(results[0].entry.id, entry.id);
    assert.ok(results[0].similarity > 0.3);

    // Update
    const updated = await brain.update({
      id: entry.id,
      content: 'Generics provide a way to create reusable components. They are like type parameters.',
    });
    assert.ok(updated);
    assert.equal(updated!.version, 2);

    // Search still finds it
    const results2 = await brain.search({ query: 'type parameters in TypeScript' });
    assert.ok(results2.length > 0);
    assert.equal(results2[0].entry.id, entry.id);

    // Delete
    const deleted = brain.delete(entry.id);
    assert.ok(deleted);

    // Gone
    assert.equal(brain.getEntry(entry.id), null);
    assert.equal(brain.getStats().totalEntries, 0);
  });

  it('search with domain filter (requires Ollama)', async () => {
    if (!ollamaAvailable) return;

    await brain.add({ title: 'Node.js streams', content: 'Readable and writable streams in Node.js', domain: 'dev' });
    await brain.add({ title: 'Blood pressure', content: 'Normal blood pressure is 120/80', domain: 'health' });

    const devResults = await brain.search({ query: 'programming', domain: 'dev' });
    assert.ok(devResults.every(r => r.entry.domain === 'dev'));
  });

  it('lists tags and domains after adding entries (requires Ollama)', async () => {
    if (!ollamaAvailable) return;

    await brain.add({ title: 'A', content: 'first', tags: ['alpha', 'beta'], domain: 'dev' });
    await brain.add({ title: 'B', content: 'second', tags: ['beta', 'gamma'], domain: 'health' });

    const tags = brain.listTags();
    assert.deepEqual(tags, ['alpha', 'beta', 'gamma']);

    const domains = brain.listDomains();
    assert.equal(domains.length, 2);
  });
});
