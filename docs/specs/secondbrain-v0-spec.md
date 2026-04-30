# SecondBrain v0 -- Specification

> A local-first personal knowledge engine with vector search, Obsidian vault sync,
> and MCP integration for AI agents.

**Version:** 0.1.0 (v0 -- Minimum Viable Brain)
**Author:** Generated from design session, April 2026
**Target platform:** macOS (Mac Mini M4 Pro)

---

## 1. What This Is

SecondBrain is a personal knowledge management system that combines three ideas:

1. **CogniStore's technology** -- SQLite + sqlite-vec for local vector search, Ollama for embeddings, MCP for AI agent access
2. **Smart2Brain's concept** -- RAG over an Obsidian vault so LLMs can search your notes by meaning
3. **PARA/ACE hybrid structure** -- organizing knowledge by actionability (Atlas/Calendar/Efforts/Archive)

The database is the search engine. The Obsidian vault is the human interface. They stay in sync.

---

## 2. What v0 Does (and Does NOT Do)

### v0 IS:

- A SQLite + sqlite-vec database at `~/.local/share/secondbrain/brain.db`
- An Ollama embedding client (nomic-embed-text, 768d truncated to 256d via Matryoshka)
- An MCP server with tools: add, search, update, delete knowledge entries
- A one-way vault indexer that reads markdown files from the Obsidian vault and embeds them
- A simple CLI for manual operations (reindex, search, health check)

### v0 IS NOT:

- A dashboard or UI (Obsidian IS your UI)
- A two-way sync (LLM does not write markdown files yet -- that is v1)
- A plan/task tracker (that is v2)
- A RAG chat interface (that is v2 -- for now, search returns relevant entries and the LLM uses them in context)
- Auto-capture hooks (that is v2)

### Why this scope:

The goal is to get a working vector search over your vault ASAP. Once you can ask
Claude Code "what do I know about X?" and get semantically relevant results from
your notes, you'll have the foundation everything else builds on. And you'll start
learning what you actually need vs. what sounds good in theory.

---

## 3. Architecture

```
~/.local/share/secondbrain/
  brain.db                        <-- SQLite + sqlite-vec database

~/SecondBrain/                    <-- Obsidian vault root (in iCloud)
  .obsidian/                      <-- Obsidian config (standard)
  Inbox/
  Atlas/
    MOCs/
    Notes/
    Sources/
    Templates/
  Calendar/
    Daily/
    Weekly-Reviews/
  Efforts/
    Active/
    Areas/
      Finance/
      Dev/
      Health/
      Learning/
    Backlog/
  Archive/
  CLAUDE.md                       <-- Agent instructions for this vault

~/ClaudeOS/secondbrain-engine/    <-- The code lives here, NOT in the vault
  packages/
    shared/                       <-- Types, constants, validation (TypeScript)
    core/                         <-- SQLite + sqlite-vec, repository layer
    embeddings/                   <-- Ollama embedding client
    sdk/                          <-- Public SDK (ties it all together)
    mcp-server/                   <-- MCP server for Claude Code
    indexer/                      <-- Vault file watcher and indexer
    cli/                          <-- CLI tool for manual operations
  package.json
  tsconfig.json
  CLAUDE.md                       <-- Agent instructions for the codebase
```

### Key design decisions:

- **Database outside the vault** (`~/.local/share/secondbrain/brain.db`) because the
  vault lives in iCloud and SQLite databases don't survive cloud sync reliably.
  `~/.local/share/` is the standard macOS location for application data.
  The database is always rebuildable from the markdown files via `reindex`.
- **Code outside the vault** (`~/ClaudeOS/secondbrain-engine/`) because the engine
  is a software project, not a knowledge note.
- **Single package, not a monorepo** for v0. We can split later if needed. Turborepo
  is overkill for a personal tool at this stage.
- **TypeScript throughout** since you're comfortable with JS/TS and it matches
  CogniStore's stack.

