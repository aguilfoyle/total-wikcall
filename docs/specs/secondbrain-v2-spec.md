# SecondBrain v2 -- Specification

> Adds cross-reference discovery and plan/task tracking to the
> existing v1 engine.

**Prerequisite:** v1 is complete and working. Two-way sync (writeNote,
updateNote), chunking, and file watcher are all functional.

---

## 1. What This Adds

Two features, built in this order:

1. **Cross-reference discovery** -- Surface hidden connections between unlinked notes via embedding similarity
2. **Plan/task tracking** -- Create and manage project plans with task lists as markdown files in the vault

---

## 2. Feature 1: Cross-Reference Discovery

Three layers, built incrementally: an MCP tool, a search enhancement,
and a weekly background report.

### 2.1 MCP Tool: findConnections

**findConnections**
```
Input:
  noteId?: string           -- UUID of an entry to find connections for
  query?: string            -- Or provide text to find connections for
  limit?: number            -- Max connections to return, default 5
  threshold?: number        -- Min similarity, default 0.5 (higher than search default)
  excludeSameSource?: bool  -- Skip chunks from the same file, default true

Output: JSON array of { entry, similarity, connectionType }
```

At least one of `noteId` or `query` is required.

**How it works:**

1. If `noteId` is provided, fetch that entry's embedding from the database.
   If `query` is provided, generate an embedding via Ollama.
2. Run KNN search against all entries (same as regular search).
3. Filter out: the source entry itself, chunks from the same parent file
   (if excludeSameSource is true), and results below the threshold.
4. For each result, determine `connectionType` based on metadata overlap:
   - `"same-domain"` -- both entries share the same domain
   - `"cross-domain"` -- entries are in different domains (most interesting)
   - `"same-tags"` -- entries share one or more tags
5. Sort by similarity descending, return top N.

**Why the 0.5 default threshold:** Regular search uses 0.3 because you
want broad results. Connections should be genuinely related, not just
vaguely similar, so the bar is higher.

### 2.2 Search Enhancement: Related Notes

Update the existing `search` MCP tool to optionally include a
`relatedNotes` section in its response.

**Updated search output:**
```json
{
  "results": [
    { "entry": {...}, "similarity": 0.85 }
  ],
  "relatedNotes": [
    {
      "entry": {...},
      "similarity": 0.62,
      "relatedTo": "Annual Physical - March 2026",
      "connectionType": "cross-domain"
    }
  ]
}
```

**How it works:**

After the normal search returns results, take the top result's embedding
and run a secondary KNN search to find notes related to that top result
but NOT already in the search results. This surfaces "you searched for X,
and your top result is connected to Y which you might not have thought of."

**Add a parameter to search:**
```
includeRelated?: boolean    -- Default false (opt-in to avoid extra latency)
```

When Claude Code or the user wants deeper exploration, they pass
`includeRelated: true`. Otherwise search behaves exactly as before.

### 2.3 Background Job: Weekly Connections Report

A scheduled job that scans the entire vault for highly similar but
unlinked notes and writes a report to the Inbox.

**What it produces:**

A markdown file at `0-Inbox/connections-report-YYYY-MM-DD.md`:

```markdown
---
tags: [system, connections]
domain: general
category: reference
created: 2026-04-07
source: agent:secondbrain-discovery
---
# Connections Report -- 2026-04-07

Found 8 potential connections across your vault.

## Cross-Domain Connections

These notes are in different domains but semantically related.

### Cholesterol Management <-> Meal Prep Budget
- **health:** Annual Physical - March 2026 (3-Efforts/Areas/Health/)
- **finance:** Meal Prep Budget (3-Efforts/Areas/Finance/)
- **Similarity:** 64%
- **Why:** Both discuss dietary changes and their practical implications

### [more connections...]

## Within-Domain Connections

These notes are in the same domain but not linked to each other.

### [connections...]
```

**How it works:**

1. Load all entry embeddings from the database
2. For each entry, find its top 3 most similar entries (excluding same-source chunks)
3. Filter to pairs above 0.5 similarity
4. Deduplicate (A->B and B->A are the same connection)
5. Group by cross-domain vs within-domain
6. Sort by similarity descending
7. Write the report using the writeNote tool from v1

**Scheduling:**

Run via the existing launchd/Automator infrastructure. Once per week
(Sunday morning). Add a new CLI command:

```bash
node dist/cli/index.js connections-report
```

The launchd plist runs this weekly. If the vault has fewer than 10 entries,
skip the report (not enough data for meaningful connections).

**Performance consideration:**

For N entries, finding all pairwise similarities is O(N^2). For a personal
vault with a few hundred entries, this takes seconds. For thousands of
entries, batch the KNN queries. Don't load all embeddings into memory
at once -- use sqlite-vec's MATCH operator per entry.

---

## 3. Feature 2: Plan/Task Tracking

Plans are markdown files in `3-Efforts/Active/` with checkbox task lists.
They're tracked in both the vault (human-readable) and the database
(searchable, queryable).

### 3.1 Database Changes

New migration:

```sql
-- v2.0.0: Plan tracking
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
```

Deliberately simpler than CogniStore: no priority field, no status
lifecycle (pending/in_progress/completed), no plan relations. Tasks are
either done (1) or not done (0). Plans are active, completed, or archived.

### 3.2 Plan Markdown Format

Plans live in `3-Efforts/Active/` as markdown files:

