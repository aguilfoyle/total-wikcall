# SecondBrain v1 -- Specification

> Adds two-way sync, document chunking, and a file watcher to the
> existing v0 engine.

**Prerequisite:** v0.2 is complete and working. MCP server is connected to
Claude Code. Background reindexer runs via launchd. Semantic search works
across all domains.

---

## 1. What This Adds

Three features, built in this order:

1. **Two-way sync** -- Claude Code can create and update markdown files in the Obsidian vault
2. **Chunking** -- Long documents are split into multiple entries for better search granularity
3. **File watcher** -- Real-time auto-reindex when vault files change (replaces the 10-min timer)

---

## 2. Feature 1: Two-Way Sync

### What it does:

A new MCP tool called `writeNote` that creates or updates a markdown file
in the Obsidian vault, then indexes it into the database. Claude Code can
now capture knowledge as proper vault notes, not just database entries.

### New MCP tool:

**writeNote**
```
Input:
  title: string             -- Note title (becomes the filename and # heading)
  content: string           -- Markdown body content (everything after the heading)
  domain: string            -- Domain (finance, health, dev, work, personal, learning, general)
  category?: string         -- Category, default "note"
  tags?: string[]           -- Tags for frontmatter
  folder?: string           -- Override auto-placement (relative path from vault root)

Output: { path, indexed, entry }
```

### Auto-placement logic:

If `folder` is not provided, the tool places the file based on domain
and category:

| Domain | Category | Placement |
|--------|----------|-----------|
| finance | any | `3-Efforts/Areas/Finance/` |
| health | any | `3-Efforts/Areas/Health/` |
| dev | any | `3-Efforts/Areas/Projects/` |
| work | any | `3-Efforts/Areas/Work/` |
| general | reference | `1-Atlas/Sources/` |
| general | insight | `1-Atlas/Notes/` |
| general | log | `2-Calendar/Daily/` |
| general | note | `1-Atlas/Notes/` |
| any | decision | `1-Atlas/Notes/` |
| any | procedure | `1-Atlas/Sources/` |

If the target folder doesn't exist, create it.

### File format:

The tool writes standard markdown with YAML frontmatter:

```markdown
---
tags: [finance, taxes, 2026]
domain: finance
category: decision
created: 2026-04-01
source: agent:claude-code
---
# Title Goes Here

Content goes here...
```

### Filename rules:

- Lowercase, hyphenated: "401k Contribution Strategy" becomes `401k-contribution-strategy.md`
- No special characters except hyphens
- If file already exists at target path, update it in place (overwrite content, preserve created date in frontmatter, update an `updated` field)
- Max 60 characters for filename (truncate at word boundary)

### After writing:

The tool immediately embeds and upserts the entry into the database.
The file is now searchable via MCP and visible in Obsidian.

### Update existing note tool:

**updateNote**
```
Input:
  path: string              -- Relative vault path (e.g., "3-Efforts/Areas/Finance/budget-2026.md")
  content?: string          -- New content (replaces body, keeps frontmatter)
  appendContent?: string    -- Append to existing content instead of replacing
  tags?: string[]           -- Replace tags in frontmatter
  addTags?: string[]        -- Add tags without replacing existing ones

Output: { path, indexed, entry }
```

This is for modifying existing vault files. The tool reads the current file,
applies changes, writes it back, and re-indexes.

---

## 3. Feature 2: Chunking

### What it does:

Long markdown files are split into multiple database entries so that
search can match specific sections rather than just the first 2000
characters of a long document.

### Chunking strategy:

**Split by headings.** Each H1 or H2 section becomes its own entry.
If a file has no headings, fall back to splitting at ~1500 characters
on paragraph boundaries.

Example: a file with this structure:

```markdown
# Main Title
Intro paragraph...

## Section A
Content about A...

## Section B
Content about B...
```

Produces 3 entries:
1. Title: "Main Title", content: "Intro paragraph..."
2. Title: "Main Title > Section A", content: "Content about A..."
3. Title: "Main Title > Section B", content: "Content about B..."

### Database changes:

Add two columns to the entries table:

```sql
ALTER TABLE entries ADD COLUMN chunk_index INTEGER NOT NULL DEFAULT 0;
ALTER TABLE entries ADD COLUMN parent_source TEXT;
```

- `chunk_index`: position of this chunk within the source file (0, 1, 2...)
- `parent_source`: same as `source` for all chunks from the same file

When a file is reindexed, delete ALL existing chunks for that source
before re-chunking. This avoids orphaned chunks when headings change.

### Minimum chunk size:

Don't create a chunk for sections shorter than 100 characters.
Merge short sections with the previous chunk instead.

### Search result display:

When search returns a chunk, the MCP response should include both the
chunk title and the source file path so Claude Code knows where it
came from.

### Frontmatter handling:

Frontmatter (tags, domain, category) applies to ALL chunks from a file.
Each chunk inherits the parent file's metadata.

---

## 4. Feature 3: File Watcher

### What it does:

Watches the vault directory for file changes and automatically
reindexes affected files in near-real-time. Replaces the 10-minute
launchd timer for most use cases.

### Implementation:

Use `chokidar` (Node.js file watching library) or native `fs.watch`
with a debounce. Watch for:

- File created (`.md` files only)
- File modified
- File deleted
- File renamed/moved

### Debouncing:

Obsidian and iCloud both trigger multiple filesystem events for a
single save. Debounce with a 2-second window: after the last event
for a given file, process it.

### What happens on each event:

| Event | Action |
|-------|--------|
| Created | Embed and insert entry (apply chunking) |
| Modified | Delete old entries for this source, re-chunk, re-embed, re-insert |
| Deleted | Delete all entries with this source path |
| Renamed | Delete entries for old path, index at new path |

### Running as a service:

The file watcher runs as part of the MCP server process. When Claude
Code starts, the MCP server starts, and the watcher starts with it.

BUT: The file watcher should ALSO run independently via the existing
launchd service so that files are indexed even when Claude Code isn't
running. Update the launchd Automator app to run a long-lived watcher
process instead of a periodic reindex.

### iCloud considerations:

iCloud downloads files on demand. The watcher may see placeholder
files (`.icloud` stubs) for files that haven't been downloaded yet.
Skip any file ending in `.icloud`. Only index real `.md` files.

### Exclusions:

Same as the existing indexer: skip `.obsidian/`, `4-Archive/`,
`1-Atlas/Templates/`, `1-Atlas/MOCs/`, `CLAUDE.md`, and any
dotfiles/dotfolders.

### Logging:

Log each index/delete event to `~/.local/share/secondbrain/watcher.log`
with timestamp, event type, and file path. Keep the log rotating
(truncate at 1MB).

---

## 5. Database Migration

Add a migration for `1.0.0` that adds the chunking columns:

```sql
-- v1.0.0: Chunking support
ALTER TABLE entries ADD COLUMN chunk_index INTEGER NOT NULL DEFAULT 0;
ALTER TABLE entries ADD COLUMN parent_source TEXT;
CREATE INDEX IF NOT EXISTS idx_entries_parent ON entries(parent_source);
```

The migration runner from v0 should handle this automatically.

---

## 6. Build Order

### Step 1: Two-way sync

- Implement file writing logic (frontmatter generation, filename sanitization, auto-placement)
- Add `writeNote` MCP tool
- Add `updateNote` MCP tool
- Test: tell Claude Code to create a finance note, verify it appears in Obsidian in the right folder with correct frontmatter
- Test: tell Claude Code to append content to an existing note, verify in Obsidian

### Step 2: Chunking

- Add migration for chunk_index and parent_source columns
- Implement heading-based splitter with paragraph fallback
- Update the indexer to chunk files before embedding
- Update search result formatting to include source file path
- Test: create a long note with multiple H2 sections, search for content in the last section, verify it's found
- Test: reindex and verify no duplicate chunks

### Step 3: File watcher

- Add `chokidar` dependency
- Implement watcher with debouncing and event handling
- Integrate into MCP server startup
- Update launchd service to run watcher instead of periodic reindex
- Handle `.icloud` placeholder files
- Test: save a new note in Obsidian, wait 5 seconds, search for it in Claude Code without manual reindex
- Test: delete a note in Obsidian, verify it disappears from search results

---

## 7. Updated MCP Tools (complete list after v1)

### Read tools:
- `search` (existing)
- `listTags` (existing)
- `listDomains` (existing)
- `healthCheck` (existing)

### Write tools:
- `add` (existing -- for database-only entries without vault files)
- `update` (existing -- for database-only entries)
- `delete` (existing)
- `reindex` (existing)
- `writeNote` (NEW -- creates/updates markdown file in vault + indexes)
- `updateNote` (NEW -- modifies existing vault file + re-indexes)

---

## 8. What NOT to Build

- No plan/task tracking (v2)
- No auto-capture hooks (v2)
- No RAG chat interface (v2)
- No cross-reference discovery (v2)
- No Obsidian plugin (v2)
- No multi-vault support (v3)

---

## 9. Environment Variables (updated)

| Variable | Default | Description |
|----------|---------|-------------|
| `SQLITE_PATH` | `~/.local/share/secondbrain/brain.db` | Path to SQLite database |
| `VAULT_PATH` | `~/SecondBrain` | Path to Obsidian vault root |
| `OLLAMA_HOST` | `http://localhost:11434` | Ollama API endpoint |
| `OLLAMA_MODEL` | `nomic-embed-text` | Embedding model name |
| `EMBEDDING_DIMENSIONS` | `256` | Target embedding dimensions |