---

## 4. Database Schema

### 4.1 Tables

```sql
-- Versioned migration tracking
CREATE TABLE IF NOT EXISTS schema_version (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

-- Knowledge entries (one row per indexed chunk or manual entry)
CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY,                        -- UUID
  title TEXT NOT NULL DEFAULT '',              -- Short title
  content TEXT NOT NULL,                       -- Full text content
  tags TEXT NOT NULL DEFAULT '[]',             -- JSON array of strings
  domain TEXT NOT NULL DEFAULT 'general',      -- Top-level domain (see 4.2)
  category TEXT NOT NULL DEFAULT 'note',       -- Entry category (see 4.2)
  scope TEXT NOT NULL DEFAULT 'global',        -- "global" or "vault:<name>"
  source TEXT NOT NULL DEFAULT '',             -- Origin: "vault:<filepath>" or "manual" or "agent:<name>"
  source_hash TEXT,                            -- Hash of source file content (for change detection)
  confidence REAL NOT NULL DEFAULT 1.0,        -- 0.0 to 1.0
  version INTEGER NOT NULL DEFAULT 1,         -- Auto-increments on update
  created_at TEXT NOT NULL,                    -- ISO 8601
  updated_at TEXT NOT NULL                     -- ISO 8601
);

CREATE INDEX IF NOT EXISTS idx_entries_domain ON entries(domain);
CREATE INDEX IF NOT EXISTS idx_entries_category ON entries(category);
CREATE INDEX IF NOT EXISTS idx_entries_source ON entries(source);

-- Operations log for basic activity tracking
CREATE TABLE IF NOT EXISTS operations_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operation TEXT NOT NULL CHECK(operation IN ('read', 'write', 'index')),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ops_created ON operations_log(created_at);
```

### 4.2 Domains and Categories

Instead of CogniStore's rigid five types, we use two dimensions:

**Domains** (maps to your life areas -- expandable):

| Domain | Description |
|--------|-------------|
| `finance` | Money, budgets, investments, taxes |
| `health` | Medical, fitness, mental health |
| `dev` | Software development, coding patterns |
| `personal` | Life admin, household, relationships |
| `learning` | Courses, books, skills |
| `general` | Anything that doesn't fit above |

**Categories** (what kind of knowledge this is):

| Category | Description |
|----------|-------------|
| `note` | General note or document (default) |
| `decision` | A choice made and why |
| `reference` | Factual reference material |
| `insight` | An observation, pattern, or lesson learned |
| `procedure` | How to do something (steps, recipes, processes) |
| `log` | Time-based record (daily note, meeting, appointment) |

The LLM or the indexer assigns these based on file path and content.
The vector search doesn't depend on them -- they're for filtering.

### 4.3 Vector Table (sqlite-vec)

```sql
-- Created programmatically via sqlite-vec API, not raw SQL
CREATE VIRTUAL TABLE IF NOT EXISTS entry_embeddings USING vec0(
  id TEXT PRIMARY KEY,
  embedding float[256] distance_metric=cosine
);
```

Embeddings are stored as Float32 buffers. 256 dimensions via Matryoshka
truncation from nomic-embed-text's native 768.

### 4.4 Vault-to-DB Mapping

When the indexer processes a vault markdown file:

