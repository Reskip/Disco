import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { completeAgentLearningReview, recordAgentMemoryChange } from './agent-learning.js';
import { createDefaultDiscoAgentProfile } from './agent-profile.js';
import {
  prepareDiscoAgentRuntimeContext,
  readDiscoAgentLearningStatus,
  readDiscoAgentMemories,
} from './agent-runtime.js';

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'disco-learning-'));
  roots.push(root);
  mkdirSync(path.join(root, '.disco', 'memory'), { recursive: true });
  writeFileSync(
    path.join(root, '.disco', 'agent.json'),
    JSON.stringify(createDefaultDiscoAgentProfile({ displayName: '学习测试' }))
  );
  return root;
}

function update(root: string, index: number) {
  writeFileSync(
    path.join(root, '.disco', 'memory', 'preferences.md'),
    `---\nstatus: active\n---\n# 偏好\n\n有效信息 ${index}。\n`,
    'utf8'
  );
  recordAgentMemoryChange(root, readDiscoAgentMemories(root));
}

function review(root: string, organized = true, now?: string) {
  return completeAgentLearningReview({
    workspace: root,
    memories: readDiscoAgentMemories(root),
    sessionId: 'session-1',
    organized,
    now,
    input: {
      phase: 'complete',
      taskId: 'task-1',
      memoryDecision: '已检查偏好。',
      skillDecision: '没有新的已验证流程。',
    },
  });
}

describe('agent learning lifecycle', () => {
  it('coalesces changes, ignores reversions and does not let inline inspections reset the clock', () => {
    vi.useFakeTimers();
    const root = fixture();
    const hour = 3600_000;
    update(root, 1);
    update(root, 1);
    expect(readDiscoAgentLearningStatus(root)).toMatchObject({
      pendingUpdates: 1,
      organizationDue: false,
    });
    expect(review(root)).toMatchObject({ pendingUpdates: 0, organizationDue: false });
    update(root, 2);
    update(root, 1);
    expect(readDiscoAgentLearningStatus(root).pendingUpdates).toBe(0);
    for (const n of [3, 4, 5]) update(root, n);
    vi.advanceTimersByTime(24 * hour - 1);
    expect(review(root, false)).toMatchObject({ pendingUpdates: 3, organizationDue: false });
    vi.advanceTimersByTime(1);
    expect(readDiscoAgentLearningStatus(root).organizationDue).toBe(true);
    expect(() => review(root, false)).toThrow(/逐项整理/u);
    expect(review(root)).toMatchObject({ pendingUpdates: 0, organizationDue: false });
    vi.advanceTimersByTime(40 * 24 * hour);
    update(root, 6);
    vi.advanceTimersByTime(7 * 24 * hour - 1);
    expect(readDiscoAgentLearningStatus(root).organizationDue).toBe(false);
    vi.advanceTimersByTime(1);
    expect(readDiscoAgentLearningStatus(root).organizationDue).toBe(true);
    expect(review(root).reviews).toHaveLength(1);
  });

  it('checks a recently organized old library once under the new policy', () => {
    const root = fixture();
    update(root, 1);
    const { fingerprint } = review(root);
    const file = path.join(root, '.disco', 'learning.json');
    const prior = JSON.parse(readFileSync(file, 'utf8'));
    delete prior.reviewPolicy;
    writeFileSync(file, JSON.stringify({ ...prior, automaticReview: true }));
    expect(readDiscoAgentLearningStatus(root)).toMatchObject({
      fingerprint,
      pendingUpdates: 0,
      organizationDue: true,
    });
    expect(review(root).organizationDue).toBe(false);
    expect(readDiscoAgentLearningStatus(root).organizationDue).toBe(false);
  });

  it('leaves unchanged memories alone after a month, without retiring a valid rule', () => {
    const root = fixture();
    update(root, 1);
    expect(
      review(root, true, new Date(Date.now() - 31 * 86400_000).toISOString()).organizationDue
    ).toBe(false);
    expect(readDiscoAgentMemories(root)).toHaveLength(1);
    expect(review(root).organizationDue).toBe(false);
  });
  it('loads current rules even when a legacy summary claims the same fingerprint', () => {
    const root = fixture();
    update(root, 1);
    const seedLegacy = () => {
      const current = readDiscoAgentLearningStatus(root);
      writeFileSync(
        path.join(root, '.disco', 'learning.json'),
        JSON.stringify({
          version: 1,
          pendingUpdates: 0,
          observedFingerprint: current.fingerprint,
          reviews: [],
          summary: {
            fingerprint: current.fingerprint,
            content: '最新已验证的偏好',
            sourcePaths: ['.disco/memory/preferences.md'],
          },
        })
      );
    };
    seedLegacy();
    const options = { agentWorkspace: root, sessionWorkspace: path.join(root, 'sessions', 'one') };
    expect(prepareDiscoAgentRuntimeContext(options).content).not.toContain('最新已验证的偏好');
    expect(prepareDiscoAgentRuntimeContext(options).content).toContain('有效信息 1');
    update(root, 2);
    const changed = prepareDiscoAgentRuntimeContext(options).content;
    expect(changed).toContain('有效信息 2');
    expect(changed).not.toContain('最新已验证的偏好');
    seedLegacy();
    writeFileSync(
      path.join(root, '.disco', 'capabilities.json'),
      JSON.stringify({ enabled: { 'memory:.disco/memory/preferences.md': false } })
    );
    expect(prepareDiscoAgentRuntimeContext(options).content).not.toContain('最新已验证的偏好');
    expect(readDiscoAgentMemories(root)).toEqual([]);
  });

  it('finds older nested materials consistently in the runtime and review inventory', () => {
    const workspace = fixture();
    const folder = path.join(workspace, '.disco', 'memory', 'a', 'b', 'c', 'd');
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'test.md'), '# 深层资料\n保留子目录中的规则。');
    expect(readDiscoAgentMemories(workspace)).toHaveLength(1);
    expect(
      prepareDiscoAgentRuntimeContext({
        agentWorkspace: workspace,
        sessionWorkspace: path.join(workspace, 'sessions', 's'),
      }).content
    ).toContain('保留子目录中的规则');
  });
  it('detects large legacy memory and retains a deferred review', () => {
    const root = fixture();
    writeFileSync(
      path.join(root, '.disco', 'memory', 'legacy.md'),
      `# 长期记录\n${'甲'.repeat(12_001)}`
    );
    expect(readDiscoAgentLearningStatus(root).organizationDue).toBe(true);
    const result = completeAgentLearningReview({
      workspace: root,
      memories: readDiscoAgentMemories(root),
      sessionId: 's',
      input: {
        phase: 'complete',
        taskId: 't',
        memoryDecision: '待核对',
        skillDecision: '无',
        deferReason: '来源冲突需要核实',
        fingerprint: readDiscoAgentLearningStatus(root).fingerprint,
      },
    });
    expect(result.organizationDue).toBe(true);
    expect(readDiscoAgentLearningStatus(root).reviews.at(-1)?.deferredFingerprint).toEqual(
      result.fingerprint
    );
    expect(result.reviews.find((x) => x.taskId === 't')?.deferReason).toContain('冲突');
    expect(review(root).organizationDue).toBe(false);
    expect(readDiscoAgentLearningStatus(root).organizationDue).toBe(false);
  });
});
