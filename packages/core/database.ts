import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import node_path from 'node:path';
import node_fs from 'node:fs';
import { DEFAULT_SQLITE_PATH, EMBEDDING_DIMENSIONS } from '../shared/constants.js';
import { ConnectionError } from '../shared/errors.js';

const MIGRATION_001 = `
CREATE TABLE IF NOT EXISTS schema_version (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  domain TEXT NOT NULL DEFAULT 'general',
  category TEXT NOT NULL DEFAULT 'note',
  scope TEXT NOT NULL DEFAULT 'global',
  source TEXT NOT NULL DEFAULT '',
  source_hash TEXT,
  confidence REAL NOT NULL DEFAULT 1.0,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_entries_domain ON entries(domain);
CREATE INDEX IF NOT EXISTS idx_entries_category ON entries(category);
CREATE INDEX IF NOT EXISTS idx_entries_source ON entries(source);

CREATE TABLE IF NOT EXISTS operations_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operation TEXT NOT NULL CHECK(operation IN ('read', 'write', 'index')),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ops_created ON operations_log(created_at);
`;

const MIGRATION_002 = `
ALTER TABLE entries ADD COLUMN chunk_index INTEGER NOT NULL DEFAULT 0;
ALTER TABLE entries ADD COLUMN parent_source TEXT;
CREATE INDEX IF NOT EXISTS idx_entries_parent ON entries(parent_source);
`;

const MIGRATION_003 = `
CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  domain TEXT NOT NULL DEFAULT 'general',
  status TEXT NOT NULL DEFAULT 'active'
    CHECK(status IN ('active', 'completed', 'archived')),
  source TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_plans_status ON plans(status);
CREATE INDEX IF NOT EXISTS idx_plans_domain ON plans(domain);

CREATE TABLE IF NOT EXISTS plan_tasks (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_plan ON plan_tasks(plan_id);
`;

export function createDatabase(dbPath: string = DEFAULT_SQLITE_PATH): Database.Database {
  const dir = node_path.dirname(dbPath);
  node_fs.mkdirSync(dir, { recursive: true });

  let db: Database.Database;
  try {
    db = new Database(dbPath);
  } catch (err) {
    throw new ConnectionError(`Failed to open database at ${dbPath}: ${err}`);
  }

  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  sqliteVec.load(db);

  return db;
}

export function runMigrations(db: Database.Database): void {
  const hasVersionTable = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'`
  ).get();

  if (!hasVersionTable) {
    db.exec(MIGRATION_001);
    db.prepare(`INSERT INTO schema_version (version, applied_at) VALUES (?, ?)`)
      .run('001', new Date().toISOString());
  }

  // Apply MIGRATION_002: chunk_index + parent_source
  const has002 = db.prepare(
    `SELECT version FROM schema_version WHERE version = '002'`
  ).get();
  if (!has002) {
    db.exec(MIGRATION_002);
    db.prepare(`INSERT INTO schema_version (version, applied_at) VALUES (?, ?)`)
      .run('002', new Date().toISOString());
  }

  // Apply MIGRATION_003: plans + plan_tasks
  const has003 = db.prepare(
    `SELECT version FROM schema_version WHERE version = '003'`
  ).get();
  if (!has003) {
    db.exec(MIGRATION_003);
    db.prepare(`INSERT INTO schema_version (version, applied_at) VALUES (?, ?)`)
      .run('003', new Date().toISOString());
  }

  // Create vector table if it doesn't exist
  const hasVecTable = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='entry_embeddings'`
  ).get();

  if (!hasVecTable) {
    db.exec(`
      CREATE VIRTUAL TABLE entry_embeddings USING vec0(
        id TEXT PRIMARY KEY,
        embedding float[${EMBEDDING_DIMENSIONS}] distance_metric=cosine
      )
    `);
  }
}
