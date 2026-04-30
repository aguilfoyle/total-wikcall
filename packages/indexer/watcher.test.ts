import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import node_fs from 'node:fs';
import node_path from 'node:path';
import node_os from 'node:os';
import { createDatabase, runMigrations, Repository } from '../core/index.js';
import { EmbeddingClient } from '../embeddings/index.js';
import { VaultWatcher } from './watcher.js';
import type Database from 'better-sqlite3';

function tmpDir(): string {
  const dir = node_path.join(node_os.tmpdir(), `sb-watch-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  node_fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeFile(dir: string, path: string, content: string): void {
  const full = node_path.join(dir, path);
  node_fs.mkdirSync(node_path.dirname(full), { recursive: true });
  node_fs.writeFileSync(full, content);
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Wait for watcher to process: debounce (2s) + embedding time (~1s)
const WAIT_MS = 4000;

describe('VaultWatcher', () => {
  let dbPath: string;
  let db: Database.Database;
  let repo: Repository;
  let vaultDir: string;
  let logPath: string;
  let ollamaAvailable = false;

  beforeEach(async () => {
    dbPath = node_path.join(node_os.tmpdir(), `sb-watch-db-${Date.now()}.db`);
    db = createDatabase(dbPath);
    runMigrations(db);
    repo = new Repository(db);
    vaultDir = tmpDir();
    logPath = node_path.join(node_os.tmpdir(), `sb-watch-log-${Date.now()}.log`);

    const client = new EmbeddingClient();
    const health = await client.healthCheck();
    ollamaAvailable = health.ok;
  });

  afterEach(() => {
    db.close();
    try { node_fs.unlinkSync(dbPath); } catch {}
    try { node_fs.unlinkSync(dbPath + '-wal'); } catch {}
    try { node_fs.unlinkSync(dbPath + '-shm'); } catch {}
    try { node_fs.unlinkSync(logPath); } catch {}
    node_fs.rmSync(vaultDir, { recursive: true, force: true });
  });

  it('indexes a new file when created (requires Ollama)', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    const watcher = new VaultWatcher({
      vaultPath: vaultDir,
      repo,
      embeddings: new EmbeddingClient(),
      logPath,
    });
    watcher.start();
    await sleep(500); // Let chokidar initialize

    try {
      writeFile(vaultDir, 'test-note.md', '---\ntags: [test]\ndomain: general\n---\n# Test Note\n\nThis is a test note for the watcher.');

      await sleep(WAIT_MS);

      const entry = repo.getEntryBySource('vault:test-note.md');
      assert.ok(entry, 'Entry should exist after watcher picks up new file');
      assert.equal(entry!.title, 'Test Note');
      assert.deepEqual(entry!.tags, ['test']);
    } finally {
      watcher.stop();
    }
  });

  it('removes entries when file is deleted (requires Ollama)', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    const watcher = new VaultWatcher({
      vaultPath: vaultDir,
      repo,
      embeddings: new EmbeddingClient(),
      logPath,
    });
    watcher.start();
    await sleep(500);

    try {
      writeFile(vaultDir, 'to-delete.md', '# Delete Me\nContent here.');
      await sleep(WAIT_MS);
      assert.ok(repo.getEntryBySource('vault:to-delete.md'), 'Entry should exist');

      node_fs.unlinkSync(node_path.join(vaultDir, 'to-delete.md'));
      await sleep(WAIT_MS);

      const entry = repo.getEntryBySource('vault:to-delete.md');
      assert.equal(entry, null, 'Entry should be deleted after file removal');
    } finally {
      watcher.stop();
    }
  });

  it('re-indexes when file is modified (requires Ollama)', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    const watcher = new VaultWatcher({
      vaultPath: vaultDir,
      repo,
      embeddings: new EmbeddingClient(),
      logPath,
    });
    watcher.start();
    await sleep(500);

    try {
      writeFile(vaultDir, 'modify-me.md', '# Modify Me\nOriginal content.');
      await sleep(WAIT_MS);

      const original = repo.getEntryBySource('vault:modify-me.md');
      assert.ok(original);

      writeFile(vaultDir, 'modify-me.md', '# Modify Me\nUpdated content with new information.');
      await sleep(WAIT_MS);

      const updated = repo.getEntryBySource('vault:modify-me.md');
      assert.ok(updated);
      assert.ok(updated!.content.includes('Updated content'), 'Content should be updated');
    } finally {
      watcher.stop();
    }
  });

  it('skips excluded paths (requires Ollama)', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    const watcher = new VaultWatcher({
      vaultPath: vaultDir,
      repo,
      embeddings: new EmbeddingClient(),
      logPath,
    });
    watcher.start();
    await sleep(500);

    try {
      writeFile(vaultDir, '4-Archive/old-note.md', '# Archived\nShould be skipped.');
      writeFile(vaultDir, 'good-note.md', '# Good Note\nShould be indexed.');

      await sleep(WAIT_MS);

      assert.equal(repo.getEntryBySource('vault:4-Archive/old-note.md'), null);
      assert.ok(repo.getEntryBySource('vault:good-note.md'));
    } finally {
      watcher.stop();
    }
  });

  it('writes to log file', async () => {
    const watcher = new VaultWatcher({
      vaultPath: vaultDir,
      repo,
      embeddings: new EmbeddingClient(),
      logPath,
    });
    watcher.start();

    try {
      await sleep(500);
      assert.ok(node_fs.existsSync(logPath), 'Log file should exist');
      const log = node_fs.readFileSync(logPath, 'utf-8');
      assert.ok(log.includes('[started]'), 'Log should contain started event');
    } finally {
      watcher.stop();
    }
  });
});
