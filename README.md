# Total Wikcall

A local-first personal knowledge engine. SQLite plus sqlite-vec for vector
search, Ollama for embeddings, and a Model Context Protocol server that exposes
the knowledge base to Claude Code (or any MCP client). The name is a portmanteau:
"wiki" plus "recall," with a nod to *Total Recall*. The database is the search
engine; an Obsidian vault is the human interface; they stay in sync.

This is a personal project. It is wired up to one specific workflow (Obsidian
on macOS with a PARA-style folder layout), but the engine is generic enough
that the layout assumptions are isolated to a couple of files.

**Status: work in progress.** The engine, CLI, and MCP server work for my
daily use, but interfaces, folder conventions, and the MCP tool surface can
change without notice. Pin a commit if you want stability.

## Why I built this

I keep most of what I think about in markdown notes. Until recently those notes
were searchable only by filename and the occasional grep. That was fine when I
wrote three notes a week. It stopped being fine when I started writing five a
day across finance, health, side projects, and whatever Claude Code and I were
working on that afternoon. Asking "what did I figure out about 401k Roth
conversions?" would turn into ten minutes of grep, and half the time the answer
was in a note whose filename had nothing to do with the question.

I also wanted Claude Code to be able to ask the same kind of question without
me copy-pasting context into the prompt. If I'm in a session about portfolio
rebalancing, the assistant should be able to look up what I already wrote about
it last quarter, instead of starting from zero every time.

That suggested two things glued together: an embedding-based search index over
my notes, and a way for an LLM agent to query that index during a session. The
Model Context Protocol made the second part tractable. sqlite-vec made the
first part tractable without spinning up a dedicated vector database.

A few choices, and what I traded off for them:

**Local-first, not hosted.** Pinecone, Weaviate, Turbopuffer, and so on are
better at scale, but my whole vault is a few thousand notes and I would rather
not ship them to a third party. sqlite-vec keeps everything in a single
`brain.db` file. Backups are `cp`. The cost is that I get worse recall than a
production vector DB on a billion-document corpus, which I do not have.

**Ollama, not the OpenAI embeddings API.** I went back and forth on this. The
OpenAI embeddings are better, especially `text-embedding-3-large`. But running
locally meant I could index aggressively without watching a meter, and I could
keep notes about things I'd rather not put through someone else's API. I use
`nomic-embed-text` (768 dimensions, truncated to 256 via Matryoshka, L2
normalized). The truncation cuts storage by a third and the recall hit is
small enough that I have not noticed it for personal-vault sized data.

**Pair it with an MCP server.** The engine on its own is just `total-wikcall
search "..."` from a terminal. That is useful, but the real unlock is letting
Claude Code call `search`, `findConnections`, `writeNote`, and friends as tools
during a conversation. It changes the assistant from "reads what you paste" to
"reads what you've already written," which compounds over months.

A couple of things I did not expect:

The database has to live outside the vault. My Obsidian vault is in iCloud
Drive, which corrupted the SQLite WAL file the first time I tried colocating
them. The fix is two characters in a path constant, but the bug took an
afternoon to track down. The default DB path is now `~/.local/share/total-wikcall/`,
not the vault.

Two-way sync against a markdown file with checkboxes is harder than it looks.
A user editing a plan note in Obsidian will trigger several rapid `change`
events, sometimes with partial content. The current debounce plus content-hash
plus task-deduplication setup is the third version. The first two had race
conditions where a checked box would flip back to unchecked because Obsidian
saved a stale buffer.

## Architecture

```
Obsidian vault (markdown files)
        |
        |  chokidar watcher (live) or fast-glob (one-shot reindex)
        v
   gray-matter frontmatter parser + H1/H2 chunker (1500-char paragraph fallback)
        |
        v
   Ollama /api/embed (nomic-embed-text, 768d -> 256d Matryoshka, L2 normalized)
        |
        v
   SQLite + sqlite-vec  (~/.local/share/total-wikcall/brain.db)
   - entries table (one row per chunk)
   - entry_embeddings vec0 virtual table (cosine distance)
   - plans + plan_tasks tables
        |
        |  queried via
        v
   TotalWikcall SDK (packages/sdk)
        |
        +--> CLI (commander):     reindex, search, health, stats, watch, ...
        |
        +--> MCP server (stdio):  18 tools, used by Claude Code and other clients
```

