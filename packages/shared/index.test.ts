import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  VERSION,
  DOMAINS,
  CATEGORIES,
  EMBEDDING_DIMENSIONS,
  DEFAULT_SEARCH_LIMIT,
  DEFAULT_SEARCH_THRESHOLD,
  EXCLUDED_PATHS,
  SearchOptionsSchema,
  AddEntrySchema,
  UpdateEntrySchema,
  ConnectionError,
  EmbeddingError,
  ValidationError,
} from './index.js';

describe('shared', () => {
  it('exports version', () => {
    assert.equal(VERSION, '0.1.0');
  });

  it('defines all domains', () => {
    assert.deepEqual([...DOMAINS], ['finance', 'health', 'dev', 'work', 'personal', 'learning', 'general']);
  });

  it('defines all categories', () => {
    assert.deepEqual([...CATEGORIES], ['note', 'decision', 'reference', 'insight', 'procedure', 'log']);
  });

  it('has correct embedding constants', () => {
    assert.equal(EMBEDDING_DIMENSIONS, 256);
    assert.equal(DEFAULT_SEARCH_LIMIT, 10);
    assert.equal(DEFAULT_SEARCH_THRESHOLD, 0.3);
  });

  it('excludes correct vault paths', () => {
    assert.ok(EXCLUDED_PATHS.includes('4-Archive'));
    assert.ok(EXCLUDED_PATHS.includes('.obsidian'));
    assert.ok(EXCLUDED_PATHS.includes('1-Atlas/MOCs'));
    assert.ok(EXCLUDED_PATHS.includes('1-Atlas/Templates'));
  });
});

describe('validation schemas', () => {
  it('validates search options', () => {
    const valid = SearchOptionsSchema.safeParse({ query: 'test' });
    assert.ok(valid.success);

    const withFilters = SearchOptionsSchema.safeParse({
      query: 'test',
      domain: 'dev',
      category: 'note',
      tags: ['typescript'],
      limit: 5,
      threshold: 0.5,
    });
    assert.ok(withFilters.success);

    const empty = SearchOptionsSchema.safeParse({ query: '' });
    assert.ok(!empty.success);

    const badDomain = SearchOptionsSchema.safeParse({ query: 'test', domain: 'invalid' });
    assert.ok(!badDomain.success);
  });

  it('validates add entry input', () => {
    const valid = AddEntrySchema.safeParse({ title: 'Test', content: 'Body text' });
    assert.ok(valid.success);

    const withOptionals = AddEntrySchema.safeParse({
      title: 'Test',
      content: 'Body',
      tags: ['a', 'b'],
      domain: 'finance',
      category: 'decision',
      source: 'manual',
    });
    assert.ok(withOptionals.success);

    const missing = AddEntrySchema.safeParse({ title: 'Test' });
    assert.ok(!missing.success);
  });

  it('validates update entry input', () => {
    const valid = UpdateEntrySchema.safeParse({
      id: '550e8400-e29b-41d4-a716-446655440000',
      title: 'Updated',
    });
    assert.ok(valid.success);

    const badId = UpdateEntrySchema.safeParse({ id: 'not-a-uuid', title: 'Updated' });
    assert.ok(!badId.success);

    const badConfidence = UpdateEntrySchema.safeParse({
      id: '550e8400-e29b-41d4-a716-446655440000',
      confidence: 1.5,
    });
    assert.ok(!badConfidence.success);
  });
});

describe('custom errors', () => {
  it('creates ConnectionError', () => {
    const err = new ConnectionError('db failed');
    assert.equal(err.name, 'ConnectionError');
    assert.equal(err.message, 'db failed');
    assert.ok(err instanceof Error);
  });

  it('creates EmbeddingError', () => {
    const err = new EmbeddingError('ollama down');
    assert.equal(err.name, 'EmbeddingError');
    assert.ok(err instanceof Error);
  });

  it('creates ValidationError', () => {
    const err = new ValidationError('bad input');
    assert.equal(err.name, 'ValidationError');
    assert.ok(err instanceof Error);
  });
});
