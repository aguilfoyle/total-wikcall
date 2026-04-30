import { Command } from 'commander';
import { TotalWikcall } from '../sdk/index.js';
import { VaultIndexer, VaultWatcher, VaultWriter } from '../indexer/index.js';
import { DEFAULT_VAULT_PATH, VERSION } from '../shared/index.js';
import type { ConnectionType } from '../shared/types.js';

export function createCli(): Command {
  const program = new Command();

  program
    .name('total-wikcall')
    .description('Total Wikcall CLI -- personal knowledge engine')
    .version(VERSION);

  program
    .command('reindex')
    .description('Reindex the Obsidian vault')
    .option('--vault <path>', 'Vault path', process.env['VAULT_PATH'] ?? DEFAULT_VAULT_PATH)
    .action(async (opts: { vault: string }) => {
      const brain = new TotalWikcall();
      try {
        const indexer = new VaultIndexer({
          vaultPath: opts.vault,
          repo: brain.getRepository(),
          embeddings: brain.getEmbeddingClient(),
        });
        console.log(`Indexing vault at ${opts.vault}...`);
        const result = await indexer.reindex();
        console.log(`Done: ${result.added} added, ${result.updated} updated, ${result.deleted} deleted, ${result.skipped} skipped`);
        if (result.errors.length > 0) {
          console.log(`Errors (${result.errors.length}):`);
          for (const err of result.errors) {
            console.log(`  ${err.file}: ${err.error}`);
          }
        }
      } finally {
        brain.close();
      }
    });

  program
    .command('search <query>')
    .description('Semantic search across knowledge entries')
    .option('-d, --domain <domain>', 'Filter by domain')
    .option('-c, --category <category>', 'Filter by category')
    .option('-l, --limit <n>', 'Max results', '10')
    .action(async (query: string, opts: { domain?: string; category?: string; limit: string }) => {
      const brain = new TotalWikcall();
      try {
        const results = await brain.search({
          query,
          domain: opts.domain as any,
          category: opts.category as any,
          limit: parseInt(opts.limit, 10),
        });

        if (results.length === 0) {
          console.log('No results found.');
          return;
        }

        for (const r of results) {
          const sim = Math.round(r.similarity * 100);
          console.log(`\n[${sim}%] ${r.entry.title}`);
          console.log(`  Domain: ${r.entry.domain} | Category: ${r.entry.category} | Source: ${r.entry.source}`);
          if (r.entry.tags.length > 0) console.log(`  Tags: ${r.entry.tags.join(', ')}`);
          const preview = r.entry.content.slice(0, 200).replace(/\n/g, ' ');
          console.log(`  ${preview}${r.entry.content.length > 200 ? '...' : ''}`);
        }
        console.log(`\n${results.length} result(s) found.`);
      } finally {
        brain.close();
      }
    });

  program
    .command('health')
    .description('Check database and Ollama connectivity')
    .action(async () => {
      const brain = new TotalWikcall();
      try {
        const health = await brain.healthCheck();
        console.log(`Database: ${health.db ? 'OK' : 'FAIL'}`);
        console.log(`Ollama: ${health.ollama.ok ? 'OK' : 'FAIL'}`);
        if (health.ollama.error) console.log(`  ${health.ollama.error}`);
      } finally {
        brain.close();
      }
    });

  program
    .command('stats')
    .description('Show knowledge base statistics')
    .action(() => {
      const brain = new TotalWikcall();
      try {
        const stats = brain.getStats();
        console.log(`Entries: ${stats.totalEntries}`);
        console.log(`Embeddings: ${stats.totalEmbeddings}`);
        if (stats.domains.length > 0) {
          console.log('Domains:');
          for (const d of stats.domains) {
            console.log(`  ${d.domain}: ${d.count}`);
          }
        }
      } finally {
        brain.close();
      }
    });

  program
    .command('connections-report')
    .description('Generate a weekly connections report and write it to 0-Inbox')
    .option('--vault <path>', 'Vault path', process.env['VAULT_PATH'] ?? DEFAULT_VAULT_PATH)
    .action(async (opts: { vault: string }) => {
      const brain = new TotalWikcall();
      try {
        console.log('Scanning vault for connections...');
        const { connections, skipped } = await brain.generateConnectionsReport();

        if (skipped) {
          console.log('Skipped: vault has fewer than 10 entries. Not enough data for meaningful connections.');
          return;
        }

        if (connections.length === 0) {
          console.log('No connections found above the similarity threshold.');
          return;
        }

        // Group by connection type
        const crossDomain = connections.filter(c => c.connectionType === 'cross-domain');
        const sameDomain = connections.filter(c => c.connectionType === 'same-domain');
        const sameTags = connections.filter(c => c.connectionType === 'same-tags');

        const today = new Date().toISOString().slice(0, 10);
        let body = `Found ${connections.length} potential connections across your vault.\n`;

        const formatSection = (title: string, items: typeof connections) => {
          if (items.length === 0) return '';
          let section = `\n## ${title}\n\n`;
          for (const c of items) {
            const sim = Math.round(c.similarity * 100);
            const srcA = c.entryA.source.replace('vault:', '');
            const srcB = c.entryB.source.replace('vault:', '');
            section += `### ${c.entryA.title} <-> ${c.entryB.title}\n`;
            section += `- **${c.entryA.domain}:** ${c.entryA.title} (${srcA})\n`;
            section += `- **${c.entryB.domain}:** ${c.entryB.title} (${srcB})\n`;
            section += `- **Similarity:** ${sim}%\n\n`;
          }
          return section;
        };

        body += formatSection('Cross-Domain Connections', crossDomain);
        body += formatSection('Same-Domain Connections', sameDomain);
        body += formatSection('Shared-Tag Connections', sameTags);

        const writer = new VaultWriter({
          vaultPath: opts.vault,
          repo: brain.getRepository(),
          embeddings: brain.getEmbeddingClient(),
        });

        const result = await writer.writeNote({
          title: `Connections Report -- ${today}`,
          content: body,
          domain: 'general',
          category: 'reference',
          tags: ['system', 'connections'],
          folder: '0-Inbox',
        });

        console.log(`Report written to ${result.path}`);
        console.log(`${connections.length} connections found (${crossDomain.length} cross-domain, ${sameDomain.length} same-domain, ${sameTags.length} shared-tags)`);
      } finally {
        brain.close();
      }
    });

  program
    .command('watch')
    .description('Watch vault for file changes and auto-index (long-lived process)')
    .option('--vault <path>', 'Vault path', process.env['VAULT_PATH'] ?? DEFAULT_VAULT_PATH)
    .action(async (opts: { vault: string }) => {
      const brain = new TotalWikcall();

      // Run an initial reindex before watching
      const indexer = new VaultIndexer({
        vaultPath: opts.vault,
        repo: brain.getRepository(),
        embeddings: brain.getEmbeddingClient(),
      });
      console.log(`Initial reindex of ${opts.vault}...`);
      const result = await indexer.reindex();
      console.log(`Reindex done: ${result.added} added, ${result.deleted} deleted, ${result.skipped} unchanged`);

      const watcher = new VaultWatcher({
        vaultPath: opts.vault,
        repo: brain.getRepository(),
        embeddings: brain.getEmbeddingClient(),
        planRepo: brain.getPlanRepository(),
      });
      watcher.start();
      console.log(`Watching ${opts.vault} for changes...`);

      const shutdown = () => {
        console.log('Shutting down watcher...');
        watcher.stop();
        brain.close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    });

  return program;
}
