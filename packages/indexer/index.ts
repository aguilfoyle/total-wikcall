export { VaultIndexer, contentHash, parseFrontmatter, inferMetadata, extractTags, extractTitle, buildEmbedText, splitIntoChunks } from './indexer.js';
export type { IndexResult, IndexerOptions } from './indexer.js';
export { VaultWriter, getAutoPlacement, sanitizeFilename } from './vault-writer.js';
export type { WriteNoteInput, UpdateNoteInput, WriteNoteResult, VaultWriterOptions } from './vault-writer.js';
export { VaultWatcher } from './watcher.js';
export type { WatcherOptions } from './watcher.js';
export { PlanWriter } from './plan-writer.js';
export type { PlanWriterOptions } from './plan-writer.js';
