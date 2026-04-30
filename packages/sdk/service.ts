import { createDatabase, runMigrations, Repository, PlanRepository } from '../core/index.js';
import { EmbeddingClient } from '../embeddings/index.js';
import type { Entry, SearchOptions, SearchResult, AddEntryInput, UpdateEntryInput, FindConnectionsOptions, ConnectionResult, ConnectionType } from '../shared/types.js';
import { SearchOptionsSchema, AddEntrySchema, UpdateEntrySchema } from '../shared/validation.js';
import { ValidationError } from '../shared/errors.js';
import { DEFAULT_SQLITE_PATH } from '../shared/constants.js';
import type Database from 'better-sqlite3';

export interface TotalWikcallOptions {
  dbPath?: string;
  ollamaHost?: string;
  ollamaModel?: string;
}

export class TotalWikcall {
  private db: Database.Database;
  private repo: Repository;
  private planRepo: PlanRepository;
  private embeddings: EmbeddingClient;

  constructor(options: TotalWikcallOptions = {}) {
    const dbPath = options.dbPath ?? process.env['SQLITE_PATH'] ?? DEFAULT_SQLITE_PATH;
    this.db = createDatabase(dbPath);
    runMigrations(this.db);
    this.repo = new Repository(this.db);
    this.planRepo = new PlanRepository(this.db);
    this.embeddings = new EmbeddingClient({
      host: options.ollamaHost,
      model: options.ollamaModel,
    });
  }

  async search(options: SearchOptions): Promise<SearchResult[]> {
    const parsed = SearchOptionsSchema.safeParse(options);
    if (!parsed.success) throw new ValidationError(parsed.error.message);

    const embedding = await this.embeddings.embed(parsed.data.query);
    return this.repo.searchByVector(embedding, {
      domain: parsed.data.domain,
      category: parsed.data.category,
      tags: parsed.data.tags,
      limit: parsed.data.limit,
      threshold: parsed.data.threshold,
    });
  }

  async add(input: AddEntryInput): Promise<Entry> {
    const parsed = AddEntrySchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.message);

