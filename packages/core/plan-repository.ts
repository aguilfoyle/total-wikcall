import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type { Plan, PlanTask, PlanWithTasks, PlanStatus, Domain } from '../shared/types.js';

interface RawPlan {
  id: string;
  title: string;
  content: string;
  tags: string;
  domain: string;
  status: string;
  source: string;
  created_at: string;
  updated_at: string;
}

interface RawTask {
  id: string;
  plan_id: string;
  description: string;
  completed: number;
  position: number;
  created_at: string;
  updated_at: string;
}

function deserializePlan(row: RawPlan): Plan {
  return {
    ...row,
    tags: JSON.parse(row.tags) as string[],
    domain: row.domain as Domain,
    status: row.status as PlanStatus,
  };
}

function deserializeTask(row: RawTask): PlanTask {
  return {
    ...row,
    completed: row.completed === 1,
  };
}

export class PlanRepository {
  constructor(private db: Database.Database) {}

  createPlan(input: {
    title: string;
    content: string;
    tags?: string[];
    domain?: Domain;
    source: string;
  }): Plan {
    const id = randomUUID();
    const now = new Date().toISOString();
    const tags = JSON.stringify(input.tags ?? []);
    const domain = input.domain ?? 'general';

    this.db.prepare(`
      INSERT INTO plans (id, title, content, tags, domain, status, source, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)
    `).run(id, input.title, input.content, tags, domain, input.source, now, now);

    return this.getPlan(id)!;
  }

  getPlan(id: string): Plan | null {
    const row = this.db.prepare(`SELECT * FROM plans WHERE id = ?`).get(id) as RawPlan | undefined;
    if (!row) return null;
    return deserializePlan(row);
  }

  getPlanBySource(source: string): Plan | null {
    const row = this.db.prepare(`SELECT * FROM plans WHERE source = ?`).get(source) as RawPlan | undefined;
    if (!row) return null;
    return deserializePlan(row);
  }

  getPlanWithTasks(id: string): PlanWithTasks | null {
    const plan = this.getPlan(id);
    if (!plan) return null;
    const tasks = this.getTasksByPlan(id);
    return { ...plan, tasks };
  }

  listPlans(filters?: { status?: PlanStatus; domain?: Domain }): Array<Plan & { taskCount: number; completedCount: number }> {
    let sql = `SELECT p.*,
      (SELECT COUNT(*) FROM plan_tasks WHERE plan_id = p.id) as taskCount,
      (SELECT COUNT(*) FROM plan_tasks WHERE plan_id = p.id AND completed = 1) as completedCount
      FROM plans p WHERE 1=1`;
    const params: unknown[] = [];

    if (filters?.status) {
      sql += ` AND p.status = ?`;
      params.push(filters.status);
    }
    if (filters?.domain) {
      sql += ` AND p.domain = ?`;
      params.push(filters.domain);
    }

    sql += ` ORDER BY p.updated_at DESC`;

    const rows = this.db.prepare(sql).all(...params) as Array<RawPlan & { taskCount: number; completedCount: number }>;
    return rows.map(r => ({
      ...deserializePlan(r),
      taskCount: r.taskCount,
      completedCount: r.completedCount,
    }));
  }

  updatePlan(id: string, input: {
    title?: string;
    content?: string;
    tags?: string[];
    domain?: Domain;
    status?: PlanStatus;
    source?: string;
  }): Plan | null {
    const existing = this.getPlan(id);
    if (!existing) return null;

    const now = new Date().toISOString();
    const sets: string[] = ['updated_at = ?'];
    const values: unknown[] = [now];

    if (input.title !== undefined) { sets.push('title = ?'); values.push(input.title); }
    if (input.content !== undefined) { sets.push('content = ?'); values.push(input.content); }
    if (input.tags !== undefined) { sets.push('tags = ?'); values.push(JSON.stringify(input.tags)); }
    if (input.domain !== undefined) { sets.push('domain = ?'); values.push(input.domain); }
    if (input.status !== undefined) { sets.push('status = ?'); values.push(input.status); }
    if (input.source !== undefined) { sets.push('source = ?'); values.push(input.source); }

    values.push(id);
    this.db.prepare(`UPDATE plans SET ${sets.join(', ')} WHERE id = ?`).run(...values);

    return this.getPlan(id);
  }

  deletePlan(id: string): boolean {
    const result = this.db.prepare(`DELETE FROM plans WHERE id = ?`).run(id);
    return result.changes > 0;
  }

  // --- Tasks ---

  addTask(planId: string, description: string): PlanTask {
    const id = randomUUID();
    const now = new Date().toISOString();

    // Get next position
    const maxPos = this.db.prepare(
      `SELECT COALESCE(MAX(position), -1) as m FROM plan_tasks WHERE plan_id = ?`
    ).get(planId) as { m: number };

    this.db.prepare(`
      INSERT INTO plan_tasks (id, plan_id, description, completed, position, created_at, updated_at)
      VALUES (?, ?, ?, 0, ?, ?, ?)
    `).run(id, planId, description, maxPos.m + 1, now, now);

    // Touch plan updated_at
    this.db.prepare(`UPDATE plans SET updated_at = ? WHERE id = ?`).run(now, planId);

    return this.getTask(id)!;
  }

  getTask(id: string): PlanTask | null {
    const row = this.db.prepare(`SELECT * FROM plan_tasks WHERE id = ?`).get(id) as RawTask | undefined;
    if (!row) return null;
    return deserializeTask(row);
  }

  getTasksByPlan(planId: string): PlanTask[] {
    const rows = this.db.prepare(
      `SELECT * FROM plan_tasks WHERE plan_id = ? ORDER BY position`
    ).all(planId) as RawTask[];
    return rows.map(deserializeTask);
  }

  completeTask(taskId: string): PlanTask | null {
    const now = new Date().toISOString();
    const result = this.db.prepare(
      `UPDATE plan_tasks SET completed = 1, updated_at = ? WHERE id = ?`
    ).run(now, taskId);
    if (result.changes === 0) return null;

    const task = this.getTask(taskId)!;
    // Touch plan updated_at
    this.db.prepare(`UPDATE plans SET updated_at = ? WHERE id = ?`).run(now, task.plan_id);

    return task;
  }

  completeTaskByDescription(planId: string, description: string): PlanTask | null {
    const row = this.db.prepare(
      `SELECT * FROM plan_tasks WHERE plan_id = ? AND description = ?`
    ).get(planId, description) as RawTask | undefined;
    if (!row) return null;
    return this.completeTask(row.id);
  }

  uncompleteTask(taskId: string): PlanTask | null {
    const now = new Date().toISOString();
    const result = this.db.prepare(
      `UPDATE plan_tasks SET completed = 0, updated_at = ? WHERE id = ?`
    ).run(now, taskId);
    if (result.changes === 0) return null;

    const task = this.getTask(taskId)!;
    this.db.prepare(`UPDATE plans SET updated_at = ? WHERE id = ?`).run(now, task.plan_id);

    return task;
  }

  deleteTask(taskId: string): boolean {
    const result = this.db.prepare(`DELETE FROM plan_tasks WHERE id = ?`).run(taskId);
    return result.changes > 0;
  }

  allTasksCompleted(planId: string): boolean {
    const row = this.db.prepare(
      `SELECT COUNT(*) as total, SUM(completed) as done FROM plan_tasks WHERE plan_id = ?`
    ).get(planId) as { total: number; done: number };
    return row.total > 0 && row.total === row.done;
  }
}
