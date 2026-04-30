import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import node_fs from 'node:fs';
import node_path from 'node:path';
import node_os from 'node:os';
import { createDatabase, runMigrations, Repository } from './index.js';
import { EMBEDDING_DIMENSIONS } from '../shared/constants.js';
import type Database from 'better-sqlite3';

function tmpDbPath(): string {
  return node_path.join(node_os.tmpdir(), `total-wikcall-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}

function fakeEmbedding(): Float32Array {
  const arr = new Float32Array(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) arr[i] = Math.random() - 0.5;
  // L2 normalize
  let norm = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) norm += arr[i] * arr[i];
  norm = Math.sqrt(norm);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) arr[i] /= norm;
  return arr;
}

function similarEmbedding(base: Float32Array, noise = 0.05): Float32Array {
  const arr = new Float32Array(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) arr[i] = base[i] + (Math.random() - 0.5) * noise;
  let norm = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) norm += arr[i] * arr[i];
  norm = Math.sqrt(norm);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) arr[i] /= norm;
  return arr;
}

describe('database', () => {
  let dbPath: string;
  let db: Database.Database;

  beforeEach(() => {
    dbPath = tmpDbPath();
    db = createDatabase(dbPath);
    runMigrations(db);
  });

  afterEach(() => {
    db.close();
    try { node_fs.unlinkSync(dbPath); } catch {}
    try { node_fs.unlinkSync(dbPath + '-wal'); } catch {}
    try { node_fs.unlinkSync(dbPath + '-shm'); } catch {}
  });

  it('creates database and runs migrations', () => {
    const tables = db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`
    ).all() as Array<{ name: string }>;
    const names = tables.map(t => t.name);
    assert.ok(names.includes('entries'));
    assert.ok(names.includes('schema_version'));
    assert.ok(names.includes('operations_log'));
    assert.ok(names.includes('entry_embeddings'));
  });

  it('migrations are idempotent', () => {
    runMigrations(db);
    runMigrations(db);
    const version = db.prepare(`SELECT version FROM schema_version`).get() as { version: string };
    assert.equal(version.version, '001');
  });
});

