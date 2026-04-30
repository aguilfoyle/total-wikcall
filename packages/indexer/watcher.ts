import chokidar, { type FSWatcher } from 'chokidar';
import node_fs from 'node:fs';
import node_path from 'node:path';
import type { Repository } from '../core/repository.js';
import type { PlanRepository } from '../core/plan-repository.js';
import type { EmbeddingClient } from '../embeddings/client.js';
import { EXCLUDED_PATHS } from '../shared/constants.js';
import type { PlanStatus } from '../shared/types.js';
import {
  contentHash,
  parseFrontmatter,
  inferMetadata,
  extractTags,
  extractTitle,
  buildEmbedText,
  splitIntoChunks,
} from './indexer.js';

const DEBOUNCE_MS = 2000;
const LOG_MAX_BYTES = 1_000_000; // 1MB

export interface WatcherOptions {
  vaultPath: string;
  repo: Repository;
  embeddings: EmbeddingClient;
  planRepo?: PlanRepository;
  logPath?: string;
}

export class VaultWatcher {
  private vaultPath: string;
  private repo: Repository;
  private embeddings: EmbeddingClient;
  private planRepo: PlanRepository | null;
  private logPath: string;
  private watcher: FSWatcher | null = null;
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private processing = new Set<string>();

  constructor(options: WatcherOptions) {
    this.vaultPath = options.vaultPath;
    this.repo = options.repo;
    this.embeddings = options.embeddings;
    this.planRepo = options.planRepo ?? null;
    this.logPath = options.logPath ??
      node_path.join(process.env['HOME'] ?? '~', '.local', 'share', 'total-wikcall', 'watcher.log');
  }

  start(): void {
    if (this.watcher) return;

    const ignoredPatterns = [
      /(^|[/\\])\../, // dotfiles/dotfolders
      ...EXCLUDED_PATHS.map(p => new RegExp(`(^|[/\\\\])${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([/\\\\]|$)`)),
      /CLAUDE\.md$/,
      /\.icloud$/,
    ];

    this.watcher = chokidar.watch(this.vaultPath, {
      ignored: ignoredPatterns,
      persistent: true,
      ignoreInitial: true,
    });

    this.watcher
      .on('add', (absPath: string) => {
        if (!absPath.endsWith('.md')) return;
        this.debounce(node_path.relative(this.vaultPath, absPath), 'created');
      })
      .on('change', (absPath: string) => {
        if (!absPath.endsWith('.md')) return;
        this.debounce(node_path.relative(this.vaultPath, absPath), 'modified');
      })
      .on('unlink', (absPath: string) => {
        if (!absPath.endsWith('.md')) return;
        this.debounce(node_path.relative(this.vaultPath, absPath), 'deleted');
      });

    this.log('started', `Watching ${this.vaultPath}`);
  }

  stop(): void {
    if (!this.watcher) return;

    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();

    this.watcher.close();
    this.watcher = null;
    this.log('stopped', 'Watcher stopped');
  }

