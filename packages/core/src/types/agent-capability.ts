import type { DiscoSkillLifecycleRecord } from './codex-skill';
import type { AgentID } from './id';

export type AgentCapabilityKind = 'profile' | 'memory' | 'skill';

export type MemoryUse = 'active' | 'reference' | 'archived';

export interface MemoryChange {
  id: string;
  reason: string;
  at: string;
  items: {
    id: string;
    topic: string;
    scope: string;
    name: string;
    after: string;
    brief?: string;
    use: MemoryUse;
  }[];
}

export interface AgentMemoryView {
  brief?: string;
  body: string;
  scope: string;
  use: MemoryUse;
  source: 'user-explicit' | 'agent-inference' | 'unknown';
  locked: boolean;
  expired: boolean;
  expiresAt?: string;
  successor?: string;
  revision: string;
  evidence: { at: string; session?: string; source: string; task?: string; quote?: string }[];
  proposal?: MemoryChange;
  pendingWith?: string;
  pendingProfile?: string;
  undo?: MemoryChange;
}

export interface MemoryDecision {
  /** Stable capability id, never a path supplied by the model. */
  id: string;
  brief?: string;
  action: 'revise' | 'merge' | 'reference' | 'archive' | 'withdraw';
  absorb?: string[];
  content?: string;
  topic?: string;
  scope?: string;
  reason: string;
  quote?: string;
  sensitive?: boolean;
}

export interface ProfileSource {
  id: string;
  /** Omit only when the whole rule belongs to the profile. */
  remaining?: string;
  topic?: string;
}

export interface ProfileProposal {
  transfers?: (ProfileSource & { name: string })[];
  id: string;
  content: string;
  reason: string;
  revision: string;
}

export interface AgentProfileView {
  field: 'identity' | 'responsibilities' | 'soul' | 'user_preferences';
  body: string;
  summary?: string;
  revision: string;
  locked: boolean;
  proposal?: ProfileProposal;
}

export interface AgentCapabilityEntry {
  profile?: AgentProfileView;
  memory?: AgentMemoryView;
  id: string;
  agent_id: AgentID;
  kind: AgentCapabilityKind;
  name: string;
  description: string;
  relative_path: string;
  content: string;
  enabled: boolean;
  editable: boolean;
  removable: boolean;
  updated_at: string;
  lifecycle?: DiscoSkillLifecycleRecord;
}

export interface AgentCapabilityPatch {
  enabled?: boolean;
  content?: string;
  action?: 'uninstall' | 'accept' | 'dismiss' | 'undo';
  revision?: string;
  changeId?: string;
  locked?: boolean;
  use?: MemoryUse;
  scope?: string;
  topic?: string;
  expiresAt?: string | null;
  confirmation?: string;
}

export interface AgentMemoryUpsertInput {
  kind: 'memory';
  topic: string;
  content: string;
  operation?: 'replace';
  target_id?: string;
  fingerprint?: string;
  scope?: string;
  use?: 'active' | 'reference';
  expires_at?: string;
  quote?: string;
  taskId?: string;
  reason?: string;
  sensitive?: boolean;
  source?: 'user-explicit' | 'agent-inference';
  confidence?: number;
  source_session_id?: string | null;
  /** Reject replacing a topic changed since it was inspected. */
  expected_updated_at?: string;
}
