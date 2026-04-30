import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import node_fs from 'node:fs';
import node_path from 'node:path';
import node_os from 'node:os';
import { createDatabase, runMigrations } from './database.js';
import { PlanRepository } from './plan-repository.js';
import type Database from 'better-sqlite3';

describe('PlanRepository', () => {
  let dbPath: string;
  let db: Database.Database;
  let repo: PlanRepository;

  beforeEach(() => {
    dbPath = node_path.join(node_os.tmpdir(), `sb-plan-db-${Date.now()}.db`);
    db = createDatabase(dbPath);
    runMigrations(db);
    repo = new PlanRepository(db);
  });

  afterEach(() => {
    db.close();
    try { node_fs.unlinkSync(dbPath); } catch {}
    try { node_fs.unlinkSync(dbPath + '-wal'); } catch {}
    try { node_fs.unlinkSync(dbPath + '-shm'); } catch {}
  });

  it('creates and retrieves a plan', () => {
    const plan = repo.createPlan({
      title: 'Build Total Wikcall v2',
      content: 'Implement cross-reference discovery and plan tracking.',
      tags: ['project', 'dev'],
      domain: 'dev',
      source: 'vault:3-Efforts/Active/total-wikcall-v2.md',
    });

    assert.ok(plan.id);
    assert.equal(plan.title, 'Build Total Wikcall v2');
    assert.equal(plan.status, 'active');
    assert.equal(plan.domain, 'dev');
    assert.deepEqual(plan.tags, ['project', 'dev']);

    const fetched = repo.getPlan(plan.id);
    assert.ok(fetched);
    assert.equal(fetched!.title, plan.title);
  });

  it('adds tasks to a plan', () => {
    const plan = repo.createPlan({
      title: 'Test Plan',
      content: 'Testing tasks.',
      source: 'test:plan',
    });

    const t1 = repo.addTask(plan.id, 'Design the API');
    const t2 = repo.addTask(plan.id, 'Write the code');
    const t3 = repo.addTask(plan.id, 'Run the tests');

    assert.equal(t1.position, 0);
    assert.equal(t2.position, 1);
    assert.equal(t3.position, 2);
    assert.equal(t1.completed, false);

    const tasks = repo.getTasksByPlan(plan.id);
    assert.equal(tasks.length, 3);
    assert.equal(tasks[0].description, 'Design the API');
    assert.equal(tasks[2].description, 'Run the tests');
  });

  it('completes a task by ID', () => {
    const plan = repo.createPlan({ title: 'P', content: 'C', source: 's' });
    const task = repo.addTask(plan.id, 'Do something');

    assert.equal(task.completed, false);

    const completed = repo.completeTask(task.id);
    assert.ok(completed);
    assert.equal(completed!.completed, true);
  });

  it('completes a task by description', () => {
    const plan = repo.createPlan({ title: 'P', content: 'C', source: 's' });
    repo.addTask(plan.id, 'First task');
    repo.addTask(plan.id, 'Second task');

    const completed = repo.completeTaskByDescription(plan.id, 'Second task');
    assert.ok(completed);
    assert.equal(completed!.completed, true);
    assert.equal(completed!.description, 'Second task');

    // First task still incomplete
    const tasks = repo.getTasksByPlan(plan.id);
    assert.equal(tasks[0].completed, false);
    assert.equal(tasks[1].completed, true);
  });

  it('detects all tasks completed', () => {
    const plan = repo.createPlan({ title: 'P', content: 'C', source: 's' });
    const t1 = repo.addTask(plan.id, 'Task 1');
    const t2 = repo.addTask(plan.id, 'Task 2');

    assert.equal(repo.allTasksCompleted(plan.id), false);

    repo.completeTask(t1.id);
    assert.equal(repo.allTasksCompleted(plan.id), false);

    repo.completeTask(t2.id);
    assert.equal(repo.allTasksCompleted(plan.id), true);
  });

  it('gets plan with tasks', () => {
    const plan = repo.createPlan({
      title: 'Full Plan',
      content: 'With tasks.',
      tags: ['test'],
      domain: 'dev',
      source: 'test:full',
    });
    repo.addTask(plan.id, 'Step 1');
    repo.addTask(plan.id, 'Step 2');

    const full = repo.getPlanWithTasks(plan.id);
    assert.ok(full);
    assert.equal(full!.title, 'Full Plan');
    assert.equal(full!.tasks.length, 2);
    assert.equal(full!.tasks[0].description, 'Step 1');
  });

  it('lists plans with filters and task counts', () => {
    repo.createPlan({ title: 'Dev Plan', content: 'C', domain: 'dev', source: 's1' });
    const p2 = repo.createPlan({ title: 'Finance Plan', content: 'C', domain: 'finance', source: 's2' });
    repo.addTask(p2.id, 'Task A');
    repo.addTask(p2.id, 'Task B');
    repo.completeTaskByDescription(p2.id, 'Task A');

    const all = repo.listPlans();
    assert.equal(all.length, 2);

    const devOnly = repo.listPlans({ domain: 'dev' });
    assert.equal(devOnly.length, 1);
    assert.equal(devOnly[0].title, 'Dev Plan');

    const financeOnly = repo.listPlans({ domain: 'finance' });
    assert.equal(financeOnly.length, 1);
    assert.equal(financeOnly[0].taskCount, 2);
    assert.equal(financeOnly[0].completedCount, 1);
  });

  it('updates plan status', () => {
    const plan = repo.createPlan({ title: 'P', content: 'C', source: 's' });
    assert.equal(plan.status, 'active');

    const updated = repo.updatePlan(plan.id, { status: 'completed' });
    assert.ok(updated);
    assert.equal(updated!.status, 'completed');
  });

  it('deletes a plan and cascades tasks', () => {
    const plan = repo.createPlan({ title: 'P', content: 'C', source: 's' });
    repo.addTask(plan.id, 'Task');

    assert.equal(repo.getTasksByPlan(plan.id).length, 1);

    const deleted = repo.deletePlan(plan.id);
    assert.equal(deleted, true);
    assert.equal(repo.getPlan(plan.id), null);
    assert.equal(repo.getTasksByPlan(plan.id).length, 0);
  });

  it('finds plan by source', () => {
    repo.createPlan({ title: 'P', content: 'C', source: 'vault:3-Efforts/Active/my-plan.md' });

    const found = repo.getPlanBySource('vault:3-Efforts/Active/my-plan.md');
    assert.ok(found);
    assert.equal(found!.title, 'P');

    assert.equal(repo.getPlanBySource('nonexistent'), null);
  });

  it('uncompletes a task', () => {
    const plan = repo.createPlan({ title: 'P', content: 'C', source: 's' });
    const task = repo.addTask(plan.id, 'Togglable');
    repo.completeTask(task.id);

    const uncompleted = repo.uncompleteTask(task.id);
    assert.ok(uncompleted);
    assert.equal(uncompleted!.completed, false);
  });
});