| Vault location | Domain | Category | Source |
|----------------|--------|----------|--------|
| `Efforts/Areas/Finance/**` | `finance` | inferred from content | `vault:Efforts/Areas/Finance/budget-2026.md` |
| `Efforts/Areas/Health/**` | `health` | inferred from content | `vault:Efforts/Areas/Health/...` |
| `Efforts/Areas/Dev/**` | `dev` | inferred from content | `vault:Efforts/Areas/Dev/...` |
| `Efforts/Active/**` | inferred | inferred | `vault:Efforts/Active/...` |
| `Atlas/Notes/**` | inferred | `note` or `insight` | `vault:Atlas/Notes/...` |
| `Atlas/Sources/**` | inferred | `reference` | `vault:Atlas/Sources/...` |
| `Atlas/MOCs/**` | (skip) | (skip) | MOCs are navigation, not knowledge |
| `Calendar/Daily/**` | `personal` | `log` | `vault:Calendar/Daily/...` |
| `Calendar/Weekly-Reviews/**` | `personal` | `log` | `vault:Calendar/Weekly-Reviews/...` |
| `Inbox/**` | `general` | `note` | `vault:Inbox/...` |
| `Archive/**` | (skip by default) | | Archived content is not indexed |

"Inferred" means the indexer uses simple heuristics (frontmatter tags, folder path,
filename patterns). It does NOT call an LLM for classification in v0 -- that's a
v1 enhancement. For now, `general`/`note` defaults are fine. The vector search
works regardless of metadata accuracy.

---

## 5. Embedding Strategy

### Model: nomic-embed-text via Ollama

- Native dimensions: 768
- Truncated to: 256 (Matryoshka/MRL)
- L2-normalized after truncation
- Max input: 2000 characters (truncated at word boundary)

### What gets embedded:

For each markdown file, the embedding text is:

```
{title} {frontmatter tags joined by space} {body text}
```

Truncated to 2000 characters. The full content is stored in the `content` column
for retrieval; the embedding is only for search ranking.

### Chunking strategy (v0 -- simple):

In v0, each markdown file = one entry in the database. No chunking.

This works fine for vaults under a few hundred notes. If a file is very long
(>2000 chars), only the first 2000 chars contribute to the embedding, but the
full content is stored and returned in search results.

Chunking (splitting long files into multiple entries) is a v1 enhancement.
Don't over-engineer this before you have real data.

---

## 6. MCP Server

### Transport: stdio (same as CogniStore)

### Tools:

| Tool | Description | Read/Write |
|------|-------------|------------|
| `search` | Semantic search across all entries | Read |
| `add` | Manually add a knowledge entry (not from vault file) | Write |
| `update` | Update an existing entry | Write |
| `delete` | Delete an entry by ID | Write |
| `listTags` | List all unique tags | Read |
| `listDomains` | List all domains with counts | Read |
| `healthCheck` | Verify DB and Ollama connectivity | Read |
| `reindex` | Trigger a full vault reindex | Write |

### Tool schemas (key ones):

**search:**
```
{
  query: string           -- Natural language query
  domain?: string         -- Filter by domain
  category?: string       -- Filter by category
  tags?: string[]         -- Filter by tags (OR match)
  limit?: number          -- Max results (default 10)
  threshold?: number      -- Min similarity 0-1 (default 0.3)
}
```

Returns: array of `{ entry, similarity }` sorted by similarity descending.

**add:**
```
{
  title: string
  content: string
  tags?: string[]
  domain?: string         -- Default: "general"
  category?: string       -- Default: "note"
  source?: string         -- Default: "manual"
}
```

The `add` tool is for knowledge that comes from conversations or agent sessions,
not from vault files. Vault files are indexed by the indexer.

### MCP Config (auto-setup):

For Claude Code at `~/.claude.json` or `~/.claude/mcp-config.json`:

```json
{
  "mcpServers": {
    "secondbrain": {
      "type": "stdio",
      "command": "node",
      "args": ["/Users/<you>/ClaudeOS/secondbrain-engine/dist/mcp-server/index.js"],
      "env": {
        "SQLITE_PATH": "/Users/<you>/.local/share/secondbrain/brain.db",
        "OLLAMA_HOST": "http://localhost:11434",
        "VAULT_PATH": "/Users/<you>/SecondBrain"
      }
    }
  }
}
```

---

## 7. Vault Indexer

### What it does:

1. Walks the vault directory tree
2. Skips excluded paths (Archive, .obsidian, .store, MOCs, Templates, node_modules)
3. For each .md file:
   a. Reads content and frontmatter
   b. Computes a content hash (for change detection)
   c. Checks if an entry with this `source` path already exists
   d. If new or changed: embeds and upserts into database
   e. If deleted from vault: removes from database
4. Logs indexing operations

### When it runs:

- **On demand**: via CLI (`secondbrain reindex`) or MCP tool (`reindex`)
- **On MCP server startup**: quick delta check (only changed files)

v0 does NOT include a file watcher daemon. You run reindex manually or it happens
when you start a Claude Code session. A file watcher (fsevents) is a v1 enhancement.

### Frontmatter parsing:

The indexer reads YAML frontmatter from markdown files:

```yaml
---
tags: [finance, taxes, 2026]
domain: finance
category: reference
---
```

If frontmatter provides `domain` or `category`, use them. If not, infer from
folder path (see table in section 4.4). Tags from frontmatter are merged with
any tags inferred from folder structure.

---

## 8. CLI

A simple Node.js CLI for manual operations:

```bash
# Reindex the vault
secondbrain reindex

# Search from terminal
secondbrain search "what do I know about 401k contributions"

# Check health
secondbrain health

# Show stats
secondbrain stats
```

Implementation: thin wrapper around the SDK. Not a priority for v0 but
nice to have for debugging and quick lookups outside of Claude Code.

---

## 9. CLAUDE.md for the Vault

This file lives at `~/SecondBrain/CLAUDE.md` and teaches any AI agent
how to interact with the vault:

```markdown
# SecondBrain -- Agent Instructions

## Vault Structure (ACE+PARA hybrid)

- Inbox/           -- Unprocessed captures. Process during weekly review.
- Atlas/MOCs/      -- Maps of Content (navigation files, do not edit directly)
- Atlas/Notes/     -- Atomic evergreen notes
- Atlas/Sources/   -- Book notes, article summaries, references
- Atlas/Templates/ -- Note templates (do not edit)
- Calendar/Daily/  -- Daily notes (YYYY-MM-DD.md)
- Calendar/Weekly-Reviews/ -- Weekly review notes
- Efforts/Active/  -- Current projects with deadlines
- Efforts/Areas/   -- Ongoing responsibilities (Finance, Dev, Health, Learning)
- Efforts/Backlog/ -- Someday/maybe ideas
- Archive/         -- Completed or inactive items

## How to Use the Knowledge Base

You have access to the `secondbrain` MCP server. Use it on every task:

1. **SEARCH FIRST**: Before starting work, call `search` with a query
   describing your task. Check what relevant knowledge already exists.
2. **SAVE WHAT YOU LEARN**: After completing work, call `add` to store
   any decisions, patterns, fixes, or insights discovered during the session.

## Domains

finance, health, dev, personal, learning, general

## Categories

note, decision, reference, insight, procedure, log

## Conventions

- All notes in English
- Dates in ISO 8601 (YYYY-MM-DD)
- Tags are lowercase, hyphenated (e.g., tax-return, blood-work)
- File names use hyphens, not spaces
- Cross-cutting notes go in one folder, linked from multiple MOCs
```

---

## 10. Dependencies

| Package | Purpose |
|---------|---------|
| `better-sqlite3` | SQLite driver for Node.js |
| `sqlite-vec` | Vector search extension for SQLite |
| `drizzle-orm` + `drizzle-orm/better-sqlite3` | ORM for relational queries |
| `zod` | Input validation |
| `@modelcontextprotocol/sdk` | MCP server framework |
| `gray-matter` | YAML frontmatter parsing |
| `glob` or `fast-glob` | File system traversal |
| `commander` | CLI framework |

All of these are well-maintained, production-grade packages. No experimental
dependencies. Total node_modules footprint should be modest.