describe('repository', () => {
  let dbPath: string;
  let db: Database.Database;
  let repo: Repository;

  beforeEach(() => {
    dbPath = tmpDbPath();
    db = createDatabase(dbPath);
    runMigrations(db);
    repo = new Repository(db);
  });

  afterEach(() => {
    db.close();
    try { node_fs.unlinkSync(dbPath); } catch {}
    try { node_fs.unlinkSync(dbPath + '-wal'); } catch {}
    try { node_fs.unlinkSync(dbPath + '-shm'); } catch {}
  });

  it('creates and retrieves an entry', () => {
    const entry = repo.createEntry({
      title: 'Test Entry',
      content: 'This is test content',
      tags: ['test', 'example'],
      domain: 'dev',
      category: 'note',
    });

    assert.ok(entry.id);
    assert.equal(entry.title, 'Test Entry');
    assert.equal(entry.content, 'This is test content');
    assert.deepEqual(entry.tags, ['test', 'example']);
    assert.equal(entry.domain, 'dev');
    assert.equal(entry.category, 'note');
    assert.equal(entry.source, 'manual');
    assert.equal(entry.version, 1);
    assert.equal(entry.confidence, 1.0);

    const retrieved = repo.getEntry(entry.id);
    assert.deepEqual(retrieved, entry);
  });

  it('creates entry with embedding', () => {
    const emb = fakeEmbedding();
    const entry = repo.createEntry({
      title: 'Embedded',
      content: 'Has a vector',
      embedding: emb,
    });

    const stats = repo.getStats();
    assert.equal(stats.totalEntries, 1);
    assert.equal(stats.totalEmbeddings, 1);
  });

  it('updates an entry', () => {
    const entry = repo.createEntry({ title: 'Original', content: 'Original content' });
    const updated = repo.updateEntry(entry.id, { title: 'Updated', content: 'New content' });

    assert.ok(updated);
    assert.equal(updated!.title, 'Updated');
    assert.equal(updated!.content, 'New content');
    assert.equal(updated!.version, 2);
  });

  it('deletes an entry', () => {
    const entry = repo.createEntry({
      title: 'To Delete',
      content: 'Will be removed',
      embedding: fakeEmbedding(),
    });

    const deleted = repo.deleteEntry(entry.id);
    assert.ok(deleted);

    const retrieved = repo.getEntry(entry.id);
    assert.equal(retrieved, null);

    const stats = repo.getStats();
    assert.equal(stats.totalEntries, 0);
    assert.equal(stats.totalEmbeddings, 0);
  });

  it('returns false when deleting nonexistent entry', () => {
    assert.equal(repo.deleteEntry('nonexistent-id'), false);
  });

  it('returns null when updating nonexistent entry', () => {
    assert.equal(repo.updateEntry('nonexistent-id', { title: 'nope' }), null);
  });

  it('searches by vector similarity', () => {
    const baseEmb = fakeEmbedding();

    repo.createEntry({ title: 'Similar', content: 'Close to query', embedding: similarEmbedding(baseEmb, 0.02) });
    repo.createEntry({ title: 'Different', content: 'Far from query', embedding: fakeEmbedding() });

    const results = repo.searchByVector(baseEmb, { limit: 10, threshold: 0.5 });
    assert.ok(results.length >= 1);
    assert.equal(results[0].entry.title, 'Similar');
    assert.ok(results[0].similarity > 0.5);
  });

  it('filters search by domain', () => {
    const emb = fakeEmbedding();
    repo.createEntry({ title: 'Dev note', content: 'code', domain: 'dev', embedding: similarEmbedding(emb, 0.01) });
    repo.createEntry({ title: 'Health note', content: 'exercise', domain: 'health', embedding: similarEmbedding(emb, 0.01) });

    const results = repo.searchByVector(emb, { domain: 'dev', threshold: 0.0 });
    assert.ok(results.every(r => r.entry.domain === 'dev'));
  });

  it('filters search by tags', () => {
    const emb = fakeEmbedding();
    repo.createEntry({ title: 'Tagged', content: 'has tags', tags: ['typescript', 'node'], embedding: similarEmbedding(emb, 0.01) });
    repo.createEntry({ title: 'Untagged', content: 'no matching tags', tags: ['python'], embedding: similarEmbedding(emb, 0.01) });

    const results = repo.searchByVector(emb, { tags: ['typescript'], threshold: 0.0 });
    assert.ok(results.every(r => r.entry.tags.includes('typescript')));
  });

  it('lists tags', () => {
    repo.createEntry({ title: 'A', content: 'a', tags: ['alpha', 'beta'] });
    repo.createEntry({ title: 'B', content: 'b', tags: ['beta', 'gamma'] });

    const tags = repo.listTags();
    assert.deepEqual(tags, ['alpha', 'beta', 'gamma']);
  });

  it('lists domains with counts', () => {
    repo.createEntry({ title: 'A', content: 'a', domain: 'dev' });
    repo.createEntry({ title: 'B', content: 'b', domain: 'dev' });
    repo.createEntry({ title: 'C', content: 'c', domain: 'health' });

    const domains = repo.listDomains();
    assert.equal(domains[0].domain, 'dev');
    assert.equal(domains[0].count, 2);
    assert.equal(domains[1].domain, 'health');
    assert.equal(domains[1].count, 1);
  });

  it('finds entry by source', () => {
    repo.createEntry({ title: 'Vault', content: 'from vault', source: 'vault:notes/test.md' });
    const found = repo.getEntryBySource('vault:notes/test.md');
    assert.ok(found);
    assert.equal(found!.title, 'Vault');
  });

  it('gets all source paths', () => {
    repo.createEntry({ title: 'A', content: 'a', source: 'vault:a.md' });
    repo.createEntry({ title: 'B', content: 'b', source: 'vault:b.md' });
    repo.createEntry({ title: 'C', content: 'c', source: 'manual' });

    const paths = repo.getAllSourcePaths();
    assert.deepEqual(paths.sort(), ['vault:a.md', 'vault:b.md']);
  });

  it('gets stats', () => {
    repo.createEntry({ title: 'A', content: 'a', domain: 'dev', embedding: fakeEmbedding() });
    repo.createEntry({ title: 'B', content: 'b', domain: 'dev' });

    const stats = repo.getStats();
    assert.equal(stats.totalEntries, 2);
    assert.equal(stats.totalEmbeddings, 1);
    assert.equal(stats.domains[0].domain, 'dev');
    assert.equal(stats.domains[0].count, 2);
  });
});
