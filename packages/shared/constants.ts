import node_path from 'node:path';
import node_os from 'node:os';

const home = node_os.homedir();

export const DOMAINS = ['finance', 'health', 'dev', 'work', 'personal', 'learning', 'general'] as const;
export const CATEGORIES = ['note', 'decision', 'reference', 'insight', 'procedure', 'log'] as const;
export const OPERATIONS = ['read', 'write', 'index'] as const;

export const DEFAULT_SQLITE_PATH = node_path.join(home, '.local', 'share', 'total-wikcall', 'brain.db');
export const DEFAULT_VAULT_PATH = node_path.join(home, 'Wikcall');
export const DEFAULT_OLLAMA_HOST = 'http://localhost:11434';
export const DEFAULT_OLLAMA_MODEL = 'nomic-embed-text';
export const EMBEDDING_DIMENSIONS = 256;
export const NATIVE_DIMENSIONS = 768;
export const MAX_EMBED_CHARS = 2000;
export const DEFAULT_SEARCH_LIMIT = 10;
export const DEFAULT_SEARCH_THRESHOLD = 0.3;

export const EXCLUDED_PATHS = [
  '4-Archive',
  '.obsidian',
  '.store',
  '1-Atlas/MOCs',
  '1-Atlas/Templates',
  'node_modules',
  '.trash',
];
