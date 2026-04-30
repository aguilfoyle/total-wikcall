# SecondBrain v0.2 -- MCP Server

> Add an MCP server to secondbrain-engine so Claude Code can search and
> write to the knowledge base during work sessions.

**Prerequisite:** v0 is complete and working. The CLI can reindex the vault
and search returns correct semantic results. The database is at
`~/.local/share/secondbrain/brain.db` and the vault is at `~/SecondBrain/`.

---

## 1. What This Adds

An MCP server that runs over stdio, exposing the existing SDK as tools
that Claude Code can call. After this is done, you'll be able to start
a Claude Code session anywhere and ask "what do I know about X?" and get
semantically relevant results from your vault without manually running CLI commands.

---

## 2. MCP Server Tools

Implement these tools using the `@modelcontextprotocol/sdk` package.
Wire each tool to the existing SDK methods. Validate inputs with Zod.

### Read tools (readOnlyHint: true)

**search**
```
Input:
  query: string             -- Natural language query (required)
  domain?: string           -- Filter by domain (finance, health, dev, etc.)
  category?: string         -- Filter by category (note, decision, reference, etc.)
  tags?: string[]           -- Filter by tags (OR match)
  limit?: number            -- Max results, default 10
  threshold?: number        -- Min similarity 0-1, default 0.3

Output: JSON array of { entry, similarity } sorted by similarity descending
```

**listTags**
```
Input: (none)
Output: JSON array of all unique tags across entries
```

**listDomains**
```
Input: (none)
Output: JSON array of { domain, count } for all domains
```

**healthCheck**
```
Input: (none)
Output: JSON object with database and Ollama connectivity status
```

### Write tools (readOnlyHint: false)

**add**
```
Input:
  title: string             -- Short title (required)
  content: string           -- Full content (required)
  tags?: string[]           -- Tags, default []
  domain?: string           -- Default "general"
  category?: string         -- Default "note"
  source?: string           -- Default "agent:claude-code"

Output: The created entry as JSON
```

This tool is for knowledge captured during Claude Code sessions, not for
vault files. The source field distinguishes agent-created entries from
vault-indexed entries.

**update**
```
Input:
  id: string                -- UUID of entry to update (required)
  title?: string
  content?: string
  tags?: string[]
  domain?: string
  category?: string

Output: The updated entry as JSON, or error if not found
```

If content, title, or tags change, re-embed the entry.

**delete**
```
Input:
  id: string                -- UUID of entry to delete (required)

Output: { deleted: true, id } or error if not found
```

**reindex**
```
Input: (none)
Output: { indexed: number, removed: number, unchanged: number }
```

Triggers a full vault reindex. Useful after adding a bunch of notes
in Obsidian and wanting Claude Code to see them immediately.

---

## 3. Server Setup

### Entry point: `packages/mcp-server/index.ts`

```typescript
// Pseudocode structure -- adapt to match existing project conventions

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
// import SDK from existing packages

async function main() {
  // 1. Initialize the SDK (connects to DB + Ollama)
  // 2. Run a quick delta reindex on startup (only changed files)
  // 3. Create MCP server with name "secondbrain"
  // 4. Register all tools (see section 2)
  // 5. Connect via stdio transport
  // 6. Handle graceful shutdown (SIGINT, SIGTERM)
}
```

### Key behaviors:

- **Delta reindex on startup**: When the MCP server starts (which happens
  when Claude Code launches a session), do a quick check for changed/new/deleted
  files and update the index. This way your latest Obsidian edits are always
  searchable without manually running reindex.

- **Graceful shutdown**: Close the database connection cleanly on SIGINT/SIGTERM.

- **Error handling**: If Ollama is not running, the health check should report
  it clearly. Search should still work for entries already embedded (the DB
  has the data, it just can't embed new queries). Add tool should fail with
  a clear error about Ollama being unavailable.

---

## 4. Claude Code MCP Configuration

After the server is built, add this to `~/.claude.json` (or wherever Claude
Code reads MCP config on your machine):

```json
{
  "mcpServers": {
    "secondbrain": {
      "type": "stdio",
      "command": "node",
      "args": ["/Users/sir-walter/ClaudeOS/secondbrain-engine/dist/mcp-server/index.js"],
      "env": {
        "SQLITE_PATH": "/Users/sir-walter/.local/share/secondbrain/brain.db",
        "OLLAMA_HOST": "http://localhost:11434",
        "VAULT_PATH": "/Users/sir-walter/SecondBrain"
      }
    }
  }
}
```

Note: If there are already other MCP servers configured, merge the
`secondbrain` entry into the existing `mcpServers` object. Do not
overwrite other entries.

---

## 5. Build Steps

### Step 1: Install MCP SDK dependency

Add `@modelcontextprotocol/sdk` to the project dependencies.

### Step 2: Create the MCP server module

Create `packages/mcp-server/index.ts` (or wherever it fits in the
existing project structure). Implement the server with all 8 tools
wired to the SDK.

### Step 3: Add a build target

Make sure the MCP server compiles to `dist/mcp-server/index.js`
(or equivalent) so the Claude Code config can point to it.

### Step 4: Test manually via stdio

Before configuring Claude Code, test the server directly:

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | node dist/mcp-server/index.js
```

This should return the list of registered tools.

### Step 5: Configure Claude Code

Add the MCP config from section 4. Restart Claude Code.

### Step 6: Verify in Claude Code

Open a new Claude Code session and try:

1. "Search my knowledge base for retirement savings" -- should call the
   search tool and return the 401k note
2. "Add a knowledge entry: I learned that pnpm workspaces need a
   pnpm-workspace.yaml file at the root" -- should call the add tool
3. "What domains are in my knowledge base?" -- should call listDomains
4. "Is my knowledge base healthy?" -- should call healthCheck

---

## 6. What NOT to Build

- No two-way markdown sync (v1 feature)
- No file watcher (v1 feature)
- No plan/task tools (v2 feature)
- No auto-capture hooks (v2 feature)
- No MCP resources (just tools for now)

Keep it simple. 8 tools, stdio transport, delta reindex on startup.
