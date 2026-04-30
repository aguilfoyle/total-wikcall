import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import node_fs from 'node:fs';
import node_path from 'node:path';
import node_os from 'node:os';
import { createDatabase, runMigrations, Repository } from '../core/index.js';
import { EmbeddingClient } from '../embeddings/index.js';
import { VaultWriter, getAutoPlacement, sanitizeFilename } from './vault-writer.js';
import { parseFrontmatter } from './indexer.js';
import type Database from 'better-sqlite3';

function tmpDir(): string {
  const dir = node_path.join(node_os.tmpdir(), `sb-vw-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  node_fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe('sanitizeFilename', () => {
  it('converts to lowercase hyphenated', () => {
    assert.equal(sanitizeFilename('401k Contribution Strategy'), '401k-contribution-strategy.md');
  });

  it('removes special characters', () => {
    assert.equal(sanitizeFilename("What's the Deal? (Finance)"), 'whats-the-deal-finance.md');
  });

  it('truncates at 60 chars on word boundary', () => {
    const long = 'this is a very long title that should be truncated at a reasonable word boundary point';
    const result = sanitizeFilename(long);
    assert.ok(result.length <= 64); // 60 + .md
    assert.ok(result.endsWith('.md'));
    assert.ok(!result.includes('--'));
  });

  it('handles empty-ish titles', () => {
    const result = sanitizeFilename('!!!');
    assert.equal(result, '.md'); // edge case, all chars removed
  });
});

describe('getAutoPlacement', () => {
  it('places finance in 3-Efforts/Areas/Finance', () => {
    assert.equal(getAutoPlacement('finance', 'note'), '3-Efforts/Areas/Finance');
  });

  it('places health in 3-Efforts/Areas/Health', () => {
    assert.equal(getAutoPlacement('health', 'note'), '3-Efforts/Areas/Health');
  });

  it('places dev in 3-Efforts/Areas/Projects', () => {
    assert.equal(getAutoPlacement('dev', 'note'), '3-Efforts/Areas/Projects');
  });

  it('places work in 3-Efforts/Areas/Work', () => {
    assert.equal(getAutoPlacement('work', 'note'), '3-Efforts/Areas/Work');
  });

  it('places general/reference in 1-Atlas/Sources', () => {
    assert.equal(getAutoPlacement('general', 'reference'), '1-Atlas/Sources');
  });

  it('places general/insight in 1-Atlas/Notes', () => {
    assert.equal(getAutoPlacement('general', 'insight'), '1-Atlas/Notes');
  });

  it('places general/log in 2-Calendar/Daily', () => {
    assert.equal(getAutoPlacement('general', 'log'), '2-Calendar/Daily');
  });

  it('places decision in 1-Atlas/Notes regardless of domain', () => {
    assert.equal(getAutoPlacement('general', 'decision'), '1-Atlas/Notes');
  });

  it('places procedure in 1-Atlas/Sources', () => {
    assert.equal(getAutoPlacement('general', 'procedure'), '1-Atlas/Sources');
  });

  it('defaults general/note to 1-Atlas/Notes', () => {
    assert.equal(getAutoPlacement('general', 'note'), '1-Atlas/Notes');
  });
});

describe('VaultWriter', () => {
  let dbPath: string;
  let db: Database.Database;
  let repo: Repository;
  let vaultDir: string;
  let ollamaAvailable = false;

  beforeEach(async () => {
    dbPath = node_path.join(node_os.tmpdir(), `sb-vw-db-${Date.now()}.db`);
    db = createDatabase(dbPath);
    runMigrations(db);
    repo = new Repository(db);
    vaultDir = tmpDir();

    const client = new EmbeddingClient();
    const health = await client.healthCheck();
    ollamaAvailable = health.ok;
  });

  afterEach(() => {
    db.close();
    try { node_fs.unlinkSync(dbPath); } catch {}
    try { node_fs.unlinkSync(dbPath + '-wal'); } catch {}
    try { node_fs.unlinkSync(dbPath + '-shm'); } catch {}
    node_fs.rmSync(vaultDir, { recursive: true, force: true });
  });

  it('writeNote creates file with correct frontmatter and indexes it (requires Ollama)', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    const writer = new VaultWriter({ vaultPath: vaultDir, repo, embeddings: new EmbeddingClient() });
    const result = await writer.writeNote({
      title: 'Tax Strategy 2026',
      content: 'Max out Roth 401k contributions before end of year.',
      domain: 'finance',
      tags: ['taxes', '401k'],
    });

    // Check placement
    assert.equal(result.path, '3-Efforts/Areas/Finance/tax-strategy-2026.md');
    assert.ok(result.indexed);

    // Check file on disk
    const filePath = node_path.join(vaultDir, result.path);
    assert.ok(node_fs.existsSync(filePath));

    const content = node_fs.readFileSync(filePath, 'utf-8');
    const parsed = parseFrontmatter(content);
    assert.deepEqual(parsed.frontmatter.tags, ['taxes', '401k']);
    assert.equal(parsed.frontmatter.domain, 'finance');
    assert.equal(parsed.frontmatter.source, 'agent:claude-code');
    assert.ok(content.includes('# Tax Strategy 2026'));
    assert.ok(content.includes('Max out Roth 401k'));

    // Check DB entry
    const entry = repo.getEntryBySource(`vault:${result.path}`);
    assert.ok(entry);
    assert.equal(entry!.title, 'Tax Strategy 2026');
    assert.equal(entry!.domain, 'finance');
  });

  it('writeNote auto-places by domain and category', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    const writer = new VaultWriter({ vaultPath: vaultDir, repo, embeddings: new EmbeddingClient() });

    const r1 = await writer.writeNote({ title: 'Dev Tip', content: 'Use generics.', domain: 'dev' });
    assert.ok(r1.path.startsWith('3-Efforts/Areas/Projects/'));

    const r2 = await writer.writeNote({ title: 'A Decision', content: 'We chose X.', domain: 'general', category: 'decision' });
    assert.ok(r2.path.startsWith('1-Atlas/Notes/'));
  });

  it('writeNote with custom folder override', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    const writer = new VaultWriter({ vaultPath: vaultDir, repo, embeddings: new EmbeddingClient() });
    const result = await writer.writeNote({
      title: 'Custom Placed',
      content: 'Goes in a custom spot.',
      domain: 'general',
      folder: '0-Inbox',
    });

    assert.equal(result.path, '0-Inbox/custom-placed.md');
    assert.ok(node_fs.existsSync(node_path.join(vaultDir, result.path)));
  });

  it('writeNote updates existing file preserving created date', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    const writer = new VaultWriter({ vaultPath: vaultDir, repo, embeddings: new EmbeddingClient() });

    // Write initial
    const r1 = await writer.writeNote({
      title: 'Evolving Note',
      content: 'Version 1.',
      domain: 'general',
    });

    const content1 = node_fs.readFileSync(node_path.join(vaultDir, r1.path), 'utf-8');
    const parsed1 = parseFrontmatter(content1);
    const createdDate = parsed1.frontmatter.created;

    // Overwrite
    const r2 = await writer.writeNote({
      title: 'Evolving Note',
      content: 'Version 2.',
      domain: 'general',
    });

    assert.equal(r1.path, r2.path);
    const content2 = node_fs.readFileSync(node_path.join(vaultDir, r2.path), 'utf-8');
    const parsed2 = parseFrontmatter(content2);
    assert.equal(parsed2.frontmatter.created, createdDate);
    assert.ok(parsed2.frontmatter.updated);
    assert.ok(content2.includes('Version 2'));
    assert.ok(!content2.includes('Version 1'));

    // DB should have updated entry, not duplicate
    assert.equal(repo.getStats().totalEntries, 1);
  });

  it('updateNote replaces content', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    const writer = new VaultWriter({ vaultPath: vaultDir, repo, embeddings: new EmbeddingClient() });
    const r1 = await writer.writeNote({ title: 'To Update', content: 'Original.', domain: 'dev' });

    const r2 = await writer.updateNote({ path: r1.path, content: 'Replaced content.' });

    const file = node_fs.readFileSync(node_path.join(vaultDir, r2.path), 'utf-8');
    assert.ok(file.includes('Replaced content'));
    assert.ok(!file.includes('Original'));
    assert.ok(file.includes('# To Update')); // heading preserved
  });

  it('updateNote appends content', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    const writer = new VaultWriter({ vaultPath: vaultDir, repo, embeddings: new EmbeddingClient() });
    const r1 = await writer.writeNote({ title: 'Appendable', content: 'Line one.', domain: 'general' });

    const r2 = await writer.updateNote({ path: r1.path, appendContent: 'Line two.' });

    const file = node_fs.readFileSync(node_path.join(vaultDir, r2.path), 'utf-8');
    assert.ok(file.includes('Line one'));
    assert.ok(file.includes('Line two'));
  });

  it('updateNote adds tags without replacing', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    const writer = new VaultWriter({ vaultPath: vaultDir, repo, embeddings: new EmbeddingClient() });
    await writer.writeNote({ title: 'Tagged', content: 'Body.', domain: 'dev', tags: ['alpha'] });

    const r2 = await writer.updateNote({ path: '3-Efforts/Areas/Projects/tagged.md', addTags: ['beta'] });

    const file = node_fs.readFileSync(node_path.join(vaultDir, r2.path), 'utf-8');
    const parsed = parseFrontmatter(file);
    assert.ok((parsed.frontmatter.tags as string[]).includes('alpha'));
    assert.ok((parsed.frontmatter.tags as string[]).includes('beta'));
  });

  it('updateNote throws for nonexistent file', async () => {
    const writer = new VaultWriter({ vaultPath: vaultDir, repo, embeddings: new EmbeddingClient() });
    await assert.rejects(
      () => writer.updateNote({ path: 'nonexistent.md', content: 'nope' }),
      /File not found/
    );
  });
});
