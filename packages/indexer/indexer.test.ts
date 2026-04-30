import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import node_fs from 'node:fs';
import node_path from 'node:path';
import node_os from 'node:os';
import { createDatabase, runMigrations, Repository } from '../core/index.js';
import { EmbeddingClient } from '../embeddings/index.js';
import {
  VaultIndexer,
  contentHash,
  parseFrontmatter,
  inferMetadata,
  extractTags,
  extractTitle,
  buildEmbedText,
  splitIntoChunks,
} from './index.js';
import type Database from 'better-sqlite3';

function tmpDir(): string {
  const dir = node_path.join(node_os.tmpdir(), `sb-idx-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  node_fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeFile(dir: string, path: string, content: string): void {
  const full = node_path.join(dir, path);
  node_fs.mkdirSync(node_path.dirname(full), { recursive: true });
  node_fs.writeFileSync(full, content);
}

describe('contentHash', () => {
  it('produces consistent hashes', () => {
    assert.equal(contentHash('hello'), contentHash('hello'));
    assert.notEqual(contentHash('hello'), contentHash('world'));
  });
});

describe('parseFrontmatter', () => {
  it('extracts YAML frontmatter', () => {
    const { frontmatter, body } = parseFrontmatter('---\ntags: [a, b]\ndomain: dev\n---\nBody text');
    assert.deepEqual(frontmatter.tags, ['a', 'b']);
    assert.equal(frontmatter.domain, 'dev');
    assert.equal(body.trim(), 'Body text');
  });

  it('handles no frontmatter', () => {
    const { frontmatter, body } = parseFrontmatter('Just plain text');
    assert.deepEqual(frontmatter, {});
    assert.equal(body, 'Just plain text');
  });
});

describe('inferMetadata', () => {
  it('uses frontmatter when available', () => {
    const { domain, category } = inferMetadata('some/path.md', { domain: 'health', category: 'procedure' });
    assert.equal(domain, 'health');
    assert.equal(category, 'procedure');
  });

  it('infers from 3-Efforts/Areas/Finance path', () => {
    const { domain } = inferMetadata('3-Efforts/Areas/Finance/budget.md', {});
    assert.equal(domain, 'finance');
  });

  it('infers from 3-Efforts/Areas/Projects path', () => {
    const { domain } = inferMetadata('3-Efforts/Areas/Projects/patterns.md', {});
    assert.equal(domain, 'dev');
  });

  it('infers from 3-Efforts/Areas/Work path', () => {
    const { domain } = inferMetadata('3-Efforts/Areas/Work/review.md', {});
    assert.equal(domain, 'work');
  });

  it('infers from 2-Calendar path', () => {
    const { domain, category } = inferMetadata('2-Calendar/Daily/2026-04-01.md', {});
    assert.equal(domain, 'personal');
    assert.equal(category, 'log');
  });

  it('infers reference from 1-Atlas/Sources', () => {
    const { category } = inferMetadata('1-Atlas/Sources/book-notes.md', {});
    assert.equal(category, 'reference');
  });

  it('infers domain from 3-Efforts/Active filename', () => {
    const { domain } = inferMetadata('3-Efforts/Active/finance-tracker-app.md', {});
    assert.equal(domain, 'finance');
  });

  it('defaults 3-Efforts/Active to general when no hint', () => {
    const { domain } = inferMetadata('3-Efforts/Active/miscellaneous-project.md', {});
    assert.equal(domain, 'general');
  });

  it('defaults to general/note', () => {
    const { domain, category } = inferMetadata('Inbox/random.md', {});
    assert.equal(domain, 'general');
    assert.equal(category, 'note');
  });
});

describe('extractTags', () => {
  it('extracts from frontmatter', () => {
    assert.deepEqual(extractTags('test.md', { tags: ['Alpha', 'BETA'] }), ['alpha', 'beta']);
  });

  it('returns empty for no tags', () => {
    assert.deepEqual(extractTags('test.md', {}), []);
  });
});

describe('extractTitle', () => {
  it('uses frontmatter title', () => {
    assert.equal(extractTitle('test.md', { title: 'My Title' }, 'body'), 'My Title');
  });

  it('uses first H1', () => {
    assert.equal(extractTitle('test.md', {}, '# My Heading\nBody'), 'My Heading');
  });

  it('falls back to filename', () => {
    assert.equal(extractTitle('my-note-file.md', {}, 'no heading'), 'my note file');
  });
});

describe('buildEmbedText', () => {
  it('combines title, tags, and body', () => {
    const text = buildEmbedText('Title', ['tag1', 'tag2'], 'Body text');
    assert.equal(text, 'Title tag1 tag2 Body text');
  });

  it('skips tags if empty', () => {
    const text = buildEmbedText('Title', [], 'Body');
    assert.equal(text, 'Title Body');
  });
});

describe('splitIntoChunks', () => {
  it('splits on H2 headings', () => {
    const pad = (s: string) => s + ' ' + 'x'.repeat(120); // ensure > MIN_CHUNK_CHARS
    const body = `# Main Title\n${pad('Intro text here.')}\n\n## Section A\n${pad('Content about A is here.')}\n\n## Section B\n${pad('Content about B is here.')}`;
    const chunks = splitIntoChunks('Main Title', body);
    assert.ok(chunks.length >= 3, `Expected >= 3 chunks, got ${chunks.length}`);
    assert.equal(chunks[0].title, 'Main Title');
    assert.ok(chunks[0].body.includes('Intro text'));
    assert.equal(chunks[1].title, 'Main Title > Section A');
    assert.ok(chunks[1].body.includes('Content about A'));
    assert.equal(chunks[2].title, 'Main Title > Section B');
    assert.ok(chunks[2].body.includes('Content about B'));
  });

  it('merges short sections with previous chunk', () => {
    const body = `# Title\nIntro.\n\n## Big Section\n${'x'.repeat(200)}\n\n## Tiny\nHi`;
    const chunks = splitIntoChunks('Title', body);
    // "Tiny" (2 chars) should be merged into "Big Section"
    const tinyChunk = chunks.find(c => c.title === 'Title > Tiny');
    assert.equal(tinyChunk, undefined);
  });

  it('returns single chunk for files without headings', () => {
    const body = 'Just a simple paragraph without any headings.';
    const chunks = splitIntoChunks('Simple', body);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].title, 'Simple');
  });

  it('falls back to paragraph splitting for long files without headings', () => {
    const body = Array.from({ length: 20 }, (_, i) => `Paragraph ${i}: ${'word '.repeat(100)}`).join('\n\n');
    const chunks = splitIntoChunks('Long Doc', body);
    assert.ok(chunks.length > 1, `Expected > 1 chunks, got ${chunks.length}`);
    assert.ok(chunks[0].title.includes('Long Doc'));
  });

  it('assigns sequential chunk indices', () => {
    const pad = (s: string) => s + ' ' + 'x'.repeat(120);
    const body = `# Title\n${pad('Intro text.')}\n\n## A\n${pad('Content A.')}\n\n## B\n${pad('Content B.')}`;
    const chunks = splitIntoChunks('Title', body);
    assert.ok(chunks.length >= 3);
    for (let i = 0; i < chunks.length; i++) {
      assert.equal(chunks[i].chunkIndex, i);
    }
  });
});

