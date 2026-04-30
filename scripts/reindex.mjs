#!/usr/bin/env node

import { TotalWikcall } from '../dist/sdk/index.js';
import { VaultIndexer } from '../dist/indexer/index.js';

const now = () => new Date().toISOString();

async function main() {
  console.log(`${now()} Starting reindex...`);

  const brain = new TotalWikcall({
    dbPath: process.env.SQLITE_PATH,
    ollamaHost: process.env.OLLAMA_HOST,
  });

  try {
    const vaultPath = process.env.VAULT_PATH;
    if (!vaultPath) throw new Error('VAULT_PATH not set');

    const indexer = new VaultIndexer({
      vaultPath,
      repo: brain.getRepository(),
      embeddings: brain.getEmbeddingClient(),
    });

    const result = await indexer.reindex();
    console.log(`${now()} Done: ${result.added} added, ${result.updated} updated, ${result.deleted} deleted, ${result.skipped} skipped`);

    if (result.errors.length > 0) {
      for (const err of result.errors) {
        console.error(`  ${err.file}: ${err.error}`);
      }
    }
  } finally {
    brain.close();
  }
}

main().catch(err => {
  console.error(`${now()} Reindex failed:`, err);
  process.exit(1);
});
