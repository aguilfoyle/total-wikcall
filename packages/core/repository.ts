import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type { Entry, Domain, Category, SearchResult } from '../shared/types.js';
import { EMBEDDING_DIMENSIONS, DEFAULT_SEARCH_LIMIT, DEFAULT_SEARCH_THRESHOLD } from '../shared/constants.js';

export class Repository {
  constructor(private db: Database.Database) {}

  createEntry(input: {
    title: string;
    content: string;
    tags?: string[];
    domain?: Domain;
    category?: Category;
    source?: string;
    source_hash?: string;
    chunk_index?: number;
    parent_source?: string;
    embedding?: Float32Array;
  }): Entry {
    const id = randomUUID();
    const now = new Date().toISOString();
    const tags = JSON.stringify(input.tags ?? []);
    const domain = input.domain ?? 'general';
    const category = input.category ?? 'note';
    const source = input.source ?? 'manual';

    this.db.prepare(`
      INSERT INTO entries (id, title, content, tags, domain, category, source, source_hash, confidence, version, chunk_index, parent_source, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1.0, 1, ?, ?, ?, ?)
    `).run(id, input.title, input.content, tags, domain, category, source, input.source_hash ?? null, input.chunk_index ?? 0, input.parent_source ?? null, now, now);

    if (input.embedding) {
      this.insertEmbedding(id, input.embedding);
    }

    this.logOperation('write');
    return this.getEntry(id)!;
  }

  getEntry(id: string): Entry | null {
    const row = this.db.prepare(`SELECT * FROM entries WHERE id = ?`).get(id) as RawEntry | undefined;
    if (!row) return null;
    this.logOperation('read');
    return deserializeEntry(row);
  }

  getEntryBySource(source: string): Entry | null {
    const row = this.db.prepare(`SELECT * FROM entries WHERE source = ?`).get(source) as RawEntry | undefined;
    if (!row) return null;
    return deserializeEntry(row);
  }

  updateEntry(id: string, input: {
    title?: string;
    content?: string;
    tags?: string[];
    domain?: Domain;
    category?: Category;
    confidence?: number;
    source_hash?: string;
    embedding?: Float32Array;
  }): Entry | null {
    const existing = this.getEntry(id);
    if (!existing) return null;

    const now = new Date().toISOString();
    const sets: string[] = ['updated_at = ?', 'version = version + 1'];
    const values: unknown[] = [now];

    if (input.title !== undefined) { sets.push('title = ?'); values.push(input.title); }
    if (input.content !== undefined) { sets.push('content = ?'); values.push(input.content); }
    if (input.tags !== undefined) { sets.push('tags = ?'); values.push(JSON.stringify(input.tags)); }
    if (input.domain !== undefined) { sets.push('domain = ?'); values.push(input.domain); }
    if (input.category !== undefined) { sets.push('category = ?'); values.push(input.category); }
    if (input.confidence !== undefined) { sets.push('confidence = ?'); values.push(input.confidence); }
    if (input.source_hash !== undefined) { sets.push('source_hash = ?'); values.push(input.source_hash); }

    values.push(id);
    this.db.prepare(`UPDATE entries SET ${sets.join(', ')} WHERE id = ?`).run(...values);

    if (input.embedding) {
      this.deleteEmbedding(id);
      this.insertEmbedding(id, input.embedding);
    }

    this.logOperation('write');
    return this.getEntry(id);
  }

  deleteEntry(id: string): boolean {
    const result = this.db.prepare(`DELETE FROM entries WHERE id = ?`).run(id);
    if (result.changes > 0) {
      this.deleteEmbedding(id);
      this.logOperation('write');
      return true;
    }
    return false;
  }

  deleteBySource(source: string): boolean {
    const entry = this.getEntryBySource(source);
    if (!entry) return false;
    return this.deleteEntry(entry.id);
  }