Each file maps to one or more rows in `entries`, linked by `parent_source` and
`chunk_index`. Chunks are produced by splitting on H1/H2 headings, with a
1500-character paragraph fallback for unstructured notes. Each chunk gets its
own embedding.

The watcher and the MCP server share a process at runtime: the server boots,
starts the watcher, and exposes tools that read and write through the same
SDK. Plans created in Obsidian (markdown files with `category: plan` in
frontmatter) are auto-registered and their checkboxes sync back to the
`plan_tasks` table. When all boxes are checked, the watcher rewrites
`status: completed` and moves the file to `4-Archive/`.

## What's in the box

Engine capabilities (`packages/sdk`):

- Add, update, delete knowledge entries with embeddings.
- Cosine-similarity vector search with optional filters (domain, category, tags).
- Cross-reference discovery (`findConnections`): given a note or a query, find
  semantically related notes, classified as same-domain, cross-domain, or
  shared-tag connections.
- Vault-wide connections report, deduplicated at the file level.
- Plan and task tracking with two-way sync to markdown checkboxes.

CLI commands (`packages/cli`):

- `reindex` - walk the vault, chunk, embed, upsert.
- `search "<query>"` - semantic search with optional `--domain` and `--category` filters.
- `watch` - long-lived chokidar watcher that reindexes on change.
- `connections-report` - generate a markdown report of the strongest
  cross-references and write it to `0-Inbox/`.
- `health`, `stats`.

MCP tools (`packages/mcp-server`, 18 total):

- Read: `search`, `listTags`, `listDomains`, `healthCheck`, `findConnections`.
- Write: `add`, `update`, `delete`, `reindex`, `writeNote`, `updateNote`.
- Plans/tasks: `createPlan`, `listPlans`, `getPlan`, `addTask`, `completeTask`,
  `completePlan`, `archivePlan`.

Everything assumes a vault under `~/Wikcall/` (override with `VAULT_PATH`).
Auto-placement for `writeNote` follows a PARA-ish layout: `1-Atlas/Sources`
for references, `1-Atlas/Notes` for decisions and insights, `2-Calendar/Daily`
for logs, `3-Efforts/Areas/{Finance,Health,Projects,Work,Learning}` for
domain-specific notes, `3-Efforts/Active/` for plans, `4-Archive/` for
completed plans.

## Vault conventions

The engine assumes a vault that follows a PARA-ish layout with frontmatter
keys it recognizes. None of these are runtime requirements, but
auto-placement and metadata inference produce better results when the vault
matches the conventions below.

### Directory layout

```
Wikcall/
  0-Inbox/                  connections-report and untriaged captures
  1-Atlas/
    Notes/                  decisions, insights
    Sources/                references, procedures
    MOCs/                   not indexed
    Templates/              not indexed
  2-Calendar/
    Daily/                  daily notes, YYYY-MM-DD.md
  3-Efforts/
    Active/                 active plans
    Areas/
      Finance/  Health/  Projects/  Work/  Learning/
  4-Archive/                completed plans, not indexed
```

### Frontmatter

Recognized keys, in the order I keep them:

- `tags`: array of lowercase strings.
- `created`, `updated`: ISO 8601 timestamps.
- `domain`: one of `finance`, `health`, `dev`, `work`, `personal`, `learning`, `general`.
- `category`: one of `note`, `decision`, `reference`, `insight`, `procedure`, `log`, `plan`.
- `status`: for plans only. One of `active`, `completed`, `archived`.
- `source`: free-form. Conventionally `agent:claude-code` for notes written by an MCP client.

If a key is missing, the engine infers it from the file path (see
`packages/indexer/indexer.ts`, function `inferMetadata`).

### Obsidian plugins I use

