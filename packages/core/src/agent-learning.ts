import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { parseMemory } from './agent-memory.js';
import type { MemoryDecision, ProfileSource } from './types/agent-capability.js';

export const AGENT_LEARNING_PATH = '.disco/learning.json';
// Recheck existing agents once when the admission and consolidation rules change.
const MEMORY_REVIEW_POLICY = 4;
const DAY = 86_400_000;
const REVIEW_CHANGES = 3;
const REVIEW_COOLDOWN = DAY;
const SPARSE_REVIEW_DELAY = 7 * DAY;

export interface AgentMemoryDocument {
  record?: ReturnType<typeof parseMemory>;
  relativePath: string;
  content: string;
}

export interface AgentLearningReviewInput {
  taskId: string;
  phase: 'inspect' | 'complete' | 'recall';
  targetId?: string;
  cursor?: number;
  fingerprint?: string;
  /** Only a separate full-library pass advances the consolidation checkpoint. */
  consolidationReview?: boolean;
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
  recall?: { topic: string; scope?: string; expiresAt?: string; content: string };
  topics?: { id: string; topic: string; scope: string }[];
  applied?: number;
  skipped?: number;
  profiles?: {
    id: string;
    field: string;
    revision: string;
    summary?: string;
    body: string;
  }[];
  inventory?: {
    id: string;
    topic: string;
    scope: string;
    updatedAt: string;
    expiresAt?: string;
  }[];
};

export type AgentLearningSnapshot = {
  taskId: string;
  fingerprint: string;
  entries: (NonNullable<AgentLearningReviewResult['inventory']>[number] & { body: string })[];
  profiles?: AgentLearningReviewResult['profiles'];
};

export type AgentLearningPlan = AgentLearningReviewInput & {
  additions?: {
    topic: string;
    content: string;
    reason: string;
    scope?: string;
    expiresAt?: string;
  }[];
};

interface LearningReview {
  taskId: string;
  sessionId: string;
  completedAt: string;
  memoryDecision: string;
  skillDecision: string;
  deferReason?: string;
  deferredFingerprint?: string;
}

interface LearningState {
  version: 1;
  pendingUpdates: number;
  pendingSince?: string;
  observedFingerprint?: string;
  organizedFingerprint?: string;
  reviewPolicy?: number;
  organizedAt?: string;
  reviews: LearningReview[];
}

export interface AgentLearningStatus {
  fingerprint: string;
  pendingUpdates: number;
  organizationDue: boolean;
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
  if ('summary' in value) delete value.summary;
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
  // A change that was undone does not count towards the next full pass.
  const changed = memories.length > 0 && state.organizedFingerprint !== fingerprint;
  const pendingUpdates = !changed
    ? 0
    : state.observedFingerprint
      ? state.pendingUpdates + Number(state.observedFingerprint !== fingerprint)
      : Math.max(state.pendingUpdates, memories.length);
  const now = Date.now();
  const last = Date.parse(state.organizedAt ?? '');
  // A legacy import has never had an editorial pass. A first managed save
  // has a pendingSince timestamp and follows the same rules as later saves.
  const legacy = !state.organizedFingerprint && !state.pendingSince;
  const oldPolicy = !!state.organizedFingerprint && state.reviewPolicy !== MEMORY_REVIEW_POLICY;
  const since = Date.parse(state.pendingSince ?? state.organizedAt ?? '');
  const organizationDue =
    memories.length > 0 &&
    (oldPolicy ||
      (changed &&
        (legacy ||
          (pendingUpdates >= REVIEW_CHANGES &&
            now - (Number.isFinite(last) ? last : since) >= REVIEW_COOLDOWN) ||
          (Number.isFinite(since) && now - since >= SPARSE_REVIEW_DELAY))));
  return {
    organizationDue,
    fingerprint,
    pendingUpdates,
    reviews: state.reviews,
  };
}

/** Called only by an authorized managed-memory mutation, after the files changed. */
export function recordAgentMemoryChange(workspace: string, memories: AgentMemoryDocument[]): void {
  const state = readState(workspace);
  const status = statusFor(state, memories);
  if (state.observedFingerprint === status.fingerprint) return;
  writeState(workspace, {
    ...state,
    observedFingerprint: status.fingerprint,
    pendingUpdates: status.pendingUpdates,
    pendingSince: status.pendingUpdates
      ? (state.pendingSince ?? new Date().toISOString())
      : undefined,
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
  if (
    !options.organized &&
    status.organizationDue &&
    !input.deferReason?.trim() &&
    !input.decisions
  ) {
    throw new Error('请先检查本次记忆快照并逐项整理，未完成时说明 deferReason。');
  }
  const completedAt = options.now ?? new Date().toISOString();
  if (options.organized) {
    state.reviewPolicy = MEMORY_REVIEW_POLICY;
    state.organizedFingerprint = status.fingerprint;
    state.organizedAt = completedAt;
  }
  state.pendingUpdates = options.organized ? 0 : status.pendingUpdates;
  if (!state.pendingUpdates) delete state.pendingSince;
  else if (
    !state.pendingSince &&
    (state.organizedFingerprint ||
      (input.decisions && !input.deferReason && !input.consolidationReview))
  )
    state.pendingSince = completedAt;
  state.observedFingerprint = status.fingerprint;
  state.reviews = [
    ...state.reviews.filter((review) => review.taskId !== input.taskId),
    {
      taskId: input.taskId,
      sessionId,
      completedAt,
      memoryDecision: input.memoryDecision.trim(),
      skillDecision: input.skillDecision.trim(),
      ...(input.deferReason?.trim()
        ? {
            deferReason: input.deferReason.trim(),
            ...(input.fingerprint === status.fingerprint
              ? { deferredFingerprint: status.fingerprint }
              : {}),
          }
        : {}),
    },
  ].slice(-64);
  writeState(workspace, state);
  return statusFor(state, memories);
}