describe('VaultIndexer', () => {
  let dbPath: string;
  let db: Database.Database;
  let repo: Repository;
  let vaultDir: string;
  let ollamaAvailable = false;

  beforeEach(async () => {
    dbPath = node_path.join(node_os.tmpdir(), `sb-idx-db-${Date.now()}.db`);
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

  it('indexes markdown files from vault (requires Ollama)', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    writeFile(vaultDir, '0-Inbox/quick-note.md', '# Quick Note\nSome content here');
    writeFile(vaultDir, '1-Atlas/Notes/typescript-tips.md', '---\ntags: [typescript, tips]\n---\n# TypeScript Tips\nUse generics wisely.');
    writeFile(vaultDir, '3-Efforts/Areas/Finance/budget-2026.md', '---\ntitle: Budget 2026\ncategory: reference\n---\nMonthly budget plan.');
    writeFile(vaultDir, '2-Calendar/Daily/2026-04-01.md', '# Daily Note\nWorked on the wikcall engine.');

    const indexer = new VaultIndexer({ vaultPath: vaultDir, repo, embeddings: new EmbeddingClient() });
    const result = await indexer.reindex();

    assert.equal(result.added, 4);
    assert.equal(result.errors.length, 0);

    const stats = repo.getStats();
    assert.equal(stats.totalEntries, 4);
    assert.equal(stats.totalEmbeddings, 4);

    // Check metadata inference
    const budget = repo.getEntryBySource('vault:3-Efforts/Areas/Finance/budget-2026.md');
    assert.ok(budget);
    assert.equal(budget!.domain, 'finance');
    assert.equal(budget!.category, 'reference');
    assert.equal(budget!.title, 'Budget 2026');

    const daily = repo.getEntryBySource('vault:2-Calendar/Daily/2026-04-01.md');
    assert.ok(daily);
    assert.equal(daily!.domain, 'personal');
    assert.equal(daily!.category, 'log');
  });

  it('skips excluded paths (requires Ollama)', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    writeFile(vaultDir, '0-Inbox/keep.md', '# Keep\nThis should be indexed');
    writeFile(vaultDir, '4-Archive/old.md', '# Old\nShould be skipped');
    writeFile(vaultDir, '1-Atlas/MOCs/index.md', '# MOC\nShould be skipped');
    writeFile(vaultDir, '1-Atlas/Templates/template.md', '# Template\nShould be skipped');
    writeFile(vaultDir, '.obsidian/config.json', '{}');

    const indexer = new VaultIndexer({ vaultPath: vaultDir, repo, embeddings: new EmbeddingClient() });
    const result = await indexer.reindex();

    assert.equal(result.added, 1);
    assert.equal(repo.getStats().totalEntries, 1);
  });

  it('delta reindex skips unchanged files (requires Ollama)', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    writeFile(vaultDir, 'Inbox/note.md', '# Note\nOriginal content');

    const indexer = new VaultIndexer({ vaultPath: vaultDir, repo, embeddings: new EmbeddingClient() });

    const first = await indexer.reindex();
    assert.equal(first.added, 1);

    const second = await indexer.reindex();
    assert.equal(second.added, 0);
    assert.equal(second.skipped, 1);

    // Modify the file — chunking deletes old entries and re-creates
    writeFile(vaultDir, 'Inbox/note.md', '# Note\nUpdated content');
    const third = await indexer.reindex();
    assert.equal(third.added, 1);
    assert.equal(third.skipped, 0);
  });

  it('chunks files with H2 headings into multiple entries (requires Ollama)', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    writeFile(vaultDir, '3-Efforts/Areas/Finance/investment-guide.md', `---
tags: [finance, investing, guide]
domain: finance
category: reference
---
# Personal Investment Guide

This is my reference for investment decisions.

## Retirement Accounts

Max out 401k first because of employer match. 2026 limit is $23,500.
After 401k, contribute to Roth IRA if income allows.

## Taxable Brokerage

After maxing tax-advantaged accounts, invest in a taxable brokerage.
Use broad market index funds like VTI or VXUS for international diversification.

## Bond Allocation

Current strategy is age minus 20 in bonds. At 30, that means 10% bonds.
Using BND for broad bond exposure.

## Rebalancing Strategy

Rebalance once per year in January. Use new contributions to rebalance
rather than selling to avoid triggering capital gains.
`);

    const indexer = new VaultIndexer({ vaultPath: vaultDir, repo, embeddings: new EmbeddingClient() });
    const result = await indexer.reindex();

    assert.equal(result.added, 1);
    // Should create 5 entries: intro + 4 H2 sections
    const stats = repo.getStats();
    assert.ok(stats.totalEntries >= 3, `Expected >= 3 entries for chunked file, got ${stats.totalEntries}`);

    // Check chunk 0 is the parent source
    const parent = repo.getEntryBySource('vault:3-Efforts/Areas/Finance/investment-guide.md');
    assert.ok(parent);
    assert.equal(parent!.chunk_index, 0);
    assert.equal(parent!.domain, 'finance');
    assert.deepEqual(parent!.tags, ['finance', 'guide', 'investing']);
  });

  it('removes entries for deleted files (requires Ollama)', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    writeFile(vaultDir, 'Inbox/a.md', '# A\nContent A');
    writeFile(vaultDir, 'Inbox/b.md', '# B\nContent B');

    const indexer = new VaultIndexer({ vaultPath: vaultDir, repo, embeddings: new EmbeddingClient() });
    await indexer.reindex();
    assert.equal(repo.getStats().totalEntries, 2);

    // Delete one file
    node_fs.unlinkSync(node_path.join(vaultDir, 'Inbox/b.md'));
    const result = await indexer.reindex();
    assert.equal(result.deleted, 1);
    assert.equal(repo.getStats().totalEntries, 1);
  });
});
