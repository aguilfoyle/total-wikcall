import node_fs from 'node:fs';
import node_path from 'node:path';
import matter from 'gray-matter';
import type { Repository } from '../core/repository.js';
import type { EmbeddingClient } from '../embeddings/client.js';
import type { Domain, Category, Entry } from '../shared/types.js';
import { contentHash, parseFrontmatter, extractTags, buildEmbedText, splitIntoChunks } from './indexer.js';

export interface WriteNoteInput {
  title: string;
  content: string;
  domain: Domain;
  category?: Category;
  tags?: string[];
  folder?: string;
}

export interface UpdateNoteInput {
  path: string;
  content?: string;
  appendContent?: string;
  tags?: string[];
  addTags?: string[];
}

export interface WriteNoteResult {
  path: string;
  indexed: boolean;
  entry: Entry;
}

export interface VaultWriterOptions {
  vaultPath: string;
  repo: Repository;
  embeddings: EmbeddingClient;
}

export class VaultWriter {
  private vaultPath: string;
  private repo: Repository;
  private embeddings: EmbeddingClient;

  constructor(options: VaultWriterOptions) {
    this.vaultPath = options.vaultPath;
    this.repo = options.repo;
    this.embeddings = options.embeddings;
  }

  async writeNote(input: WriteNoteInput): Promise<WriteNoteResult> {
    const category = input.category ?? 'note';
    const tags = input.tags ?? [];
    const folder = input.folder ?? getAutoPlacement(input.domain, category);
    const filename = sanitizeFilename(input.title);
    const relativePath = node_path.join(folder, filename);
    const absolutePath = node_path.join(this.vaultPath, relativePath);

    // Ensure directory exists
    node_fs.mkdirSync(node_path.dirname(absolutePath), { recursive: true });

    // Check if file already exists (update case)
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, '');
    let created = now;
    let updated: string | undefined;
    if (node_fs.existsSync(absolutePath)) {
      const existing = node_fs.readFileSync(absolutePath, 'utf-8');
      const parsed = parseFrontmatter(existing);
      if (typeof parsed.frontmatter.created === 'string') {
        created = parsed.frontmatter.created;
      }
      updated = now;
    }

    // Build frontmatter — property order: tags, created, updated, domain, category, source
    const frontmatterData: Record<string, unknown> = { tags, created };
    if (updated) frontmatterData.updated = updated;
    frontmatterData.domain = input.domain;
    frontmatterData.category = category;
    frontmatterData.source = 'agent:claude-code';

    // Build file content
    const fileContent = matter.stringify(`\n# ${input.title}\n\n${input.content}\n`, frontmatterData);

    node_fs.writeFileSync(absolutePath, fileContent, 'utf-8');

    // Index into database
    const entry = await this.indexFile(relativePath, fileContent);

