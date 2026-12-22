import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { MemoryDecision, ProfileSource } from './types/agent-capability.js';

export const AGENT_LEARNING_PATH = '.disco/learning.json';
const MEMORY_REVIEW_INTERVAL_MS = 30 * 86400_000;

export interface AgentMemoryDocument {
  relativePath: string;
  content: string;
}

export interface AgentLearningReviewInput {
  taskId: string;
  phase: 'inspect' | 'complete';
  cursor?: number;
  fingerprint?: string;
  decisions?: MemoryDecision[];
  profileDecisions?: {
    id: string;
    revision: string;
    content: string;
    reason: string;
    fromMemories?: ProfileSource[];
  }[];
  /** An empty plan still requires the inspected snapshot. */
  checkedIds?: string[];
  memoryDecision?: string;
  skillDecision?: string;
  deferReason?: string;
}

export type AgentLearningReviewRequest = AgentLearningReviewInput & {
  kind: 'learning-review';
  source_session_id: string;
};

export type AgentLearningReviewResult = AgentLearningStatus & {
  memories?: AgentMemoryDocument[];
  reviewed?: boolean;
  nextCursor?: number;
  total?: number;
  applied?: number;
  proposed?: number;
  profiles?: {
    id: string;
    field: string;
    revision: string;
    summary?: string;
    body: string;
    locked: boolean;
    pending: boolean;
  }[];
  inventory?: {
    id: string;
    topic: string;
    scope: string;
    updatedAt: string;
    use: string;
    locked: boolean;
    pending: boolean;
    source: string;
    expiresAt?: string;
    evidence: string[];
  }[];
};

interface LearningReview {
  taskId: string;
  sessionId: string;
  completedAt: string;
  memoryDecision: string;
  skillDecision: string;
  deferReason?: string;
}

interface LearningState {
  version: 1;
  pendingUpdates: number;
  observedFingerprint?: string;
  organizedFingerprint?: string;
  roleReview?: boolean;
  organizedAt?: string;
  /** Read-only compatibility for existing summaries until the first per-entry review. */
  summary?: {
    fingerprint: string;
    content: string;
    sourcePaths: string[];
    updatedAt: string;
    sessionId: string;
    taskId: string;
  };
  reviews: LearningReview[];
}

export interface AgentLearningStatus {
  fingerprint: string;
  pendingUpdates: number;
  memoryCharacters: number;
  organizationDue: boolean;
  summary?: NonNullable<LearningState['summary']>;
  reviews: LearningReview[];
}

function readState(workspace: string): LearningState {
  const target = path.join(workspace, AGENT_LEARNING_PATH);
  if (!existsSync(target)) return { version: 1, pendingUpdates: 0, reviews: [] };
  // Do not silently overwrite a damaged state file or claim its review succeeded.
  const value = JSON.parse(readFileSync(target, 'utf8').replace(/^\uFEFF/u, '')) as LearningState;
  if (
    value.version !== 1 ||
    !Array.isArray(value.reviews) ||
    !Number.isSafeInteger(value.pendingUpdates) ||
    value.pendingUpdates < 0
  ) {
    throw new Error('Invalid agent learning state');
  }
  return value;
}

function writeState(workspace: string, state: LearningState): void {
  const target = path.join(workspace, AGENT_LEARNING_PATH);
  mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  try {
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function agentMemoryFingerprint(memories: AgentMemoryDocument[]): string {
  const hash = createHash('sha256');
  for (const memory of [...memories].sort((a, b) =>
    a.relativePath.localeCompare(b.relativePath, 'en')
  )) {
    hash
      .update(memory.relativePath)
      .update('\0')
      .update(memory.content.replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n'))
      .update('\0');
  }
  return hash.digest('hex');
}

export function getAgentLearningStatus(
  workspace: string,
  memories: AgentMemoryDocument[]
): AgentLearningStatus {
  return statusFor(readState(workspace), memories);
}

function statusFor(state: LearningState, memories: AgentMemoryDocument[]): AgentLearningStatus {
  const fingerprint = agentMemoryFingerprint(memories);
  const memoryCharacters = memories.reduce(
    (total, memory) =>
      total + memory.content.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---/u, '').length,
    0
  );
  // Old workspaces and direct file edits also participate, without needing migration.
  const pendingUpdates = state.observedFingerprint
    ? state.pendingUpdates + (state.observedFingerprint === fingerprint ? 0 : 1)
    : Math.max(state.pendingUpdates, memories.length);
  const summary = state.summary?.fingerprint === fingerprint ? state.summary : undefined;
  const last = Date.parse(state.organizedAt ?? '');
  const organizationDue =
    memories.length > 0 &&
    (!state.roleReview ||
      !state.organizedFingerprint ||
      state.organizedFingerprint !== fingerprint ||
      !Number.isFinite(last) ||
      Date.now() - last >= MEMORY_REVIEW_INTERVAL_MS);
  return {
    organizationDue,
    fingerprint,
    pendingUpdates,
    memoryCharacters,
    summary,
    reviews: state.reviews,
  };
}

/** Called only by an authorized managed-memory mutation, after the files changed. */
export function recordAgentMemoryChange(workspace: string, memories: AgentMemoryDocument[]): void {
  const state = readState(workspace);
  const status = statusFor(state, memories);
  if (state.observedFingerprint === status.fingerprint) return;
  if (!status.summary) delete state.summary;
  writeState(workspace, {
    ...state,
    observedFingerprint: status.fingerprint,
    pendingUpdates: status.pendingUpdates,
  });
}

/** The caller must authorize the current agent/session/task before committing. */
export function completeAgentLearningReview(options: {
  workspace: string;
  memories: AgentMemoryDocument[];
  sessionId: string;
  input: AgentLearningReviewInput;
  now?: string;
  organized?: boolean;
}): AgentLearningStatus {
  const { workspace, memories, sessionId, input } = options;
  const state = readState(workspace);
  const status = statusFor(state, memories);
  if (!input.memoryDecision?.trim() || !input.skillDecision?.trim()) {
    throw new Error(
      'Both memoryDecision and skillDecision are required, including when no change is useful'
    );
  }
  if (!options.organized && status.organizationDue && !input.deferReason?.trim()) {
    throw new Error('请先检查本次记忆快照并逐项整理，未完成时说明 deferReason。');
  }
  const completedAt = options.now ?? new Date().toISOString();
  if (options.organized) {
    state.roleReview = true;
    state.organizedFingerprint = status.fingerprint;
    state.organizedAt = completedAt;
    if (!status.summary) delete state.summary;
  }
  state.pendingUpdates = options.organized ? 0 : status.pendingUpdates;
  state.observedFingerprint = status.fingerprint;
  state.reviews = [
    ...state.reviews.filter((review) => review.taskId !== input.taskId),
    {
      taskId: input.taskId,
      sessionId,
      completedAt,
      memoryDecision: input.memoryDecision.trim(),
      skillDecision: input.skillDecision.trim(),
      ...(input.deferReason?.trim() ? { deferReason: input.deferReason.trim() } : {}),
    },
  ].slice(-64);
  writeState(workspace, state);
  return statusFor(state, memories);
}
