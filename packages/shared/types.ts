export interface Entry {
  id: string;
  title: string;
  content: string;
  tags: string[];
  domain: Domain;
  category: Category;
  scope: string;
  source: string;
  source_hash: string | null;
  confidence: number;
  version: number;
  chunk_index: number;
  parent_source: string | null;
  created_at: string;
  updated_at: string;
}

export type Domain = 'finance' | 'health' | 'dev' | 'work' | 'personal' | 'learning' | 'general';

export type Category = 'note' | 'decision' | 'reference' | 'insight' | 'procedure' | 'log';

export interface SearchOptions {
  query: string;
  domain?: Domain;
  category?: Category;
  tags?: string[];
  limit?: number;
  threshold?: number;
}

export interface SearchResult {
  entry: Entry;
  similarity: number;
}

export interface AddEntryInput {
  title: string;
  content: string;
  tags?: string[];
  domain?: Domain;
  category?: Category;
  source?: string;
}

export interface UpdateEntryInput {
  id: string;
  title?: string;
  content?: string;
  tags?: string[];
  domain?: Domain;
  category?: Category;
  confidence?: number;
}

export type ConnectionType = 'same-domain' | 'cross-domain' | 'same-tags';

export interface ConnectionResult {
  entry: Entry;
  similarity: number;
  connectionType: ConnectionType;
}

export interface FindConnectionsOptions {
  noteId?: string;
  query?: string;
  limit?: number;
  threshold?: number;
  excludeSameSource?: boolean;
}

// --- Plan/Task types ---

export type PlanStatus = 'active' | 'completed' | 'archived';

export interface Plan {
  id: string;
  title: string;
  content: string;
  tags: string[];
  domain: Domain;
  status: PlanStatus;
  source: string;
  created_at: string;
  updated_at: string;
}

export interface PlanTask {
  id: string;
  plan_id: string;
  description: string;
  completed: boolean;
  position: number;
  created_at: string;
  updated_at: string;
}

export interface PlanWithTasks extends Plan {
  tasks: PlanTask[];
}