**Runtime requirements:**
- Node.js >= 20
- Ollama running locally with `nomic-embed-text` model pulled
- macOS (for sqlite-vec native bindings)

---

## 11. Build Order

This is the order Claude Code should build things. Each step should be
working and tested before moving to the next.

### Step 1: Project scaffold

- Initialize the project at `~/ClaudeOS/secondbrain-engine/`
- Set up TypeScript, package.json, tsconfig
- Create the package directory structure

### Step 2: Shared types and constants

- Define TypeScript types for entries, search options, search results
- Define domain/category enums
- Define constants (default paths, model name, dimensions, thresholds)
- Set up Zod validation schemas

### Step 3: Database layer

- Implement database client (better-sqlite3 + sqlite-vec + drizzle)
- Create migration runner with embedded SQL
- Implement the repository layer (CRUD + KNN search)
- Test: create an entry, search for it, update it, delete it

### Step 4: Embedding client

- Implement the Ollama client (embed, health check, model ensure)
- Implement Matryoshka truncation + L2 normalization
- Test: embed a string, verify dimensions are 256

### Step 5: SDK

- Wire repository + embedding client into a service layer
- Implement search (embed query -> KNN -> filter -> rank)
- Implement add (validate -> embed -> insert)
- Implement update (validate -> re-embed if content changed -> update)
- Implement delete
- Test: full round trip -- add entry, search for it semantically

### Step 6: Vault indexer

- Implement markdown file walker with path exclusions
- Implement frontmatter parser (gray-matter)
- Implement domain/category inference from path
- Implement content hashing for change detection
- Implement full reindex and delta reindex
- Test: point at the vault, verify entries appear in DB

### Step 7: MCP server

- Implement MCP server with all tools from section 6
- Register tool schemas with Zod
- Wire to SDK
- Test: configure in Claude Code, run a search

### Step 8: CLI (optional for v0)

- Implement basic commands: reindex, search, health, stats
- Wire to SDK

---

## 12. What Comes After v0

These are NOT part of v0. They're listed so you know where this is going
and so nothing in v0 blocks them.

**v1 enhancements:**
- Two-way sync: LLM writes markdown files into the vault (with correct PARA placement)
- File watcher: auto-reindex on vault changes (fsevents)
- Chunking: split long documents into multiple entries for better search granularity
- LLM-powered classification: use local LLM to assign domain/category during indexing
- Obsidian plugin or Local REST API integration for tighter Obsidian interaction

**v2 enhancements:**
- Plan/task tracking (adapted from CogniStore's plan system)
- Auto-capture hooks for Claude Code sessions
- RAG chat mode: conversational interface that answers questions using vault content
- Cross-reference discovery: surface connections between notes you haven't linked
- Privacy-tiered search: some domains (health, finance) only queryable by local LLM

**v3 enhancements:**
- Integration with the finance pipeline (local LLM extracts -> vector store holds financial knowledge)
- Scheduled maintenance: auto-archive stale drafts, clean up orphan embeddings
- Multi-vault support (if you ever want separate vaults)

---

## 13. Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `SQLITE_PATH` | `~/.local/share/secondbrain/brain.db` | Path to SQLite database |
| `VAULT_PATH` | `~/SecondBrain` | Path to Obsidian vault root |
| `OLLAMA_HOST` | `http://localhost:11434` | Ollama API endpoint |
| `OLLAMA_MODEL` | `nomic-embed-text` | Embedding model name |
| `EMBEDDING_DIMENSIONS` | `256` | Target embedding dimensions |

---

## 14. File Naming and Conventions

- Database file: `brain.db` (inside `~/SecondBrain/.store/`)
- Project name: `secondbrain-engine`
- npm package name: `@secondbrain/engine` (private, not published)
- MCP server name: `secondbrain`
- All source code in TypeScript with ESM modules
- Use `node:` prefix for built-in modules
- Error handling: custom error classes (ConnectionError, EmbeddingError, ValidationError)