  private debounce(relativePath: string, event: 'created' | 'modified' | 'deleted'): void {
    const existing = this.debounceTimers.get(relativePath);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.debounceTimers.delete(relativePath);
      this.handleEvent(relativePath, event);
    }, DEBOUNCE_MS);

    this.debounceTimers.set(relativePath, timer);
  }

  private async handleEvent(relativePath: string, event: 'created' | 'modified' | 'deleted'): Promise<void> {
    // Skip .icloud placeholder files
    if (relativePath.endsWith('.icloud')) return;

    // Prevent concurrent processing of the same file
    if (this.processing.has(relativePath)) return;
    this.processing.add(relativePath);

    try {
      if (event === 'deleted') {
        await this.handleDelete(relativePath);
      } else {
        await this.handleUpsert(relativePath);
      }
      this.log(event, relativePath);
    } catch (err) {
      this.log('error', `${relativePath}: ${err}`);
    } finally {
      this.processing.delete(relativePath);
    }
  }

  private async handleUpsert(relativePath: string): Promise<void> {
    const absolutePath = node_path.join(this.vaultPath, relativePath);
    if (!node_fs.existsSync(absolutePath)) return;

    const content = node_fs.readFileSync(absolutePath, 'utf-8');
    const hash = contentHash(content);
    const parentSource = `vault:${relativePath}`;

    const parsed = parseFrontmatter(content);

    // Always sync plan state (DB tasks may be out of sync even if content hash matches)
    if (parsed.frontmatter.category === 'plan') {
      this.syncPlanFromFile(relativePath, content, parsed.frontmatter);
    }

    // Skip re-indexing if content unchanged
    const existing = this.repo.getEntryBySource(parentSource);
    if (existing && existing.source_hash === hash) return;

    const { domain, category } = inferMetadata(relativePath, parsed.frontmatter);
    const tags = extractTags(relativePath, parsed.frontmatter);
    const title = extractTitle(relativePath, parsed.frontmatter, parsed.body);

    // Delete all existing chunks before re-indexing
    this.repo.deleteByParentSource(parentSource);
    if (existing) this.repo.deleteEntry(existing.id);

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
  }

  private syncPlanFromFile(relativePath: string, content: string, frontmatter: Record<string, unknown>): void {
    if (!this.planRepo) return;
    if (frontmatter.category !== 'plan') return;

    const source = `vault:${relativePath}`;
    let plan = this.planRepo.getPlanBySource(source);

    // Auto-register plans created in Obsidian
    if (!plan) {
      const title = extractTitle(relativePath, frontmatter, content);
      const tags = extractTags(relativePath, frontmatter);
      const { domain } = inferMetadata(relativePath, frontmatter);
      const bodyContent = content.replace(/^---[\s\S]*?---\s*/, '').replace(/^#\s+.*\n*/, '').replace(/## Tasks[\s\S]*$/, '').trim();

      plan = this.planRepo.createPlan({
        title,
        content: bodyContent || title,
        tags,
        domain: domain as any,
        source,
      });
      this.log('plan-registered', `Registered plan from Obsidian: ${title}`);
    }

    // Parse checkbox tasks from markdown
    const taskRegex = /^- \[([ x])\] (.+)$/gm;
    const fileTasks: Array<{ description: string; completed: boolean }> = [];
    let match: RegExpExecArray | null;
    while ((match = taskRegex.exec(content)) !== null) {
      fileTasks.push({ description: match[2].trim(), completed: match[1] === 'x' });
    }

    // Deduplicate file tasks (Obsidian can save partial edits)
    const uniqueFileTasks = fileTasks.filter((task, index) =>
      fileTasks.findIndex(t => t.description === task.description) === index
    );

    // Sync task completion state from file to DB
    const dbTasks = this.planRepo.getTasksByPlan(plan.id);
    const fileDescriptions = new Set(uniqueFileTasks.map(t => t.description));

    for (const fileTask of uniqueFileTasks) {
      const dbTask = dbTasks.find(t => t.description === fileTask.description);
      if (dbTask) {
        if (fileTask.completed && !dbTask.completed) {
          this.planRepo.completeTask(dbTask.id);
        } else if (!fileTask.completed && dbTask.completed) {
          this.planRepo.uncompleteTask(dbTask.id);
        }
      } else {
        // New task added in Obsidian — add to DB
        const newTask = this.planRepo.addTask(plan.id, fileTask.description);
        if (fileTask.completed) {
          this.planRepo.completeTask(newTask.id);
        }
      }
    }

    // Remove DB tasks not in file, and deduplicate DB tasks with same description
    const seenDescriptions = new Set<string>();
    for (const dbTask of dbTasks) {
      if (!fileDescriptions.has(dbTask.description) || seenDescriptions.has(dbTask.description)) {
        this.planRepo.deleteTask(dbTask.id);
      } else {
        seenDescriptions.add(dbTask.description);
      }
    }

    // Sync status from frontmatter
    const fmStatus = frontmatter.status as string | undefined;
    if (fmStatus && ['active', 'completed', 'archived'].includes(fmStatus) && fmStatus !== plan.status) {
      this.planRepo.updatePlan(plan.id, { status: fmStatus as PlanStatus });
    }

    // Auto-complete plan if all tasks are checked
    if (this.planRepo.allTasksCompleted(plan.id) && plan.status === 'active') {
      this.planRepo.updatePlan(plan.id, { status: 'completed' });

      // Update frontmatter and move file to archive
      const oldAbsolute = node_path.join(this.vaultPath, relativePath);
      const filename = node_path.basename(relativePath);
      const newRelative = node_path.join('4-Archive', filename);
      const newAbsolute = node_path.join(this.vaultPath, newRelative);

      // Rewrite file with completed status in frontmatter
      if (node_fs.existsSync(oldAbsolute)) {
        const fileContent = node_fs.readFileSync(oldAbsolute, 'utf-8');
        const updatedContent = fileContent.replace(/^status:\s*active/m, 'status: completed');
        node_fs.mkdirSync(node_path.dirname(newAbsolute), { recursive: true });
        node_fs.writeFileSync(newAbsolute, updatedContent, 'utf-8');
        node_fs.unlinkSync(oldAbsolute);
      }

      // Update source in DB to reflect new location
      this.planRepo.updatePlan(plan.id, { source: `vault:${newRelative}` });

      this.log('plan-completed', `All tasks done, auto-completed and archived plan: ${plan.title}`);
    }
  }

  private async handleDelete(relativePath: string): Promise<void> {
    const parentSource = `vault:${relativePath}`;
    this.repo.deleteByParentSource(parentSource);
    this.repo.deleteBySource(parentSource);
  }

  private log(event: string, message: string): void {
    const line = `${new Date().toISOString()} [${event}] ${message}\n`;

    try {
      const dir = node_path.dirname(this.logPath);
      node_fs.mkdirSync(dir, { recursive: true });

      // Rotate if over max size
      try {
        const stat = node_fs.statSync(this.logPath);
        if (stat.size > LOG_MAX_BYTES) {
          node_fs.truncateSync(this.logPath, 0);
        }
      } catch {
        // File doesn't exist yet, that's fine
      }

      node_fs.appendFileSync(this.logPath, line);
    } catch {
      // Logging should never crash the watcher
    }
  }
}