    const embedding = await this.embeddings.embed(`${parsed.data.title} ${parsed.data.content}`);
    return this.repo.createEntry({
      ...parsed.data,
      embedding,
    });
  }

  async update(input: UpdateEntryInput): Promise<Entry | null> {
    const parsed = UpdateEntrySchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.message);

    const { id, ...updates } = parsed.data;
    let embedding: Float32Array | undefined;

    if (updates.content || updates.title) {
      const existing = this.repo.getEntry(id);
      if (!existing) return null;
      const title = updates.title ?? existing.title;
      const content = updates.content ?? existing.content;
      embedding = await this.embeddings.embed(`${title} ${content}`);
    }

    return this.repo.updateEntry(id, { ...updates, embedding });
  }

  delete(id: string): boolean {
    return this.repo.deleteEntry(id);
  }

  getEntry(id: string): Entry | null {
    return this.repo.getEntry(id);
  }

  listTags(): string[] {
    return this.repo.listTags();
  }

  listDomains(): Array<{ domain: string; count: number }> {
    return this.repo.listDomains();
  }

  getStats(): { totalEntries: number; totalEmbeddings: number; domains: Array<{ domain: string; count: number }> } {
    return this.repo.getStats();
  }

  async healthCheck(): Promise<{ db: boolean; ollama: { ok: boolean; error?: string } }> {
    let dbOk = false;
    try {
      this.db.prepare('SELECT 1').get();
      dbOk = true;
    } catch {}

    const ollama = await this.embeddings.healthCheck();
    return { db: dbOk, ollama };
  }

  async findConnections(options: FindConnectionsOptions): Promise<ConnectionResult[]> {
    if (!options.noteId && !options.query) {
      throw new ValidationError('At least one of noteId or query is required');
    }

    const limit = options.limit ?? 5;
    const threshold = options.threshold ?? 0.5;
    const excludeSameSource = options.excludeSameSource ?? true;

    // Get the embedding to search with
    let embedding: Float32Array;
    let sourceEntry: Entry | null = null;

    if (options.noteId) {
      sourceEntry = this.repo.getEntry(options.noteId);
      if (!sourceEntry) throw new ValidationError(`Entry ${options.noteId} not found`);
      const stored = this.repo.getEmbedding(options.noteId);
      if (!stored) throw new ValidationError(`No embedding found for entry ${options.noteId}`);
      embedding = stored;
    } else {
      embedding = await this.embeddings.embed(options.query!);
    }

    // Over-fetch to allow for filtering
    const raw = this.repo.searchByVector(embedding, { limit: limit * 5, threshold });

    const results: ConnectionResult[] = [];
    for (const r of raw) {
      // Skip the source entry itself
      if (sourceEntry && r.entry.id === sourceEntry.id) continue;

      // Skip chunks from the same file
      if (excludeSameSource && sourceEntry?.parent_source && r.entry.parent_source === sourceEntry.parent_source) continue;

      // Classify connection type
      const connectionType = classifyConnection(sourceEntry, r.entry);

      results.push({ entry: r.entry, similarity: r.similarity, connectionType });
      if (results.length >= limit) break;
    }

    return results;
  }

  async generateConnectionsReport(): Promise<{ connections: Array<{ entryA: Entry; entryB: Entry; similarity: number; connectionType: ConnectionType }>; skipped: boolean }> {
    const entries = this.repo.getAllEntries();
    if (entries.length < 10) {
      return { connections: [], skipped: true };
    }

    // For each entry, find top 3 similar entries (excluding same-source chunks)
    const pairKey = (a: string, b: string) => [a, b].sort().join('|');
    const seen = new Map<string, { entryA: Entry; entryB: Entry; similarity: number; connectionType: ConnectionType }>();

    // Filter out connections report entries to avoid self-referential noise
    const filteredEntries = entries.filter(e => !e.source.includes('connections-report'));

    // Deduplicate at file level: track best similarity per file pair
    const fileKey = (e: Entry) => e.parent_source ?? e.source;
    const filePairKey = (a: Entry, b: Entry) => [fileKey(a), fileKey(b)].sort().join('|');
    const bestByFilePair = new Map<string, { entryA: Entry; entryB: Entry; similarity: number; connectionType: ConnectionType }>();

    for (const entry of filteredEntries) {
      const embedding = this.repo.getEmbedding(entry.id);
      if (!embedding) continue;

      const similar = this.repo.searchByVector(embedding, { limit: 10, threshold: 0.5 });

      let count = 0;
      for (const r of similar) {
        if (r.entry.id === entry.id) continue;
        if (r.entry.parent_source && entry.parent_source && r.entry.parent_source === entry.parent_source) continue;
        if (r.entry.source.includes('connections-report')) continue;

        const key = pairKey(entry.id, r.entry.id);
        if (seen.has(key)) continue;

        seen.set(key, {
          entryA: entry,
          entryB: r.entry,
          similarity: r.similarity,
          connectionType: classifyConnection(entry, r.entry),
        });

        // Track best pair per file combination
        const fpKey = filePairKey(entry, r.entry);
        const existing = bestByFilePair.get(fpKey);
        if (!existing || r.similarity > existing.similarity) {
          bestByFilePair.set(fpKey, {
            entryA: entry,
            entryB: r.entry,
            similarity: r.similarity,
            connectionType: classifyConnection(entry, r.entry),
          });
        }

        count++;
        if (count >= 3) break;
      }
    }

    const connections = [...bestByFilePair.values()].sort((a, b) => b.similarity - a.similarity);
    return { connections, skipped: false };
  }

  getRepository(): Repository {
    return this.repo;
  }

  getPlanRepository(): PlanRepository {
    return this.planRepo;
  }

  getEmbeddingClient(): EmbeddingClient {
    return this.embeddings;
  }

  close(): void {
    this.db.close();
  }
}

function classifyConnection(source: Entry | null, target: Entry): ConnectionType {
  if (source) {
    const sharedTags = source.tags.some(t => target.tags.includes(t));
    if (sharedTags) return 'same-tags';
    if (source.domain === target.domain) return 'same-domain';
    return 'cross-domain';
  }
  // No source entry (query-based) — classify based on domain diversity
  return 'cross-domain';
}
