import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import node_fs from 'node:fs';
import node_path from 'node:path';
import node_os from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { TotalWikcall } from '../sdk/index.js';
import { createMcpServer } from './server.js';

function tmpDbPath(): string {
  return node_path.join(node_os.tmpdir(), `tw-mcp-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}

function tmpDir(): string {
  const dir = node_path.join(node_os.tmpdir(), `tw-mcp-vault-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  node_fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe('MCP Server', () => {
  let brain: TotalWikcall;
  let client: Client;
  let dbPath: string;
  let vaultDir: string;
  let ollamaAvailable = false;

  beforeEach(async () => {
    dbPath = tmpDbPath();
    vaultDir = tmpDir();
    brain = new TotalWikcall({ dbPath });

    const health = await brain.healthCheck();
    ollamaAvailable = health.ollama.ok;

    const server = createMcpServer(brain, vaultDir);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    client = new Client({ name: 'test-client', version: '1.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    brain.close();
    try { node_fs.unlinkSync(dbPath); } catch {}
    try { node_fs.unlinkSync(dbPath + '-wal'); } catch {}
    try { node_fs.unlinkSync(dbPath + '-shm'); } catch {}
    node_fs.rmSync(vaultDir, { recursive: true, force: true });
  });

  it('lists all 18 tools', async () => {
    const { tools } = await client.listTools();
    const names = tools.map(t => t.name).sort();
    assert.deepEqual(names, [
      'add', 'addTask', 'archivePlan', 'completePlan', 'completeTask',
      'createPlan', 'delete', 'findConnections', 'getPlan', 'healthCheck',
      'listDomains', 'listPlans', 'listTags', 'reindex', 'search',
      'update', 'updateNote', 'writeNote',
    ]);
    assert.equal(tools.length, 18);
  });

  it('read tools have readOnlyHint annotation', async () => {
    const { tools } = await client.listTools();
    const readTools = ['search', 'listTags', 'listDomains', 'healthCheck', 'findConnections', 'listPlans', 'getPlan'];
    for (const name of readTools) {
      const tool = tools.find(t => t.name === name);
      assert.ok(tool, `Tool ${name} not found`);
      assert.equal(tool!.annotations?.readOnlyHint, true, `${name} should have readOnlyHint: true`);
    }
  });

  it('write tools have readOnlyHint false', async () => {
    const { tools } = await client.listTools();
    const writeTools = ['add', 'update', 'delete', 'reindex'];
    for (const name of writeTools) {
      const tool = tools.find(t => t.name === name);
      assert.ok(tool, `Tool ${name} not found`);
      assert.equal(tool!.annotations?.readOnlyHint, false, `${name} should have readOnlyHint: false`);
    }
  });

  it('healthCheck reports db and ollama status', async () => {
    const result = await client.callTool({ name: 'healthCheck', arguments: {} });
    const health = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    assert.equal(health.db, true);
    assert.ok('ollama' in health);
  });

  it('listTags returns empty initially', async () => {
    const result = await client.callTool({ name: 'listTags', arguments: {} });
    assert.deepEqual(JSON.parse((result.content as Array<{ text: string }>)[0].text), []);
  });

  it('listDomains returns empty initially', async () => {
    const result = await client.callTool({ name: 'listDomains', arguments: {} });
    assert.deepEqual(JSON.parse((result.content as Array<{ text: string }>)[0].text), []);
  });

  it('add returns full entry with agent:claude-code source (requires Ollama)', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    const result = await client.callTool({
      name: 'add',
      arguments: { title: 'Test', content: 'Test content', domain: 'dev' },
    });
    const entry = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    assert.ok(entry.id);
    assert.equal(entry.title, 'Test');
    assert.equal(entry.content, 'Test content');
    assert.equal(entry.source, 'agent:claude-code');
    assert.equal(entry.domain, 'dev');
    assert.ok(entry.created_at);
  });

  it('full round trip: add, search, update, delete (requires Ollama)', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    // Add
    const addResult = await client.callTool({
      name: 'add',
      arguments: { title: 'MCP Test', content: 'Testing the MCP server', tags: ['test'] },
    });
    const added = JSON.parse((addResult.content as Array<{ text: string }>)[0].text);
    assert.ok(added.id);

    // Search
    const searchResult = await client.callTool({
      name: 'search',
      arguments: { query: 'MCP server testing' },
    });
    const results = JSON.parse((searchResult.content as Array<{ text: string }>)[0].text);
    assert.ok(results.length > 0);
    assert.equal(results[0].id, added.id);

    // Update -- returns full entry
    const updateResult = await client.callTool({
      name: 'update',
      arguments: { id: added.id, title: 'Updated MCP Entry' },
    });
    const updated = JSON.parse((updateResult.content as Array<{ text: string }>)[0].text);
    assert.equal(updated.title, 'Updated MCP Entry');
    assert.equal(updated.version, 2);
    assert.ok(updated.content); // full entry returned

    // Delete -- returns { deleted: true, id }
    const deleteResult = await client.callTool({
      name: 'delete',
      arguments: { id: added.id },
    });
    const deleted = JSON.parse((deleteResult.content as Array<{ text: string }>)[0].text);
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.id, added.id);
  });

  it('delete returns error for nonexistent entry', async () => {
    const result = await client.callTool({
      name: 'delete',
      arguments: { id: '00000000-0000-0000-0000-000000000000' },
    });
    assert.equal(result.isError, true);
  });

  it('update returns error for nonexistent entry', async () => {
    const result = await client.callTool({
      name: 'update',
      arguments: { id: '00000000-0000-0000-0000-000000000000', title: 'nope' },
    });
    assert.equal(result.isError, true);
  });

  it('reindex returns { indexed, removed, unchanged } (requires Ollama)', async () => {
    if (!ollamaAvailable) { console.log('  Skipping: Ollama unavailable'); return; }

    const filePath = node_path.join(vaultDir, 'Inbox', 'test-note.md');
    node_fs.mkdirSync(node_path.dirname(filePath), { recursive: true });
    node_fs.writeFileSync(filePath, '# Test Note\nContent for reindex test');

    const result = await client.callTool({ name: 'reindex', arguments: {} });
    const indexResult = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    assert.equal(indexResult.indexed, 1);
    assert.equal(indexResult.removed, 0);
    assert.equal(indexResult.unchanged, 0);
  });
});
