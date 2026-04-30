import { z } from 'zod';
import { DOMAINS, CATEGORIES } from './constants.js';

export const DomainSchema = z.enum(DOMAINS);
export const CategorySchema = z.enum(CATEGORIES);

export const SearchOptionsSchema = z.object({
  query: z.string().min(1),
  domain: DomainSchema.optional(),
  category: CategorySchema.optional(),
  tags: z.array(z.string()).optional(),
  limit: z.number().int().positive().max(100).optional(),
  threshold: z.number().min(0).max(1).optional(),
});

export const AddEntrySchema = z.object({
  title: z.string().min(1),
  content: z.string().min(1),
  tags: z.array(z.string()).optional(),
  domain: DomainSchema.optional(),
  category: CategorySchema.optional(),
  source: z.string().optional(),
});

export const UpdateEntrySchema = z.object({
  id: z.string().uuid(),
  title: z.string().min(1).optional(),
  content: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
  domain: DomainSchema.optional(),
  category: CategorySchema.optional(),
  confidence: z.number().min(0).max(1).optional(),
});