```markdown
---
tags: [project, dev]
domain: dev
category: plan
status: active
created: 2026-04-01
source: agent:claude-code
---
# Build SecondBrain v2

Implement cross-reference discovery and plan tracking.

## Tasks
- [x] Design the cross-reference MCP tool
- [x] Implement embedding comparison logic
- [ ] Add related notes to search results
- [ ] Build plan/task MCP tools
- [ ] Write weekly connections report job
```

### 3.3 Vault <-> Database Sync

**Creating a plan:** The MCP tool writes the markdown file to
`3-Efforts/Active/`, then creates the plan and tasks in the database.
The plan's `source` field points to the vault file.

**Updating from Claude Code:** MCP tools update the database AND
rewrite the markdown file to reflect changes.

**Updating from Obsidian:** The file watcher detects changes to plan
files. When a plan markdown file is modified, the watcher:
1. Parses the frontmatter for status changes
2. Parses the `## Tasks` section for checkbox changes
3. Updates the database to match

**Checkbox parsing:** A line matching `- [x] description` is completed.
A line matching `- [ ] description` is not completed. Match tasks by
description text (since task IDs aren't visible in markdown).

**Completion detection:** If all tasks in a plan are checked off in
Obsidian, the file watcher auto-updates the plan status to `completed`
in both the database and the frontmatter.

**Archiving:** When a plan is marked `completed` or `archived`, the
plan file should be moved from `3-Efforts/Active/` to `4-Archive/`.
This can be triggered via MCP tool or done manually in Obsidian.

### 3.4 MCP Tools

**createPlan**
```
Input:
  title: string             -- Plan title (required)
  content: string           -- Plan description/context (required)
  domain?: string           -- Default "general"
  tags?: string[]           -- Tags
  tasks?: string[]          -- Array of task descriptions

Output: { plan, tasks, path }
```

Creates the plan in the database, writes the markdown file to
`3-Efforts/Active/`, and returns the plan with its tasks.

**listPlans**
```
Input:
  status?: string           -- Filter by status (active, completed, archived)
  domain?: string           -- Filter by domain

Output: JSON array of plans with task counts and completion percentage
```

**getPlan**
```
Input:
  planId: string            -- UUID of the plan

Output: Plan with all tasks
```

**addTask**
```
Input:
  planId: string            -- UUID of the plan
  description: string       -- Task description

Output: Updated plan with all tasks
```

Adds the task to the database and appends it to the markdown file's
task list.

**completeTask**
```
Input:
  planId: string            -- UUID of the plan
  taskDescription: string   -- Match by description text

Output: Updated plan with all tasks
```

Marks the task as completed in the database and updates the checkbox
in the markdown file from `- [ ]` to `- [x]`.

**completePlan**
```
Input:
  planId: string

Output: Updated plan
```

Marks all incomplete tasks as done, sets plan status to `completed`,
updates the markdown frontmatter, and moves the file to `4-Archive/`.

**archivePlan**
```
Input:
  planId: string

Output: { archived: true, movedTo: "4-Archive/..." }
```

Moves the plan file to `4-Archive/` and updates status.

---

## 4. Build Order

### Step 1: Cross-reference MCP tool

- Implement `findConnections` tool
- Wire to existing embedding search with higher threshold
- Add connectionType classification (same-domain, cross-domain, same-tags)
- Test: ask Claude Code "find connections for my cholesterol note",
  verify it surfaces related notes from other domains

### Step 2: Search enhancement

- Add `includeRelated` parameter to search tool
- Implement secondary KNN search on top result
- Test: search with includeRelated true, verify related notes appear
  that aren't in the main results

### Step 3: Connections report

- Add CLI command `connections-report`
- Implement pairwise similarity scan with deduplication
- Write report as markdown via writeNote
- Set up weekly launchd schedule
- Test: run manually, verify report appears in 0-Inbox with meaningful connections

### Step 4: Plan database layer

- Add migration for plans and plan_tasks tables
- Implement plan repository (CRUD for plans and tasks)
- Test: create plan, add tasks, complete tasks, verify in sqlite3

### Step 5: Plan MCP tools

- Implement createPlan, listPlans, getPlan, addTask, completeTask,
  completePlan, archivePlan
- Each tool writes/updates both database AND markdown file
- Test: create a plan via Claude Code, verify markdown appears in
  3-Efforts/Active/ with correct format

### Step 6: Plan sync from Obsidian

- Update file watcher to detect plan files (category: plan in frontmatter)
- Implement checkbox parser for task status sync
- Implement auto-completion when all tasks checked
- Test: check off a task in Obsidian, wait for watcher, verify
  database reflects the change

---

## 5. Updated MCP Tools (complete list after v2)

### Read tools:
- `search` (updated -- now supports includeRelated)
- `findConnections` (NEW)
- `listTags` (existing)
- `listDomains` (existing)
- `listPlans` (NEW)
- `getPlan` (NEW)
- `healthCheck` (existing)

### Write tools:
- `add` (existing)
- `update` (existing)
- `delete` (existing)
- `reindex` (existing)
- `writeNote` (existing)
- `updateNote` (existing)
- `createPlan` (NEW)
- `addTask` (NEW)
- `completeTask` (NEW)
- `completePlan` (NEW)
- `archivePlan` (NEW)

---

## 6. What NOT to Build

- No auto-capture hooks (v3)
- No RAG chat with local LLM (v3)
- No privacy-tiered search (v3)
- No Obsidian plugin (v3)
- No task priorities or complex status lifecycle
- No plan-to-knowledge relations (CogniStore feature, not needed yet)
- No plan deduplication (CogniStore feature, not needed yet)

---

## 7. Environment Variables (unchanged from v1)

No new environment variables in v2.
