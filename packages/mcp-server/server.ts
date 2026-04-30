import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { TotalWikcall } from '../sdk/index.js';
import { VaultIndexer, VaultWriter, VaultWatcher, PlanWriter } from '../indexer/index.js';
import { DOMAINS, CATEGORIES, DEFAULT_VAULT_PATH } from '../shared/constants.js';

const PLAN_STATUSES = ['active', 'completed', 'archived'] as const;

export function createMcpServer(brain: TotalWikcall, vaultPath: string): McpServer {
  const server = new McpServer({
    name: 'total-wikcall',
    version: '1.0.0',
  });

  // --- Read tools ---

  server.tool(
    'search',
    'Semantic search across all knowledge entries',
    {
      query: z.string().describe('Natural language search query'),
      domain: z.enum(DOMAINS).optional().describe('Filter by domain'),
      category: z.enum(CATEGORIES).optional().describe('Filter by category'),
      tags: z.array(z.string()).optional().describe('Filter by tags (OR match)'),
      limit: z.number().int().positive().max(100).optional().describe('Max results (default 10)'),
      threshold: z.number().min(0).max(1).optional().describe('Min similarity 0-1 (default 0.3)'),
      includeRelated: z.boolean().optional().describe('Include related notes for the top result (default false)'),
    },
    { readOnlyHint: true },
    async (args) => {
      const { includeRelated, ...searchArgs } = args;
      const results = await brain.search(searchArgs);

      const formattedResults = results.map(r => ({
        id: r.entry.id,
        title: r.entry.title,
        content: r.entry.content,
        tags: r.entry.tags,
        domain: r.entry.domain,
        category: r.entry.category,
        source: r.entry.source,
        similarity: Math.round(r.similarity * 1000) / 1000,
      }));

      let response: unknown = formattedResults;

      if (includeRelated && results.length > 0) {
        const topResult = results[0];
        const resultIds = new Set(results.map(r => r.entry.id));

        const related = await brain.findConnections({
          noteId: topResult.entry.id,
          limit: 3,
          threshold: 0.4,
          excludeSameSource: true,
        });

        const relatedNotes = related
          .filter(r => !resultIds.has(r.entry.id))
          .map(r => ({
            id: r.entry.id,
            title: r.entry.title,
            tags: r.entry.tags,
            domain: r.entry.domain,
            category: r.entry.category,
            source: r.entry.source,
            similarity: Math.round(r.similarity * 1000) / 1000,
            relatedTo: topResult.entry.title,
            connectionType: r.connectionType,
          }));

        response = { results: formattedResults, relatedNotes };
      }

      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify(response, null, 2),
        }],
      };
    }
  );

  server.tool(
    'listTags',
    'List all unique tags across entries',
    {},
    { readOnlyHint: true },
    async () => {
      const tags = brain.listTags();
      return { content: [{ type: 'text' as const, text: JSON.stringify(tags) }] };
    }
  );

  server.tool(
    'listDomains',
    'List all domains with entry counts',
    {},
    { readOnlyHint: true },
    async () => {
      const domains = brain.listDomains();
      return { content: [{ type: 'text' as const, text: JSON.stringify(domains) }] };
    }
  );

  server.tool(
    'healthCheck',
    'Verify database and Ollama connectivity',
    {},
    { readOnlyHint: true },
    async () => {
      const health = await brain.healthCheck();
      return { content: [{ type: 'text' as const, text: JSON.stringify(health) }] };
    }
  );

  server.tool(
    'findConnections',
    'Find semantically related notes (cross-reference discovery)',
    {
      noteId: z.string().optional().describe('UUID of an entry to find connections for'),
      query: z.string().optional().describe('Or provide text to find connections for'),
      limit: z.number().int().positive().max(20).optional().describe('Max connections (default 5)'),
      threshold: z.number().min(0).max(1).optional().describe('Min similarity (default 0.5)'),
      excludeSameSource: z.boolean().optional().describe('Skip chunks from same file (default true)'),
    },
    { readOnlyHint: true },
    async (args) => {
      try {
        const results = await brain.findConnections(args);
        return {
          content: [{
            type: 'text' as const,
            text: JSON.stringify(results.map(r => ({
              id: r.entry.id,
              title: r.entry.title,
              tags: r.entry.tags,
              domain: r.entry.domain,
              category: r.entry.category,
              source: r.entry.source,
              similarity: Math.round(r.similarity * 1000) / 1000,
              connectionType: r.connectionType,
            })), null, 2),
          }],
        };
      } catch (err) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ error: String(err) }) }],
          isError: true,
        };
      }
    }
  );

  // --- Write tools ---

  server.tool(
    'add',
    'Add a knowledge entry from a Claude Code session (not for vault files)',
    {
      title: z.string().describe('Short title for the entry'),
      content: z.string().describe('Full text content'),
      tags: z.array(z.string()).optional().describe('Tags for categorization'),
      domain: z.enum(DOMAINS).optional().describe('Domain (default: general)'),
      category: z.enum(CATEGORIES).optional().describe('Category (default: note)'),
      source: z.string().optional().describe('Source identifier (default: agent:claude-code)'),
    },
    { readOnlyHint: false },
    async (args) => {
      const entry = await brain.add({
        ...args,
        source: args.source ?? 'agent:claude-code',
      });
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(entry, null, 2) }],
      };
    }
  );

  server.tool(
    'update',
    'Update an existing knowledge entry',
    {
      id: z.string().describe('Entry UUID'),
      title: z.string().optional().describe('New title'),
      content: z.string().optional().describe('New content'),
      tags: z.array(z.string()).optional().describe('New tags'),
      domain: z.enum(DOMAINS).optional().describe('New domain'),
      category: z.enum(CATEGORIES).optional().describe('New category'),
    },
    { readOnlyHint: false },
    async (args) => {
      const entry = await brain.update(args);
      if (!entry) {
        return { content: [{ type: 'text' as const, text: JSON.stringify({ error: `Entry ${args.id} not found` }) }], isError: true };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(entry, null, 2) }],
      };
    }
  );

  server.tool(
    'delete',
    'Delete a knowledge entry by ID',
    { id: z.string().describe('Entry UUID to delete') },
    { readOnlyHint: false },
    async (args) => {
      const deleted = brain.delete(args.id);
      if (!deleted) {
        return { content: [{ type: 'text' as const, text: JSON.stringify({ error: `Entry ${args.id} not found` }) }], isError: true };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ deleted: true, id: args.id }) }],
      };
    }
  );

  server.tool(
    'reindex',
    'Trigger a full vault reindex',
    {},
    { readOnlyHint: false },
    async () => {
      const indexer = new VaultIndexer({
        vaultPath,
        repo: brain.getRepository(),
        embeddings: brain.getEmbeddingClient(),
      });
      const result = await indexer.reindex();
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            indexed: result.added + result.updated,
            removed: result.deleted,
            unchanged: result.skipped,
          }),
        }],
      };
    }
  );

  server.tool(
    'writeNote',
    'Create or update a markdown file in the Obsidian vault and index it',
    {
      title: z.string().describe('Note title (becomes filename and # heading)'),
      content: z.string().describe('Markdown body content (after the heading)'),
      domain: z.enum(DOMAINS).describe('Domain for auto-placement'),
      category: z.enum(CATEGORIES).optional().describe('Category (default: note)'),
      tags: z.array(z.string()).optional().describe('Tags for frontmatter'),
      folder: z.string().optional().describe('Override auto-placement (relative path from vault root)'),
    },
    { readOnlyHint: false },
    async (args) => {
      const writer = new VaultWriter({
        vaultPath,
        repo: brain.getRepository(),
        embeddings: brain.getEmbeddingClient(),
      });
      const result = await writer.writeNote(args);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    'updateNote',
    'Modify an existing vault markdown file and re-index it',
    {
      path: z.string().describe('Relative vault path (e.g., "3-Efforts/Areas/Finance/budget-2026.md")'),
      content: z.string().optional().describe('New content (replaces body, keeps heading and frontmatter)'),
      appendContent: z.string().optional().describe('Append to existing content'),
      tags: z.array(z.string()).optional().describe('Replace tags in frontmatter'),
      addTags: z.array(z.string()).optional().describe('Add tags without replacing existing ones'),
    },
    { readOnlyHint: false },
    async (args) => {
      const writer = new VaultWriter({
        vaultPath,
        repo: brain.getRepository(),
        embeddings: brain.getEmbeddingClient(),
      });
      try {
        const result = await writer.updateNote(args);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ error: String(err) }) }],
          isError: true,
        };
      }
    }
  );

  // --- Plan tools ---

  const planWriter = new PlanWriter({
    vaultPath,
    planRepo: brain.getPlanRepository(),
  });

  server.tool(
    'createPlan',
    'Create a project plan with tasks as a markdown file in 3-Efforts/Active/',
    {
      title: z.string().describe('Plan title (required)'),
      content: z.string().describe('Plan description/context (required)'),
      domain: z.enum(DOMAINS).optional().describe('Domain (default: general)'),
      tags: z.array(z.string()).optional().describe('Tags'),
      tasks: z.array(z.string()).optional().describe('Array of task descriptions'),
    },
    { readOnlyHint: false },
    async (args) => {
      try {
        const result = planWriter.createPlan(args);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ error: String(err) }) }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'listPlans',
    'List project plans with task counts and completion percentage',
    {
      status: z.enum(PLAN_STATUSES).optional().describe('Filter by status (active, completed, archived)'),
      domain: z.enum(DOMAINS).optional().describe('Filter by domain'),
    },
    { readOnlyHint: true },
    async (args) => {
      const plans = brain.getPlanRepository().listPlans(args);
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify(plans.map(p => {
            const planWithTasks = brain.getPlanRepository().getPlanWithTasks(p.id);
            const tasks = planWithTasks?.tasks ?? [];
            return {
              id: p.id,
              title: p.title,
              domain: p.domain,
              status: p.status,
              tags: p.tags,
              taskCount: p.taskCount,
              completedCount: p.completedCount,
              completionPct: p.taskCount > 0 ? Math.round((p.completedCount / p.taskCount) * 100) : 0,
              tasks: tasks.map(t => `- [${t.completed ? 'x' : ' '}] ${t.description}`),
              source: p.source,
            };
          }), null, 2),
        }],
      };
    }
  );

  server.tool(
    'getPlan',
    'Get a plan with all its tasks',
    {
      planId: z.string().describe('UUID of the plan'),
    },
    { readOnlyHint: true },
    async (args) => {
      const plan = brain.getPlanRepository().getPlanWithTasks(args.planId);
      if (!plan) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ error: `Plan ${args.planId} not found` }) }],
          isError: true,
        };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({
          ...plan,
          tasks: plan.tasks.map(t => ({
            ...t,
            checkbox: `- [${t.completed ? 'x' : ' '}] ${t.description}`,
          })),
        }, null, 2) }],
      };
    }
  );

  server.tool(
    'addTask',
    'Add a task to an existing plan',
    {
      planId: z.string().describe('UUID of the plan'),
      description: z.string().describe('Task description'),
    },
    { readOnlyHint: false },
    async (args) => {
      try {
        const plan = planWriter.addTask(args.planId, args.description);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(plan, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ error: String(err) }) }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'completeTask',
    'Mark a task as completed in a plan',
    {
      planId: z.string().describe('UUID of the plan'),
      taskDescription: z.string().describe('Match task by description text'),
    },
    { readOnlyHint: false },
    async (args) => {
      try {
        const plan = planWriter.completeTask(args.planId, args.taskDescription);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(plan, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ error: String(err) }) }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'completePlan',
    'Complete all tasks and mark plan as completed, move to archive',
    {
      planId: z.string().describe('UUID of the plan'),
    },
    { readOnlyHint: false },
    async (args) => {
      try {
        const result = planWriter.completePlan(args.planId);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ error: String(err) }) }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'archivePlan',
    'Archive a plan and move its file to 4-Archive/',
    {
      planId: z.string().describe('UUID of the plan'),
    },
    { readOnlyHint: false },
    async (args) => {
      try {
        const result = planWriter.archivePlan(args.planId);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ archived: true, ...result }) }],
        };
      } catch (err) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ error: String(err) }) }],
          isError: true,
        };
      }
    }
  );

  return server;
}

export async function startServer(): Promise<void> {
  const vaultPath = process.env['VAULT_PATH'] ?? DEFAULT_VAULT_PATH;
  const brain = new TotalWikcall({
    dbPath: process.env['SQLITE_PATH'],
    ollamaHost: process.env['OLLAMA_HOST'],
    ollamaModel: process.env['OLLAMA_MODEL'],
  });

  const server = createMcpServer(brain, vaultPath);
  const transport = new StdioServerTransport();

  // Start file watcher
  const watcher = new VaultWatcher({
    vaultPath,
    repo: brain.getRepository(),
    embeddings: brain.getEmbeddingClient(),
    planRepo: brain.getPlanRepository(),
  });
  watcher.start();

  // Graceful shutdown
  const shutdown = () => {
    watcher.stop();
    brain.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await server.connect(transport);
}
