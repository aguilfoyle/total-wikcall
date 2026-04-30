import node_fs from 'node:fs';
import node_path from 'node:path';
import matter from 'gray-matter';
import type { PlanRepository } from '../core/plan-repository.js';
import type { PlanWithTasks, PlanTask, Domain, PlanStatus } from '../shared/types.js';
import { sanitizeFilename } from './vault-writer.js';

export interface PlanWriterOptions {
  vaultPath: string;
  planRepo: PlanRepository;
}

export class PlanWriter {
  private vaultPath: string;
  private planRepo: PlanRepository;

  constructor(options: PlanWriterOptions) {
    this.vaultPath = options.vaultPath;
    this.planRepo = options.planRepo;
  }

  createPlan(input: {
    title: string;
    content: string;
    domain?: Domain;
    tags?: string[];
    tasks?: string[];
  }): { plan: PlanWithTasks; path: string } {
    const domain = input.domain ?? 'general';
    const tags = input.tags ?? [];
    const filename = sanitizeFilename(input.title);
    const relativePath = node_path.join('3-Efforts/Active', filename);
    const absolutePath = node_path.join(this.vaultPath, relativePath);
    const source = `vault:${relativePath}`;

    // Create in database
    const plan = this.planRepo.createPlan({
      title: input.title,
      content: input.content,
      tags,
      domain,
      source,
    });

    // Add tasks
    const taskDescriptions = input.tasks ?? [];
    for (const desc of taskDescriptions) {
      this.planRepo.addTask(plan.id, desc);
    }

    const planWithTasks = this.planRepo.getPlanWithTasks(plan.id)!;

    // Write markdown
    this.writePlanFile(absolutePath, planWithTasks);

    return { plan: planWithTasks, path: relativePath };
  }

  addTask(planId: string, description: string): PlanWithTasks {
    this.planRepo.addTask(planId, description);
    const plan = this.planRepo.getPlanWithTasks(planId)!;
    this.rewritePlanFile(plan);
    return plan;
  }

  completeTask(planId: string, taskDescription: string): PlanWithTasks {
    this.planRepo.completeTaskByDescription(planId, taskDescription);
    const plan = this.planRepo.getPlanWithTasks(planId)!;
    this.rewritePlanFile(plan);
    return plan;
  }

  completePlan(planId: string): { plan: PlanWithTasks; movedTo: string } {
    // Complete all incomplete tasks
    const tasks = this.planRepo.getTasksByPlan(planId);
    for (const task of tasks) {
      if (!task.completed) {
        this.planRepo.completeTask(task.id);
      }
    }

    // Update status
    this.planRepo.updatePlan(planId, { status: 'completed' });
    const plan = this.planRepo.getPlanWithTasks(planId)!;

    // Move file to archive
    const movedTo = this.movePlanToArchive(plan);
    this.planRepo.updatePlan(planId, { source: `vault:${movedTo}` });

    return { plan: this.planRepo.getPlanWithTasks(planId)!, movedTo };
  }

  archivePlan(planId: string): { movedTo: string } {
    this.planRepo.updatePlan(planId, { status: 'archived' });
    const plan = this.planRepo.getPlanWithTasks(planId)!;

    const movedTo = this.movePlanToArchive(plan);
    this.planRepo.updatePlan(planId, { source: `vault:${movedTo}` });

    return { movedTo };
  }

  private writePlanFile(absolutePath: string, plan: PlanWithTasks): void {
    node_fs.mkdirSync(node_path.dirname(absolutePath), { recursive: true });

    const now = new Date().toISOString().replace(/\.\d{3}Z$/, '');
    const fmData: Record<string, unknown> = {
      tags: plan.tags,
      created: plan.created_at.replace(/\.\d{3}Z$/, ''),
      domain: plan.domain,
      category: 'plan',
      status: plan.status,
      source: 'agent:claude-code',
    };

    const taskLines = plan.tasks.map(t =>
      `- [${t.completed ? 'x' : ' '}] ${t.description}`
    ).join('\n');

    const body = `\n# ${plan.title}\n\n${plan.content}\n\n## Tasks\n${taskLines}\n`;
    const fileContent = matter.stringify(body, fmData);

    node_fs.writeFileSync(absolutePath, fileContent, 'utf-8');
  }

  private rewritePlanFile(plan: PlanWithTasks): void {
    const relativePath = plan.source.replace('vault:', '');
    const absolutePath = node_path.join(this.vaultPath, relativePath);

    // Read existing to preserve created date
    let created: string | undefined;
    if (node_fs.existsSync(absolutePath)) {
      const existing = node_fs.readFileSync(absolutePath, 'utf-8');
      const parsed = matter(existing);
      if (typeof parsed.data.created === 'string') {
        created = parsed.data.created;
      }
    }

    const now = new Date().toISOString().replace(/\.\d{3}Z$/, '');
    const fmData: Record<string, unknown> = {
      tags: plan.tags,
      created: created ?? plan.created_at.replace(/\.\d{3}Z$/, ''),
      updated: now,
      domain: plan.domain,
      category: 'plan',
      status: plan.status,
      source: 'agent:claude-code',
    };

    const taskLines = plan.tasks.map(t =>
      `- [${t.completed ? 'x' : ' '}] ${t.description}`
    ).join('\n');

    const body = `\n# ${plan.title}\n\n${plan.content}\n\n## Tasks\n${taskLines}\n`;
    const fileContent = matter.stringify(body, fmData);

    node_fs.mkdirSync(node_path.dirname(absolutePath), { recursive: true });
    node_fs.writeFileSync(absolutePath, fileContent, 'utf-8');
  }

  private movePlanToArchive(plan: PlanWithTasks): string {
    const oldRelative = plan.source.replace('vault:', '');
    const oldAbsolute = node_path.join(this.vaultPath, oldRelative);
    const filename = node_path.basename(oldRelative);
    const newRelative = node_path.join('4-Archive', filename);
    const newAbsolute = node_path.join(this.vaultPath, newRelative);

    node_fs.mkdirSync(node_path.dirname(newAbsolute), { recursive: true });

    // Rewrite with updated status before moving
    this.rewritePlanFile(plan);

    if (node_fs.existsSync(oldAbsolute)) {
      node_fs.renameSync(oldAbsolute, newAbsolute);
    }

    return newRelative;
  }
}
