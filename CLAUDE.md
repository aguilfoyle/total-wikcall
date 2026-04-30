# Total Wikcall -- Codebase Instructions

## Project Structure

Single TypeScript package with ESM modules.

```
packages/
  shared/      -- Types, constants, Zod validation, custom errors
  core/        -- SQLite + sqlite-vec database, migrations, repositories (CRUD + KNN search, plans + tasks)
  embeddings/  -- Ollama embedding client, Matryoshka truncation, L2 normalization
  sdk/         -- Public service layer (TotalWikcall facade tying core + embeddings together)
  indexer/     -- Vault file walker, frontmatter parser, domain/category inference, chunking, file watcher, vault writer, plan writer
  mcp-server/  -- MCP server with 18 tools for Claude Code (search, write, plan/task, connections)
  cli/         -- CLI commands: reindex, search, health, stats, connections-report, watch
```

## Key Commands

```bash
npm run build    # TypeScript compilation
npm test         # Run all tests (requires Ollama with nomic-embed-text)
npx tsx packages/cli/index.ts health           # Check DB + Ollama status
npx tsx packages/cli/index.ts reindex          # Reindex the vault
npx tsx packages/cli/index.ts search "query"   # Semantic search
npx tsx packages/cli/index.ts watch            # Long-lived file watcher
```

## Architecture Decisions

- Database lives at `~/.local/share/total-wikcall/brain.db` by default, **outside the vault**. iCloud-synced folders corrupt SQLite WAL files; keep the database on a local path.
- Embeddings: `nomic-embed-text` via Ollama, 768d truncated to 256d (Matryoshka), L2-normalized. Vector table uses `distance_metric=cosine`.
- Files are chunked by H1/H2 headings (with paragraph fallback at 1500 chars). Each chunk gets its own embedding and DB row, linked via `parent_source` and `chunk_index`.
- The file watcher runs inside the MCP server process and is also available as a standalone CLI command.
- Plans created in Obsidian (markdown files with `category: plan` frontmatter) are auto-registered. When all checkboxes flip to `[x]`, the watcher rewrites the frontmatter `status: completed` and moves the file to `4-Archive/`.
- Frontmatter property order: `tags, created, updated, domain, category, source`.

## Environment Variables

- `SQLITE_PATH` -- database location (default: `~/.local/share/total-wikcall/brain.db`)
- `VAULT_PATH` -- Obsidian vault root (default: `~/Wikcall`)
- `OLLAMA_HOST` -- Ollama endpoint (default: `http://localhost:11434`)
- `OLLAMA_MODEL` -- embedding model (default: `nomic-embed-text`)

## Conventions

- Use `node:` prefix for built-in modules
- All source in TypeScript with ESM
- Custom error classes: `ConnectionError`, `EmbeddingError`, `ValidationError`
- Tags are lowercase, hyphenated
- Dates in ISO 8601

## Behavioral Rules

- **Never skip MCP tool calls based on conversation memory.** When the user asks to modify a vault note (add tags, append content, etc.), always call the tool. The file may have been edited in Obsidian since the last tool call. Let the code handle deduplication.