    return { path: relativePath, indexed: true, entry };
  }

  async updateNote(input: UpdateNoteInput): Promise<WriteNoteResult> {
    const absolutePath = node_path.join(this.vaultPath, input.path);

    if (!node_fs.existsSync(absolutePath)) {
      throw new Error(`File not found: ${input.path}`);
    }

    // Always read from disk — never rely on DB cache for current state
    const existing = node_fs.readFileSync(absolutePath, 'utf-8');
    const parsed = parseFrontmatter(existing);

    // Update tags (from disk, not DB)
    let tags = extractTags(input.path, parsed.frontmatter);
    if (input.tags) {
      tags = input.tags.map(t => t.toLowerCase()).sort();
    }
    if (input.addTags) {
      const tagSet = new Set(tags);
      for (const t of input.addTags) tagSet.add(t.toLowerCase());
      tags = [...tagSet].sort();
    }

    // Update content
    let body = parsed.body;
    if (input.content !== undefined) {
      // Find the H1 heading and preserve it, replace the rest
      const h1Match = body.match(/^(#\s+.+\n)/m);
      const heading = h1Match ? h1Match[1] : '';
      body = heading + '\n' + input.content + '\n';
    }
    if (input.appendContent) {
      body = body.trimEnd() + '\n\n' + input.appendContent + '\n';
    }

    // Rebuild frontmatter — property order: tags, created, updated, domain, category, source
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, '');
    const fm = parsed.frontmatter;
    const fmData: Record<string, unknown> = { tags };
    if (fm.created) fmData.created = fm.created;
    fmData.updated = now;
    if (fm.domain) fmData.domain = fm.domain;
    if (fm.category) fmData.category = fm.category;
    if (fm.source) fmData.source = fm.source;
    const fileContent = matter.stringify('\n' + body, fmData);

    node_fs.writeFileSync(absolutePath, fileContent, 'utf-8');

    const entry = await this.indexFile(input.path, fileContent);

    return { path: input.path, indexed: true, entry };
  }

  private async indexFile(relativePath: string, fileContent: string): Promise<Entry> {
    const parentSource = `vault:${relativePath}`;
    const hash = contentHash(fileContent);
    const parsed = parseFrontmatter(fileContent);
    const domain = (parsed.frontmatter.domain as Domain) ?? 'general';
    const category = (parsed.frontmatter.category as Category) ?? 'note';
    const tags = extractTags(relativePath, parsed.frontmatter);

    // Extract title from H1
    const h1Match = parsed.body.match(/^#\s+(.+)$/m);
    const title = h1Match ? h1Match[1].trim() : node_path.basename(relativePath, '.md').replace(/-/g, ' ');

    // Delete all existing chunks before re-indexing
    this.repo.deleteByParentSource(parentSource);
    const existing = this.repo.getEntryBySource(parentSource);
    if (existing) this.repo.deleteEntry(existing.id);

    const chunks = splitIntoChunks(title, parsed.body);
    let firstEntry: Entry | null = null;

    for (const chunk of chunks) {
      const embedText = buildEmbedText(chunk.title, tags, chunk.body);
      const embedding = await this.embeddings.embed(embedText);

      const entry = this.repo.createEntry({
        title: chunk.title,
        content: chunk.chunkIndex === 0 ? fileContent : chunk.body,
        tags,
        domain,
        category,
        source: chunk.chunkIndex === 0 ? parentSource : `${parentSource}#chunk-${chunk.chunkIndex}`,
        source_hash: chunk.chunkIndex === 0 ? hash : undefined,
        chunk_index: chunk.chunkIndex,
        parent_source: parentSource,
        embedding,
      });

      if (chunk.chunkIndex === 0) firstEntry = entry;
    }

    return firstEntry!;
  }
}

export function getAutoPlacement(domain: Domain, category: Category): string {
  // Domain-specific placements
  if (domain === 'finance') return '3-Efforts/Areas/Finance';
  if (domain === 'health') return '3-Efforts/Areas/Health';
  if (domain === 'dev') return '3-Efforts/Areas/Projects';
  if (domain === 'work') return '3-Efforts/Areas/Work';
  if (domain === 'learning') return '3-Efforts/Areas/Learning';
  if (domain === 'personal') return '2-Calendar/Daily';

  // Category-specific placements for general domain
  if (category === 'decision') return '1-Atlas/Notes';
  if (category === 'procedure') return '1-Atlas/Sources';
  if (category === 'reference') return '1-Atlas/Sources';
  if (category === 'insight') return '1-Atlas/Notes';
  if (category === 'log') return '2-Calendar/Daily';

  return '1-Atlas/Notes';
}

export function sanitizeFilename(title: string): string {
  // Strip .md extension from input to avoid double extension
  let input = title;
  if (input.toLowerCase().endsWith('.md')) {
    input = input.slice(0, -3);
  }

  let name = input
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  // Truncate at 60 chars on word boundary
  if (name.length > 60) {
    name = name.slice(0, 60);
    const lastHyphen = name.lastIndexOf('-');
    if (lastHyphen > 40) name = name.slice(0, lastHyphen);
  }

  return name + '.md';
}
