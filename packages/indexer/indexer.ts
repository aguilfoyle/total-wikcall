import node_fs from 'node:fs';
import node_path from 'node:path';
import node_crypto from 'node:crypto';
import fg from 'fast-glob';
import matter from 'gray-matter';
import type { Repository } from '../core/repository.js';
import type { EmbeddingClient } from '../embeddings/client.js';
import type { Domain, Category } from '../shared/types.js';
import { EXCLUDED_PATHS, DOMAINS, CATEGORIES } from '../shared/constants.js';

export interface IndexResult {
  added: number;
  updated: number;
  deleted: number;
  skipped: number;
  errors: Array<{ file: string; error: string }>;
}

export interface IndexerOptions {
  vaultPath: string;
  repo: Repository;
  embeddings: EmbeddingClient;
}

export class VaultIndexer {
  private vaultPath: string;
  private repo: Repository;
  private embeddings: EmbeddingClient;

  constructor(options: IndexerOptions) {
    this.vaultPath = options.vaultPath;
    this.repo = options.repo;
    this.embeddings = options.embeddings;
  }

  async reindex(): Promise<IndexResult> {
    const result: IndexResult = { added: 0, updated: 0, deleted: 0, skipped: 0, errors: [] };

    const files = await this.walkVault();
    const processedSources = new Set<string>();

    for (const filePath of files) {
      const relativePath = node_path.relative(this.vaultPath, filePath);
      const parentSource = `vault:${relativePath}`;
      processedSources.add(parentSource);

      try {
        const content = node_fs.readFileSync(filePath, 'utf-8');
        const hash = contentHash(content);

        // Check if unchanged: hash matches AND chunking was applied (chunk count matches)
        const existing = this.repo.getEntryBySource(parentSource);
        if (existing && existing.source_hash === hash) {
          const dbChunks = this.repo.getChunkCount(parentSource) + 1;
          const parsed_ = parseFrontmatter(content);
          const title_ = extractTitle(relativePath, parsed_.frontmatter, parsed_.body);
          const expectedChunks = splitIntoChunks(title_, parsed_.body).length;
          if (dbChunks === expectedChunks) {
            result.skipped++;
            continue;
          }
        }

        const parsed = parseFrontmatter(content);
        const { domain, category } = inferMetadata(relativePath, parsed.frontmatter);
        const tags = extractTags(relativePath, parsed.frontmatter);
        const title = extractTitle(relativePath, parsed.frontmatter, parsed.body);

        // Delete all existing chunks for this file before re-chunking
        this.repo.deleteByParentSource(parentSource);
        if (existing) this.repo.deleteBySource(parentSource);

        const chunks = splitIntoChunks(title, parsed.body);

        for (const chunk of chunks) {
          const embedText = buildEmbedText(chunk.title, tags, chunk.body);
          const embedding = await this.embeddings.embed(embedText);

          this.repo.createEntry({
            title: chunk.title,
            content: chunk.chunkIndex === 0 ? content : chunk.body,
            tags,
            domain,
            category,
            source: chunk.chunkIndex === 0 ? parentSource : `${parentSource}#chunk-${chunk.chunkIndex}`,
            source_hash: chunk.chunkIndex === 0 ? hash : undefined,
            chunk_index: chunk.chunkIndex,
            parent_source: parentSource,
            embedding,
          });
        }

        result.added++;
      } catch (err) {
        result.errors.push({ file: relativePath, error: String(err) });
      }
    }

    // Remove entries for files that no longer exist
    const existingSources = this.repo.getAllSourcePaths();
    const seen = new Set<string>();
    for (const source of existingSources) {
      // Normalize chunk sources to parent
      const parent = source.replace(/#chunk-\d+$/, '');
      if (seen.has(parent)) continue;
      seen.add(parent);
      if (!processedSources.has(parent)) {
        this.repo.deleteByParentSource(parent);
        this.repo.deleteBySource(parent);
        result.deleted++;
      }
    }

    return result;
  }

  private async walkVault(): Promise<string[]> {
    const ignorePatterns = [
      ...EXCLUDED_PATHS.map(p => p.endsWith('.md') ? `**/${p}` : `**/${p}/**`),
      '**/CLAUDE.md',
    ];
    return fg.glob('**/*.md', {
      cwd: this.vaultPath,
      absolute: true,
      ignore: ignorePatterns,
      dot: false,
    });
  }
}

export function contentHash(content: string): string {
  return node_crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
}

export function parseFrontmatter(content: string): { frontmatter: Record<string, unknown>; body: string } {
  try {
    const { data, content: body } = matter(content);
    return { frontmatter: data as Record<string, unknown>, body };
  } catch {
    return { frontmatter: {}, body: content };
  }
}

export function inferMetadata(
  relativePath: string,
  frontmatter: Record<string, unknown>
): { domain: Domain; category: Category } {
  let domain: Domain = 'general';
  let category: Category = 'note';

  // Use frontmatter if provided
  if (typeof frontmatter.domain === 'string' && (DOMAINS as readonly string[]).includes(frontmatter.domain)) {
    domain = frontmatter.domain as Domain;
  }
  if (typeof frontmatter.category === 'string' && (CATEGORIES as readonly string[]).includes(frontmatter.category)) {
    category = frontmatter.category as Category;
  }

  // Infer from path if not in frontmatter
  const parts = relativePath.split('/');

  if (typeof frontmatter.domain !== 'string') {
    if (relativePath.startsWith('3-Efforts/Areas/Finance')) domain = 'finance';
    else if (relativePath.startsWith('3-Efforts/Areas/Health')) domain = 'health';
    else if (relativePath.startsWith('3-Efforts/Areas/Projects')) domain = 'dev';
    else if (relativePath.startsWith('3-Efforts/Areas/Work')) domain = 'work';
    else if (relativePath.startsWith('3-Efforts/Areas/Learning')) domain = 'learning';
    else if (relativePath.startsWith('3-Efforts/Active/')) domain = inferDomainFromFilename(relativePath);
    else if (relativePath.startsWith('2-Calendar/')) domain = 'personal';
  }

  if (typeof frontmatter.category !== 'string') {
    if (relativePath.startsWith('1-Atlas/Sources')) category = 'reference';
    else if (relativePath.startsWith('1-Atlas/Notes')) category = 'note';
    else if (relativePath.startsWith('2-Calendar/')) category = 'log';
  }

  return { domain, category };
}

function inferDomainFromFilename(relativePath: string): Domain {
  const lower = relativePath.toLowerCase();
  if (lower.includes('finance') || lower.includes('budget') || lower.includes('tax')) return 'finance';
  if (lower.includes('health') || lower.includes('fitness') || lower.includes('medical')) return 'health';
  if (lower.includes('dev') || lower.includes('code') || lower.includes('engineering')) return 'dev';
  if (lower.includes('work') || lower.includes('meeting') || lower.includes('review')) return 'work';
  if (lower.includes('learn') || lower.includes('course') || lower.includes('study')) return 'learning';
  return 'general';
}

export function extractTags(relativePath: string, frontmatter: Record<string, unknown>): string[] {
  const tags = new Set<string>();

  // From frontmatter
  if (Array.isArray(frontmatter.tags)) {
    for (const tag of frontmatter.tags) {
      if (typeof tag === 'string') tags.add(tag.toLowerCase());
    }
  }

  return [...tags].sort();
}

export function extractTitle(
  relativePath: string,
  frontmatter: Record<string, unknown>,
  body: string
): string {
  // From frontmatter
  if (typeof frontmatter.title === 'string' && frontmatter.title.trim()) {
    return frontmatter.title.trim();
  }

  // From first H1 in body
  const h1Match = body.match(/^#\s+(.+)$/m);
  if (h1Match) return h1Match[1].trim();

  // From filename
  const basename = node_path.basename(relativePath, '.md');
  return basename.replace(/-/g, ' ');
}

export function buildEmbedText(title: string, tags: string[], body: string): string {
  const parts = [title];
  if (tags.length > 0) parts.push(tags.join(' '));
  parts.push(body);
  return parts.join(' ');
}

export interface Chunk {
  title: string;
  body: string;
  chunkIndex: number;
}

const MIN_CHUNK_CHARS = 100;
const PARAGRAPH_SPLIT_SIZE = 1500;

export function splitIntoChunks(mainTitle: string, body: string): Chunk[] {
  // Split on H1 or H2 headings
  const headingRegex = /^(#{1,2})\s+(.+)$/gm;
  const sections: Array<{ heading: string | null; level: number; start: number }> = [];
  let match: RegExpExecArray | null;

  while ((match = headingRegex.exec(body)) !== null) {
    sections.push({ heading: match[2].trim(), level: match[1].length, start: match.index });
  }

  // No headings — fall back to paragraph splitting
  if (sections.length === 0) {
    return splitByParagraphs(mainTitle, body);
  }

  const rawChunks: Array<{ title: string; body: string }> = [];

  // Content before the first heading (intro)
  const introText = body.slice(0, sections[0].start).trim();
  if (introText.length > 0) {
    rawChunks.push({ title: mainTitle, body: introText });
  }

  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    const nextStart = i + 1 < sections.length ? sections[i + 1].start : body.length;
    // Content after the heading line itself
    const headingLineEnd = body.indexOf('\n', section.start);
    const sectionBody = body.slice(headingLineEnd === -1 ? section.start : headingLineEnd + 1, nextStart).trim();

    const chunkTitle = section.level === 1 ? section.heading! : `${mainTitle} > ${section.heading}`;
    rawChunks.push({ title: chunkTitle, body: sectionBody });
  }

  // Merge short chunks with previous
  const merged: Array<{ title: string; body: string }> = [];
  for (const chunk of rawChunks) {
    if (chunk.body.length < MIN_CHUNK_CHARS && merged.length > 0) {
      merged[merged.length - 1].body += '\n\n' + chunk.body;
    } else {
      merged.push(chunk);
    }
  }

  // If merging collapsed everything into nothing, return whole body as one chunk
  if (merged.length === 0) {
    return [{ title: mainTitle, body: body.trim(), chunkIndex: 0 }];
  }

  return merged.map((c, i) => ({ title: c.title, body: c.body, chunkIndex: i }));
}

function splitByParagraphs(title: string, body: string): Chunk[] {
  const trimmed = body.trim();
  if (trimmed.length <= PARAGRAPH_SPLIT_SIZE) {
    return [{ title, body: trimmed, chunkIndex: 0 }];
  }

  const paragraphs = trimmed.split(/\n\n+/);
  const chunks: Chunk[] = [];
  let current = '';
  let index = 0;

  for (const para of paragraphs) {
    if (current.length + para.length > PARAGRAPH_SPLIT_SIZE && current.length > 0) {
      chunks.push({ title: `${title} (part ${index + 1})`, body: current.trim(), chunkIndex: index });
      index++;
      current = '';
    }
    current += (current ? '\n\n' : '') + para;
  }
  if (current.trim().length > 0) {
    chunks.push({ title: `${title} (part ${index + 1})`, body: current.trim(), chunkIndex: index });
  }

  return chunks;
}