These are not required by the engine. They are what I run to make the human
side of the workflow nicer:

- **Templater**: scaffolds new notes with frontmatter and date logic. Makes
  it easy to create a plan or daily note with the shape the engine expects.
- **Calendar**: sidebar UI for jumping to daily notes. Produces date-stamped
  files in `2-Calendar/Daily/` that match the `YYYY-MM-DD.md` convention.
- **Update time on edit**: auto-writes the `updated:` frontmatter field on
  save, so the engine sees an accurate last-edit time without me thinking
  about it.

The engine itself has no plugin dependencies. It works against any Obsidian
vault that follows the directory and frontmatter conventions above.

## Requirements

- Node 20 or newer.
- Ollama running locally (defaults to `http://localhost:11434`).
- The `nomic-embed-text` model pulled into Ollama.
- macOS or Linux. Untested on Windows; the vault path defaults assume a Unix
  home directory layout.

## Setup

```bash
# Install Ollama and pull the embedding model.
brew install ollama
ollama serve &
ollama pull nomic-embed-text

# Build the engine.
git clone https://github.com/aguilfoyle/total-wikcall.git
cd total-wikcall
npm install
npm run build

# Point at your vault and run a one-shot reindex.
export VAULT_PATH="$HOME/Wikcall"   # or wherever your vault lives
node dist/cli/index.js health
node dist/cli/index.js reindex
```

The first reindex embeds every markdown file in the vault. Subsequent
reindexes skip files whose content hash has not changed.

## Usage

### CLI

```bash
# Semantic search.
node dist/cli/index.js search "401k contribution limits" --limit 5

# Watch the vault for changes (long-lived).
node dist/cli/index.js watch

# Stats and health.
node dist/cli/index.js stats
node dist/cli/index.js health
```

### MCP server in Claude Code

Add this to your Claude Code MCP config (`~/.claude.json` or via
`claude mcp add`):

```json
{
  "mcpServers": {
    "total-wikcall": {
      "command": "node",
      "args": ["/absolute/path/to/total-wikcall/dist/mcp-server/index.js"],
      "env": {
        "VAULT_PATH": "/Users/you/Wikcall"
      }
    }
  }
}
```

Once connected, Claude Code can call the tools directly. For example:

```
You: What do I already know about portfolio rebalancing?
Claude: [calls mcp__total-wikcall__search with query "portfolio rebalancing"]
        Found 4 notes. The most relevant is "2026 rebalancing plan" in
        3-Efforts/Areas/Finance, which lists your target allocation and
        the tax-lot rules you wrote down last quarter...
```

The same server also runs the file watcher, so notes written through
`writeNote` and notes edited in Obsidian both get re-indexed without
restarting anything.

## Status and limitations

What works:

- One-shot and incremental reindex of a several-thousand-note vault.
- The 18 MCP tools have integration tests, gated on Ollama being reachable.
- Two-way plan/task sync (Obsidian checkbox <-> SQLite) including
  auto-archive on completion.
- Cross-reference discovery, with file-level deduplication so the report
  does not list ten chunk-level matches inside the same pair of files.

What is rough:

- Tests require a live Ollama instance with `nomic-embed-text`. There is no
  mock embedding client. Tests that need embeddings skip themselves if
  Ollama is not reachable, which means CI without Ollama exercises maybe
  half the surface area.
- Auto-placement and domain inference are tuned to my folder layout. If
  your vault uses a different convention, you will want to edit
  `packages/indexer/indexer.ts` (the `inferMetadata` function) and
  `packages/indexer/vault-writer.ts` (`getAutoPlacement`).
- Embeddings are 256d Matryoshka-truncated. That is enough for personal
  vaults; do not expect production-grade recall on a million-document corpus.
- No reranker. The KNN result is what you get.

What is not built:

- Hybrid search (vector + BM25). Right now it is pure vector.
- Incremental embeddings on partial file edits. The whole file gets
  re-chunked and re-embedded on any change.
- A web UI. Obsidian is the UI.

## License

[MIT](LICENSE).