  getChunkCount(parentSource: string): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) as c FROM entries WHERE parent_source = ? AND chunk_index > 0`
    ).get(parentSource) as { c: number };
    return row.c;
  }

  deleteByParentSource(parentSource: string): number {
    const rows = this.db.prepare(`SELECT id FROM entries WHERE parent_source = ?`).all(parentSource) as Array<{ id: string }>;
    for (const row of rows) {
      this.deleteEmbedding(row.id);
    }
    const result = this.db.prepare(`DELETE FROM entries WHERE parent_source = ?`).run(parentSource);
    if (result.changes > 0) this.logOperation('write');
    return result.changes;
  }

  searchByVector(
    embedding: Float32Array,
    options: {
      domain?: Domain;
      category?: Category;
      tags?: string[];
      limit?: number;
      threshold?: number;
    } = {}
  ): SearchResult[] {
    const limit = options.limit ?? DEFAULT_SEARCH_LIMIT;
    const threshold = options.threshold ?? DEFAULT_SEARCH_THRESHOLD;

    // KNN search via sqlite-vec
    const vecResults = this.db.prepare(`
      SELECT id, distance
      FROM entry_embeddings
      WHERE embedding MATCH ?
      ORDER BY distance
      LIMIT ?
    `).all(
      Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength),
      limit * 3 // over-fetch to allow for post-filtering
    ) as Array<{ id: string; distance: number }>;

    const results: SearchResult[] = [];

    for (const row of vecResults) {
      // cosine distance to similarity: similarity = 1 - distance
      const similarity = 1 - row.distance;
      if (similarity < threshold) continue;

      const entry = this.getEntry(row.id);
      if (!entry) continue;

      // Apply filters
      if (options.domain && entry.domain !== options.domain) continue;
      if (options.category && entry.category !== options.category) continue;
      if (options.tags && options.tags.length > 0) {
        const hasTag = options.tags.some(t => entry.tags.includes(t));
        if (!hasTag) continue;
      }

      results.push({ entry, similarity });
      if (results.length >= limit) break;
    }

    this.logOperation('read');
    return results.sort((a, b) => b.similarity - a.similarity);
  }

  listTags(): string[] {
    const rows = this.db.prepare(`SELECT DISTINCT tags FROM entries`).all() as Array<{ tags: string }>;
    const tagSet = new Set<string>();
    for (const row of rows) {
      const tags = JSON.parse(row.tags) as string[];
      for (const tag of tags) tagSet.add(tag);
    }
    return [...tagSet].sort();
  }

  listDomains(): Array<{ domain: string; count: number }> {
    return this.db.prepare(
      `SELECT domain, COUNT(*) as count FROM entries GROUP BY domain ORDER BY count DESC`
    ).all() as Array<{ domain: string; count: number }>;
  }

  getStats(): { totalEntries: number; totalEmbeddings: number; domains: Array<{ domain: string; count: number }> } {
    const totalEntries = (this.db.prepare(`SELECT COUNT(*) as c FROM entries`).get() as { c: number }).c;
    const totalEmbeddings = (this.db.prepare(`SELECT COUNT(*) as c FROM entry_embeddings`).get() as { c: number }).c;
    const domains = this.listDomains();
    return { totalEntries, totalEmbeddings, domains };
  }

  getAllEntries(): Entry[] {
    const rows = this.db.prepare(`SELECT * FROM entries`).all() as RawEntry[];
    return rows.map(deserializeEntry);
  }

  getAllSourcePaths(): string[] {
    return (this.db.prepare(
      `SELECT source FROM entries WHERE source LIKE 'vault:%'`
    ).all() as Array<{ source: string }>).map(r => r.source);
  }

  getEmbedding(id: string): Float32Array | null {
    const row = this.db.prepare(`SELECT embedding FROM entry_embeddings WHERE id = ?`).get(id) as { embedding: Buffer } | undefined;
    if (!row) return null;
    return new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 4);
  }

  private insertEmbedding(id: string, embedding: Float32Array): void {
    this.db.prepare(`INSERT INTO entry_embeddings (id, embedding) VALUES (?, ?)`).run(
      id,
      Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength)
    );
  }

  private deleteEmbedding(id: string): void {
    this.db.prepare(`DELETE FROM entry_embeddings WHERE id = ?`).run(id);
  }

  private logOperation(operation: 'read' | 'write' | 'index'): void {
    this.db.prepare(`INSERT INTO operations_log (operation, created_at) VALUES (?, ?)`).run(
      operation, new Date().toISOString()
    );
  }
}

interface RawEntry {
  id: string;
  title: string;
  content: string;
  tags: string;
  domain: string;
  category: string;
  scope: string;
  source: string;
  source_hash: string | null;
  confidence: number;
  version: number;
  chunk_index: number;
  parent_source: string | null;
  created_at: string;
  updated_at: string;
}

function deserializeEntry(row: RawEntry): Entry {
  return {
    ...row,
    tags: JSON.parse(row.tags) as string[],
    domain: row.domain as Domain,
    category: row.category as Category,
  };
}
