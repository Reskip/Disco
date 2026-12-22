import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  prepareDiscoAgentRuntimeContext,
  readDiscoAgentLearningStatus,
} from '@disco/core/agent-runtime';
import {
  AgentRepository,
  SessionRepository,
  SkillLifecycleRepository,
  TaskRepository,
  type TenantScopeAwareDatabase,
} from '@disco/core/db';
import type {
  Agent,
  AgentMemoryUpsertInput,
  AuthenticatedParams,
  DiscoSkillLifecycleRecord,
  MemoryDecision,
} from '@disco/core/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentCapabilitiesService,
  discoverAgentCapabilityFiles,
  isAgentCapabilityEnabled,
} from './agent-capabilities.js';

afterEach(() => vi.restoreAllMocks());

function params(
  agentId: string,
  userId = 'user-1',
  role: 'member' | 'admin' | 'superadmin' = 'member'
): AuthenticatedParams {
  return {
    query: { agent_id: agentId },
    user: { user_id: userId, username: userId, role },
  } as AuthenticatedParams;
}

function agentFixture(agentId: string, workspacePath: string, owner = 'user-1'): Agent {
  return {
    agent_id: agentId,
    created_by: owner,
    display_name: '测试智能体',
    description: null,
    emoji: null,
    avatar_url: null,
    workspace_path: workspacePath,
    state: 'ready',
    error_message: null,
    archived: false,
    created_at: '2026-08-29T00:00:00.000Z',
    updated_at: '2026-08-29T00:00:00.000Z',
  } as Agent;
}

describe('agent capabilities', () => {
  it('records provenance, rejects stale corrections and preserves disabled memories', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'disco-memory-provenance-'));
    const agent = agentFixture('agent-1', root);
    vi.spyOn(AgentRepository.prototype, 'findOwnedById').mockResolvedValue(agent);
    vi.spyOn(SkillLifecycleRepository.prototype, 'findRecords').mockResolvedValue([]);
    const service = new AgentCapabilitiesService({} as TenantScopeAwareDatabase);
    try {
      const first = await service.create(
        {
          kind: 'memory',
          topic: '回复偏好',
          content: '先说结论。',
          source: 'user-explicit',
          source_session_id: 's1',
        },
        params('agent-1')
      );
      expect(first.content).toContain('"session_id":"s1"');
      expect(readDiscoAgentLearningStatus(root).pendingUpdates).toBe(1);
      await service.create(
        {
          kind: 'memory',
          topic: '回复偏好',
          content: '先说结论。',
          source: 'user-explicit',
          source_session_id: 's2',
        },
        params('agent-1')
      );
      expect(readDiscoAgentLearningStatus(root).pendingUpdates).toBe(1);
      await expect(
        service.create(
          {
            kind: 'memory',
            topic: '回复偏好',
            content: '多解释。',
            operation: 'replace',
            expected_updated_at: 'stale',
          },
          params('agent-1')
        )
      ).rejects.toThrow(/Memory changed/u);
      const corrected = await service.create(
        {
          kind: 'memory',
          topic: '回复偏好',
          content: '先说结论，最多两条依据。',
          operation: 'replace',
          expected_updated_at: first.updated_at,
          source: 'user-explicit',
          source_session_id: 's2',
        },
        params('agent-1')
      );
      expect(corrected.content).toContain('最多两条依据');
      expect(corrected.updated_at > first.updated_at).toBe(true);
      await service.patch(first.id, { enabled: false }, params('agent-1'));
      const updated = await service.create(
        { kind: 'memory', topic: '回复偏好', content: '偏好示例。', source_session_id: 's2' },
        params('agent-1')
      );
      expect(updated.enabled).toBe(false);
      expect(updated.content).toContain('"session_id":"s1"');
      expect(updated.content).toContain('"session_id":"s2"');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('authorizes the exact current task and agent before recording a learning review', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'disco-review-owner-'));
    const agent = agentFixture('agent-1', root);
    vi.spyOn(AgentRepository.prototype, 'findOwnedById').mockImplementation(async (_id, owner) =>
      owner === 'user-1' ? agent : null
    );
    const task = vi.spyOn(TaskRepository.prototype, 'findById').mockResolvedValue({
      task_id: 'task-1',
      session_id: 'session-1',
      created_by: 'user-1',
      status: 'running',
    } as never);
    const session = vi.spyOn(SessionRepository.prototype, 'findById').mockResolvedValue({
      session_id: 'session-1',
      agent_id: 'agent-1',
      created_by: 'user-1',
    } as never);
    const service = new AgentCapabilitiesService({} as TenantScopeAwareDatabase);
    const input = {
      kind: 'learning-review' as const,
      source_session_id: 'session-1',
      taskId: 'task-1',
      phase: 'complete' as const,
      memoryDecision: '无稳定新事实',
      skillDecision: '无已验证新方法',
    };
    try {
      await expect(
        service.create(input, params('agent-1', 'user-2', 'superadmin'))
      ).rejects.toThrow(/not found/u);
      session.mockResolvedValueOnce({
        session_id: 'session-1',
        agent_id: 'agent-other',
        created_by: 'user-1',
      } as never);
      await expect(service.create(input, params('agent-1'))).rejects.toThrow(
        /current running task/u
      );
      task.mockResolvedValueOnce({
        task_id: 'task-1',
        session_id: 'session-other',
        created_by: 'user-1',
        status: 'running',
      } as never);
      await expect(service.create(input, params('agent-1'))).rejects.toThrow(
        /current running task/u
      );
      task.mockResolvedValueOnce({
        task_id: 'task-1',
        session_id: 'session-1',
        created_by: 'user-1',
        status: 'completed',
      } as never);
      await expect(service.create(input, params('agent-1'))).rejects.toThrow(
        /current running task/u
      );
      const inspect = () => service.create({ ...input, phase: 'inspect' }, params('agent-1'));
      const view = await inspect();
      const role = view.profiles?.find((p) => p.field === 'responsibilities');
      if (!role) throw new Error('missing role');
      expect(view.profiles).toHaveLength(3);
      expect(role.body).not.toContain('disco:');
      const complete = {
        ...input,
        fingerprint: view.fingerprint,
        checkedIds: [],
        decisions: [],
        profileDecisions: [
          {
            id: role.id,
            revision: role.revision,
            content: '持续维护共享目录。',
            reason: '长期职责已明确。',
          },
        ],
      };
      expect((await service.create(complete, params('agent-1'))).applied).toBe(1);
      const list = discoverAgentCapabilityFiles(agent.agent_id, root);
      expect(list.find((x) => x.id === role.id)?.content).toContain('共享目录');
      vi.spyOn(SkillLifecycleRepository.prototype, 'findRecords').mockResolvedValue([]);
      const accepted = await service.get(role.id, params('agent-1'));
      expect(accepted.profile?.body).toBe('持续维护共享目录。');
      const edited = await service.patch(
        role.id,
        { content: '仅整理会议资料。', revision: accepted.profile?.revision },
        params('agent-1')
      );
      expect(edited.profile).not.toHaveProperty('locked');
      await expect(
        service.patch(role.id, { content: '过时', revision: role.revision }, params('agent-1'))
      ).rejects.toThrow(/刷新/);
      agent.description = '新的职责摘要';
      const changed = await inspect();
      const updated = changed.profiles?.find((p) => p.id === role.id);
      expect(updated?.body).toBe('仅整理会议资料。');
      expect(updated?.summary).toBe('新的职责摘要');
      await expect(service.create(complete, params('agent-1'))).rejects.toThrow(/变化/);
      expect(
        await service.create(
          {
            ...complete,
            profileDecisions: [
              {
                ...complete.profileDecisions[0]!,
                revision: updated!.revision,
                content: '仅整理会议资料与纪要。',
              },
            ],
          },
          params('agent-1')
        )
      ).toMatchObject({ applied: 1 });
      expect((await service.create(input, params('agent-1'))).reviews).toHaveLength(1);
      await service.create(input, params('agent-1'));
      expect(readDiscoAgentLearningStatus(root).reviews).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('discovers, edits, disables and removes only the selected agent files', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'disco-agent-capabilities-'));
    const skillPath = path.join(root, 'skills', 'summarize', 'SKILL.md');
    const staging = path.join(root, 'skills', 'summarize.staging-321-123456789');
    await mkdir(staging, { recursive: true });
    await writeFile(path.join(staging, 'SKILL.md'), '# Incomplete skill');
    const memoryPath = path.join(root, '.disco', 'memory', 'preferences.md');
    await mkdir(path.dirname(skillPath), { recursive: true });
    await mkdir(path.dirname(memoryPath), { recursive: true });
    await writeFile(
      skillPath,
      '---\nname: summary\ndescription: Summarize durable work\n---\n\n# Summary\n',
      'utf8'
    );
    await writeFile(
      memoryPath,
      '---\nversion: 1\ntopic: 用户偏好\nsource: user-explicit\nconfidence: 1\nstatus: active\ncreated_at: 2026-08-26T00:00:00.000Z\nupdated_at: 2026-08-26T00:00:00.000Z\n---\n# 用户偏好\n\n用户偏好简洁回答。\n',
      'utf8'
    );
    await writeFile(
      path.join(root, '.disco', 'capabilities.json'),
      '\uFEFF{\n  "version": 1,\n  "enabled": {\n    "memory:.disco/memory/preferences.md": true\n  }\n}\n',
      'utf8'
    );

    const agent = agentFixture('agent-1', root);
    vi.spyOn(AgentRepository.prototype, 'findOwnedById').mockImplementation(async (id, owner) =>
      id === agent.agent_id && owner === agent.created_by ? agent : null
    );
    let lifecycleRecords: DiscoSkillLifecycleRecord[] = [];
    vi.spyOn(SkillLifecycleRepository.prototype, 'findRecords').mockImplementation(
      async () => lifecycleRecords
    );
    vi.spyOn(SkillLifecycleRepository.prototype, 'findRecord').mockImplementation(
      async (id) => lifecycleRecords.find((record) => record.id === id) ?? null
    );
    vi.spyOn(SkillLifecycleRepository.prototype, 'setRecord').mockImplementation(async (record) => {
      lifecycleRecords = [
        ...lifecycleRecords.filter((candidate) => candidate.id !== record.id),
        record,
      ];
      return record;
    });
    vi.spyOn(SkillLifecycleRepository.prototype, 'appendAudit').mockResolvedValue({} as never);
    const service = new AgentCapabilitiesService({} as TenantScopeAwareDatabase);

    try {
      const initial = await service.find(params('agent-1'));
      const reader = await service.find({ ...params('agent-1'), provider: 'socketio' });
      const visible = reader.find((x) => x.memory);
      expect(visible?.memory?.evidence).toEqual([]);
      expect(visible?.content).toBe('用户偏好简洁回答。');
      expect(JSON.stringify(reader.filter((x) => x.profile))).not.toContain('disco:summary:');
      expect(initial).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'profile',
            relative_path: '.disco/IDENTITY.md',
            removable: false,
          }),
          expect.objectContaining({
            kind: 'profile',
            relative_path: '.disco/RESPONSIBILITIES.md',
            removable: false,
          }),
          expect.objectContaining({
            kind: 'profile',
            relative_path: '.disco/SOUL.md',
            removable: false,
          }),
          expect.objectContaining({
            kind: 'profile',
            relative_path: '.disco/USER.md',
            removable: false,
          }),
          expect.objectContaining({
            kind: 'skill',
            name: 'summary',
            enabled: true,
            lifecycle: expect.objectContaining({
              scope: 'agent',
              source: 'agent-generated',
              owner_user_id: 'user-1',
            }),
          }),
          expect.objectContaining({ kind: 'memory', name: '用户偏好', removable: true }),
        ])
      );
      expect(await readFile(path.join(root, '.disco', 'IDENTITY.md'), 'utf8')).toContain(
        'Disco 持久智能体'
      );
      expect(await readFile(path.join(root, '.disco', 'RESPONSIBILITIES.md'), 'utf8')).toContain(
        '维护自己的长期职责'
      );
      expect(await readFile(path.join(root, '.disco', 'SOUL.md'), 'utf8')).toContain('性格与原则');
      expect(await readFile(path.join(root, '.disco', 'USER.md'), 'utf8')).toContain('用户偏好');
      const soul = initial.find((entry) => entry.relative_path === '.disco/SOUL.md')!;
      await service.patch(soul.id, { content: '# 性格与原则\n\n先给结论。\n' }, params('agent-1'));
      expect(
        JSON.parse(await readFile(path.join(root, '.disco', 'agent.json'), 'utf8')).documents.soul
      ).toContain('先给结论');
      expect(await readFile(path.join(root, '.disco', 'SOUL.md'), 'utf8')).toContain('先给结论');

      const memory = initial.find((entry) => entry.relative_path.endsWith('preferences.md'))!;
      await service.patch(memory.id, { content: '# 用户偏好\n\n使用中文。\n' }, params('agent-1'));
      const storedMemory = await readFile(memoryPath, 'utf8');
      expect(storedMemory).toContain('source: user-explicit');
      expect(storedMemory).toContain('使用中文');
      expect(await readFile(path.join(root, '.disco', 'MEMORY.md'), 'utf8')).toContain(
        'memory/preferences.md'
      );
      const skill = initial.find((entry) => entry.kind === 'skill')!;

      const sessionWorkspace = path.join(root, 'sessions', 'session-after-edit');
      await mkdir(sessionWorkspace, { recursive: true });
      const runtimeAfterEdit = prepareDiscoAgentRuntimeContext({
        agentWorkspace: root,
        sessionWorkspace,
      });
      expect(runtimeAfterEdit.content).toContain('先给结论');
      expect(runtimeAfterEdit.content).toContain('使用中文');
      expect(runtimeAfterEdit.content).toContain('Summarize durable work');
      expect(runtimeAfterEdit.skill_files).toBe(1);
      expect(initial.filter((entry) => entry.kind === 'skill')).toHaveLength(1);

      await service.patch(skill.id, { enabled: false }, params('agent-1'));
      expect(isAgentCapabilityEnabled(root, 'skill', 'skills/summarize/SKILL.md')).toBe(false);
      expect(
        JSON.parse(
          (await readFile(path.join(root, '.disco', 'capabilities.json'), 'utf8')).replace(
            /^\uFEFF/u,
            ''
          )
        ).enabled
      ).toEqual({
        'memory:.disco/memory/preferences.md': true,
        'skill:skills/summarize/skill.md': false,
      });

      await service.patch(memory.id, { enabled: false }, params('agent-1'));
      const runtimeAfterDisable = prepareDiscoAgentRuntimeContext({
        agentWorkspace: root,
        sessionWorkspace,
      });
      expect(runtimeAfterDisable.content).not.toContain('使用中文');
      expect(runtimeAfterDisable.content).not.toContain('Summarize durable work');

      await service.patch(
        skill.id,
        { content: '# Updated skill\n\nNew behavior.\n' },
        params('agent-1')
      );
      expect(await readFile(skillPath, 'utf8')).toContain('New behavior');

      await expect(service.remove(skill.id, params('agent-1'))).rejects.toThrow(
        /confirmed uninstall action/i
      );
      expect(discoverAgentCapabilityFiles(agent.agent_id, root)).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: skill.id })])
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps internal managed-block markers out of capability descriptions', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'disco-agent-capability-description-'));
    const responsibilitiesPath = path.join(root, '.disco', 'RESPONSIBILITIES.md');
    await mkdir(path.dirname(responsibilitiesPath), { recursive: true });
    await writeFile(
      responsibilitiesPath,
      '# 长期职责\n\n<!-- disco:summary:start -->\n## 当前职责摘要\n\n维护自己的长期职责。\n<!-- disco:summary:end -->\n',
      'utf8'
    );

    try {
      const responsibilities = discoverAgentCapabilityFiles(
        'agent-1' as Agent['agent_id'],
        root
      ).find((entry) => entry.relative_path === '.disco/RESPONSIBILITIES.md');
      expect(responsibilities?.description).toBe('维护自己的长期职责。');
      expect(responsibilities?.description).not.toContain('disco:summary');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects another member and an unavailable Agent', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'disco-agent-auth-'));
    const agent = agentFixture('agent-2', root, 'owner');
    vi.spyOn(AgentRepository.prototype, 'findOwnedById').mockImplementation(async (id, owner) =>
      id === agent.agent_id && owner === agent.created_by ? agent : null
    );
    vi.spyOn(SkillLifecycleRepository.prototype, 'findRecords').mockResolvedValue([]);
    const service = new AgentCapabilitiesService({} as TenantScopeAwareDatabase);
    try {
      await expect(service.find(params('agent-2', 'other'))).rejects.toThrow(/not found/i);
      await expect(service.find(params('agent-2', 'admin', 'superadmin'))).rejects.toThrow(
        /not found/i
      );
      agent.state = 'failed';
      await expect(service.find(params('agent-2', 'owner'))).rejects.toThrow(/not found/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('saves structured memory by topic without duplicate files or no-op rewrites', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'disco-agent-memory-'));
    const agent = agentFixture('agent-memory', root);
    vi.spyOn(AgentRepository.prototype, 'findOwnedById').mockImplementation(async (id, owner) =>
      id === agent.agent_id && owner === agent.created_by ? agent : null
    );
    vi.spyOn(SkillLifecycleRepository.prototype, 'findRecords').mockResolvedValue([]);
    const service = new AgentCapabilitiesService({} as TenantScopeAwareDatabase);

    try {
      const created = await service.create(
        {
          kind: 'memory',
          topic: '回归口令',
          content: '口令是银杏钟摆-8274。',
          source: 'user-explicit',
          source_session_id: 'session-1',
        },
        params('agent-memory')
      );
      expect(created).toMatchObject({ kind: 'memory', name: '回归口令', enabled: true });
      expect(created.content).toContain('source: user-explicit');
      expect(created.content).toContain('confidence: 1');
      expect(created.content).toContain('银杏钟摆-8274');
      expect(await readFile(path.join(root, '.disco', 'MEMORY.md'), 'utf8')).toContain(
        created.relative_path.replace(/^\.disco\//u, '')
      );

      const target = path.join(root, ...created.relative_path.split('/'));
      const firstMtime = (await stat(target)).mtimeMs;
      const duplicate = await service.create(
        {
          kind: 'memory',
          topic: '回归口令',
          content: '口令是银杏钟摆-8274。',
        },
        params('agent-memory')
      );
      expect(duplicate.id).toBe(created.id);
      expect((await stat(target)).mtimeMs).toBe(firstMtime);
      expect(
        (await readdir(path.join(root, '.disco', 'memory'))).filter((name) => name.endsWith('.md'))
      ).toHaveLength(1);

      const replaced = await service.create(
        {
          kind: 'memory',
          topic: '回归口令',
          content: '口令已经更新为海盐星轨-9136。',
          operation: 'replace',
        },
        params('agent-memory')
      );
      expect(replaced.id).toBe(created.id);
      expect(replaced.content).toContain('海盐星轨-9136');
      expect(replaced.content).not.toContain('银杏钟摆-8274');

      await expect(
        service.create(
          { kind: 'memory', topic: '越权', content: '不应写入。' },
          params('agent-memory', 'other')
        )
      ).rejects.toThrow(/not found/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('按证据整理记忆', () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });
  async function setup() {
    const root = await mkdtemp(path.join(os.tmpdir(), 'disco-organize-'));
    roots.push(root);
    const agent = agentFixture('agent-1', root);
    agent.description = '文稿校对。';
    const p = params('agent-1');
    vi.spyOn(AgentRepository.prototype, 'findOwnedById').mockResolvedValue(agent);
    vi.spyOn(SkillLifecycleRepository.prototype, 'findRecords').mockResolvedValue([]);
    vi.spyOn(TaskRepository.prototype, 'findById').mockResolvedValue({
      task_id: 't',
      session_id: 's',
      created_by: 'user-1',
      status: 'running',
      full_prompt: '撤回周报排版规则。每周一提交简报。',
    } as never);
    vi.spyOn(SessionRepository.prototype, 'findById').mockResolvedValue({
      session_id: 's',
      agent_id: 'agent-1',
      created_by: 'user-1',
    } as never);
    const service = new AgentCapabilitiesService({} as TenantScopeAwareDatabase);
    const mcp = { ...p, provider: 'mcp' } as AuthenticatedParams;
    const base = {
      kind: 'learning-review' as const,
      taskId: 't',
      source_session_id: 's',
      memoryDecision: '依据范围核对',
      skillDecision: '不适用',
    };
    const inspect = (cursor?: number, fingerprint?: string) =>
      service.create({ ...base, phase: 'inspect', cursor, fingerprint }, mcp);
    const complete = (fingerprint: string, checkedIds: string[], decisions: MemoryDecision[]) =>
      service.create({ ...base, phase: 'complete', fingerprint, checkedIds, decisions }, mcp);
    const add = (topic: string, content: string, options: Partial<AgentMemoryUpsertInput> = {}) =>
      service.create({ kind: 'memory', topic, content, source: 'user-explicit', ...options }, p);
    const context = () =>
      prepareDiscoAgentRuntimeContext({
        agentWorkspace: root,
        sessionWorkspace: path.join(root, 'sessions', 's'),
      }).content;
    const items = async () => (await service.find(p)).filter((x) => x.kind === 'memory');
    return { p, root, service, mcp, add, context, inspect, complete, items };
  }

  it('applies multiple roles together, splits out personal conditions and rejects conflicting transfers', async () => {
    const { p, service, add, inspect, mcp, context } = await setup();
    const source = await add('审校与格式', '负责核对稿件。作者习惯使用全角标点。');
    const single = await add('分工', '只处理授权稿件。');
    const transfer = async (content: string) => {
      const view = await inspect();
      const role = view.profiles?.find((x) => x.field === 'responsibilities');
      if (!role) throw new Error('missing profile');
      const input = {
        kind: 'learning-review' as const,
        phase: 'complete' as const,
        taskId: 't',
        source_session_id: 's',
        memoryDecision: '拆分',
        skillDecision: '无需技能',
        fingerprint: view.fingerprint,
        checkedIds: [source.id, single.id],
        decisions: [],
        profileDecisions: [
          {
            id: role.id,
            revision: role.revision,
            reason: '长期分工与个人排版分开。',
            content,
            fromMemories: [
              { id: source.id, remaining: '作者习惯使用全角标点。', topic: '排版习惯' },
              { id: single.id },
            ],
          },
        ],
      };
      await expect(
        service.create(
          { ...input, decisions: [{ id: single.id, action: 'archive', reason: '冲突' }] },
          mcp
        )
      ).rejects.toThrow(/一个整理去向/);
      const principle = view.profiles?.find((x) => x.field === 'soul');
      if (!principle) throw new Error('missing principles');
      const result = await service.create(
        {
          ...input,
          profileDecisions: [
            ...input.profileDecisions,
            {
              id: principle.id,
              revision: principle.revision,
              content: '尊重原文语气。',
              reason: '明确工作原则',
            },
          ],
        },
        mcp
      );
      expect(result.applied).toBe(2);
      return service.get(role.id, p);
    };
    await service.patch(source.id, { scope: '投稿时' }, p);
    const accepted = await transfer('核对稿件，只处理已授权的内容。');
    expect(context()).toContain('尊重原文语气。');
    expect(accepted.profile?.body).toBe('核对稿件，只处理已授权的内容。');
    expect((await service.get(single.id, p)).memory?.use).toBe('archived');
    expect((await service.get(source.id, p)).memory).toMatchObject({
      scope: '投稿时',
      body: '作者习惯使用全角标点。',
      use: 'active',
    });
    expect(context()).toContain('核对稿件，只处理已授权的内容。');
    expect(context()).toContain('作者习惯使用全角标点。');
    expect(context()).not.toContain('负责核对稿件。');
  });
  it('merges different names and restores the sources together on undo', async () => {
    const { p, service, add, context, inspect, complete, items, root } = await setup();
    const a = await add('文字格式', '项目通讯用短句。', { scope: '项目通讯' });
    const b = await add('简报语气', '项目通讯不要用长句。', { scope: '项目通讯' });
    const c = await add('文字格式', '合同保留原句。', { scope: '合同' });
    expect(a.id).not.toBe(c.id);
    const ids = [a.id, c.id, b.id];
    const snap = await inspect();
    expect(snap.inventory).toHaveLength(3);
    const decision: MemoryDecision = {
      action: 'merge',
      id: a.id,
      absorb: [b.id],
      topic: '项目通讯',
      content: '用短句，每句只写一个要点。',
      reason: '同一对象和范围',
    };
    await expect(complete(snap.fingerprint, [a.id, b.id], [decision])).rejects.toThrow(/每一项/);
    await expect(complete(snap.fingerprint, ids, [decision, decision])).rejects.toThrow(/重复选择/);
    await expect(
      complete(snap.fingerprint, ids, [{ ...decision, absorb: ['other-agent-id'] }])
    ).rejects.toThrow(/核对过/);
    expect(await complete(snap.fingerprint, ids, [decision])).toMatchObject({
      applied: 1,
      skipped: 0,
    });
    const done = await service.get(a.id, p);
    expect(done.id).toBe(a.id);
    expect((await items()).find((x) => x.id === b.id)?.memory).toMatchObject({
      use: 'archived',
      successor: a.id,
    });
    expect(context()).toContain('每句只写一个要点');
    expect(context()).not.toContain('不要用长句');
    expect(context()).toContain('合同保留原句');
    expect(await readFile(path.join(root, '.disco', 'MEMORY.md'), 'utf8')).not.toContain(
      '简报语气'
    );
    await service.patch(a.id, { action: 'undo', changeId: done.memory?.undo?.id }, p);
    expect(context()).toContain('项目通讯不要用长句');
    expect(context()).not.toContain('每句只写一个要点');
    expect((await items()).filter((x) => x.memory?.use === 'active')).toHaveLength(3);
    const retry = await inspect();
    expect(await complete(retry.fingerprint, ids, [decision])).toMatchObject({
      skipped: 1,
      applied: 0,
    });
  });
  it('keeps manually retained reference material out of startup and automatic review', async () => {
    const { p, service, mcp, add, context, inspect, complete } = await setup();
    const a = await add('安装偏好', '先配置路径。');
    const b = await add('安装资料', '大量附件'.repeat(8000), { use: 'reference' });
    const snap = await inspect();
    expect(snap.total).toBe(1);
    expect(snap.nextCursor).toBeUndefined();
    expect(JSON.stringify(snap)).not.toContain('大量附件');
    expect(context()).not.toMatch(/大量附件|安装资料/);
    await expect(
      service.create(
        {
          kind: 'memory',
          use: 'reference',
          taskId: 't',
          source_session_id: 's',
          topic: '新资料',
          content: '文件清单',
          fingerprint: snap.fingerprint,
        },
        mcp
      )
    ).rejects.toThrow(/原会话/);
    await expect(
      complete(
        snap.fingerprint,
        [a.id],
        [{ id: b.id, action: 'revise', reason: '改写', content: '其他' }]
      )
    ).rejects.toThrow(/有效记忆/);
    expect((await service.get(b.id, p)).memory?.body).toHaveLength(32000);
  });

  it('pages a selected live rule without accepting a recall as an inspection or revealing disabled content', async () => {
    const { p, mcp, add, service, complete, context } = await setup();
    const rule = '先'.repeat(1599) + '🌙' + '后'.repeat(880);
    const a = await add('工作偏好', rule);
    const recall = (targetId?: string, fingerprint?: string, cursor?: number) =>
      service.create(
        {
          kind: 'learning-review',
          phase: 'recall',
          taskId: 't',
          source_session_id: 's',
          targetId,
          fingerprint,
          cursor,
        },
        mcp
      );
    expect(context()).not.toContain('先先先');
    const catalog = await recall();
    expect(catalog.topics?.map((x) => x.id)).toContain(a.id);
    const head = await recall(a.id, catalog.fingerprint);
    expect(head.nextCursor).toBe(1599);
    const tail = await recall(a.id, catalog.fingerprint, head.nextCursor);
    expect([head.recall?.content, tail.recall?.content].join('')).toBe(rule);
    await expect(complete(catalog.fingerprint, [a.id], [])).rejects.toThrow(/完整读取/);
    await service.patch(a.id, { enabled: false }, p);
    await expect(recall(a.id, catalog.fingerprint)).rejects.toThrow(/变化/);
    await expect(recall(a.id, (await recall()).fingerprint)).rejects.toThrow(/不可用/);
  });

  it('budgets the proposed batch and rejects logs without truncating previous rules', async () => {
    const { add, inspect, service, mcp, complete, items } = await setup();
    const legacy = await add('旧规则', '旧'.repeat(2600));
    const snap = await inspect();
    expect(snap.budget?.used).toBeGreaterThan(2400);
    await expect(complete(snap.fingerprint, [legacy.id], [])).rejects.toThrow(/合计/);
    expect((await inspect()).organizationDue).toBe(true);
    const save = (content: string) =>
      service.create(
        {
          kind: 'memory',
          taskId: 't',
          source_session_id: 's',
          topic: '交付',
          reason: '独立的交付偏好',
          content,
          fingerprint: snap.fingerprint,
        },
        mcp
      );
    await expect(save('使用 PDF。')).rejects.toThrow(/合计/);
    await expect(save('长'.repeat(601))).rejects.toThrow(/600/);
    await expect(save('用户说要纯文本。用户又说要保留页码。')).rejects.toThrow(/现行做法/);
    await expect(
      save('文稿校对以后始终保留交付版本的页码。\n\n文稿校对以后始终保留交付版本的页码。')
    ).rejects.toThrow(/重复/);
    expect((await items())[0]?.memory?.body).toHaveLength(2600);
    expect(
      await complete(
        snap.fingerprint,
        [legacy.id],
        [{ id: legacy.id, action: 'revise', content: '打印时保留页码。', reason: '归纳' }]
      )
    ).toMatchObject({ applied: 1 });
    const fresh = await inspect();
    expect(fresh.budget?.used).toBeLessThan(600);
    expect(fresh.memories?.[0]?.content).toBe('打印时保留页码。');
  });
  it('does not turn a fragment of a correction or a negated brief into a rule', async () => {
    const { add, context, inspect, complete } = await setup();
    const a = await add('周报排版', '首页写日期。');
    const b = await add('资料外发', '请勿对外发送。', { source: 'agent-inference' });
    const snap = await inspect();
    const result = await complete(
      snap.fingerprint,
      [a.id, b.id],
      [
        {
          id: a.id,
          action: 'revise',
          content: '周报排版',
          quote: '撤回周报排版规则。',
          reason: '核对修订内容',
        },
        { id: b.id, action: 'revise', brief: '对外发送。', reason: '核对简写' },
      ]
    );
    expect(result).toMatchObject({ applied: 0, skipped: 2 });
    expect(context()).toContain('首页写日期');
    expect(context()).toContain('请勿对外发送');
  });
  it('rejects stale edits and keeps manual changes available for the next review', async () => {
    const { p, service, add, context, inspect, complete } = await setup();
    const a = await add('提醒', '周五核对。');
    const b = await add('时间', '周五复查。');
    const snap = await inspect();
    const edited = await service.patch(
      b.id,
      { revision: b.memory?.revision, content: '改到周六。' },
      p
    );
    expect(edited.memory).not.toHaveProperty('locked');
    await expect(complete(snap.fingerprint, [a.id, b.id], [])).rejects.toThrow(/变化/);
    await expect(
      service.patch(b.id, { revision: b.memory?.revision, content: '覆盖' }, p)
    ).rejects.toThrow(/更新/);
    const next = await inspect();
    expect(
      await complete(
        next.fingerprint,
        [a.id, b.id],
        [{ id: b.id, action: 'revise', content: '周六复查。', reason: '明确复查时间' }]
      )
    ).toMatchObject({ applied: 1 });
    expect(context()).toContain('周六复查。');
  });
  it('withholds reference bodies and revoked instructions even after other topics change', async () => {
    const { p, service, add, context, inspect, complete, root } = await setup();
    const a = await add('周报排版', '插入三栏图表。');
    const b = await add('课程笔记', '八月课程的案例。', { use: 'reference' });
    const c = await add('输出检查', '先检查字段。旧版使用了七列。', { source: 'agent-inference' });
    const snap = await inspect();
    const retire: MemoryDecision = {
      id: a.id,
      action: 'withdraw',
      reason: '用户撤回',
      quote: '撤回周报排版规则。',
    };
    await expect(
      complete(snap.fingerprint, [a.id, c.id], [{ ...retire, quote: '用户没有说过' }])
    ).rejects.toThrow(/原文/);
    const result = await complete(
      snap.fingerprint,
      [a.id, c.id],
      [retire, { id: c.id, action: 'revise', brief: '先检查字段。', reason: '精简' }]
    );
    expect(result.applied).toBe(2);
    expect(context()).not.toContain('课程笔记');
    expect(context()).not.toMatch(/三栏图表|八月课程|使用了七列/);
    await add('周末', '不安排会议。');
    expect(context()).not.toMatch(/三栏图表|八月课程|使用了七列/);
    await service.patch(b.id, { enabled: false }, p);
    expect(context()).not.toContain('课程笔记');
    await service.remove(c.id, p);
    await expect(add('输出检查', '新记录')).rejects.toThrow(/重建/);
    expect(context()).not.toContain('检查字段');
    expect(await readFile(path.join(root, '.disco', 'memory-changes.json'), 'utf8')).not.toContain(
      '使用了七列'
    );
  });
  it('keeps the full recurring action in both resumed and fresh tasks, including exceptions', async () => {
    const { root, p, service, add, context, inspect, complete } = await setup();
    const body = '核对完文稿后同步更新目录。草稿除外。写入后复查。';
    const rule = await add('目录维护', body);
    const intro = context();
    const initial = await inspect();
    const role = initial.profiles?.find((x) => x.field === 'responsibilities');
    if (!role) throw new Error('missing profile');
    await service.patch(role.id, { revision: role.revision, content: '负责图书编校。' }, p);
    await expect(complete(initial.fingerprint, [rule.id], [])).rejects.toThrow(/变化/);
    const next = await inspect();
    await complete(
      next.fingerprint,
      [rule.id],
      [{ id: rule.id, action: 'revise', brief: '核对完文稿后同步更新目录。', reason: '精简' }]
    );
    const fresh = () =>
      prepareDiscoAgentRuntimeContext({
        agentWorkspace: root,
        sessionWorkspace: path.join(root, 'sessions', 'another'),
      }).content;
    expect(intro).toContain(body);
    for (const load of [context, fresh]) {
      expect(load()).toContain(body);
      expect(load()).toContain('负责图书编校。');
    }
    await service.patch(rule.id, { enabled: false }, p);
    for (const load of [context, fresh]) expect(load()).not.toContain('核对完文稿后');
  });
  it('requires a complete inspected snapshot before an automated save, detects changed inputs and preserves other scopes', async () => {
    const { p, mcp, service, add, inspect, complete, items } = await setup();
    const a = await add('行程', '照旧');
    const b = await add('长规则', '开头' + '甲'.repeat(17500) + '末尾');
    const first = await inspect();
    const data = {
      kind: 'memory' as const,
      topic: '时间表',
      content: '每周一提交简报。',
      source: 'user-explicit' as const,
      quote: '每周一提交简报。',
      source_session_id: 's',
      taskId: 't',
      fingerprint: first.fingerprint,
      reason: '独立的周期',
    };
    await expect(service.create(data, mcp)).rejects.toThrow(/完整读取/);
    await expect(complete(first.fingerprint, [a.id, b.id], [])).rejects.toThrow(/完整读取/);
    let page = first;
    let text = '';
    for (;;) {
      text += page.memories?.map((x) => x.content).join('');
      if (!page.nextCursor) break;
      page = await inspect(page.nextCursor, page.fingerprint);
    }
    expect(text).toContain('开头' + '甲'.repeat(17500) + '末尾');
    await expect(service.create({ ...data, sensitive: true }, mcp)).rejects.toThrow(/未保存/);
    await expect(
      service.create(
        {
          ...data,
          source: 'agent-inference',
          target_id: a.id,
          expected_updated_at: a.updated_at,
          operation: 'replace',
        },
        mcp
      )
    ).rejects.toThrow(/不能覆盖/);
    await expect(service.create(data, mcp)).rejects.toThrow(/合计/);
    await complete(
      first.fingerprint,
      [a.id, b.id],
      [{ id: b.id, action: 'revise', content: '先核验。', reason: '提炼' }]
    );
    const compact = { ...data, fingerprint: (await inspect()).fingerprint };
    await service.create(compact, mcp);
    await expect(service.create(compact, mcp)).rejects.toThrow(/变化/);
    expect(await items()).toHaveLength(3);
    await service.patch(b.id, { enabled: false }, p);
    const last = await inspect();
    expect(last.nextCursor).toBeUndefined();
    expect(last.total).toBe(2);
  });
  it('skips ambiguous withdrawals and resumes an interrupted multi-file publication', async () => {
    const { p, add, context, inspect, complete, root } = await setup();
    const a = await add('周报排版', '只保留一页。');
    const b = await add('周一排版', '同一页展示。');
    const snap = await inspect();
    const ids = [a.id, b.id];
    const decision: MemoryDecision = {
      id: a.id,
      action: 'merge',
      absorb: [b.id],
      reason: '同一主题',
    };
    await expect(complete(snap.fingerprint, ids, [decision])).rejects.toThrow(/完整新正文/);
    await complete(snap.fingerprint, ids, [
      { id: a.id, action: 'withdraw', quote: '周报排版', reason: '没有明确动词' },
    ]);
    expect(context()).toContain('只保留一页');
    const fresh = await inspect();
    await complete(fresh.fingerprint, ids, [{ ...decision, content: '周一的周报合为一页。' }]);
    const file = path.join(root, '.disco', 'memory-changes.json');
    const log = JSON.parse(await readFile(file, 'utf8'));
    log.writing = log.history;
    await writeFile(file, JSON.stringify(log));
    await writeFile(path.join(root, b.relative_path), log.writing[0].edits[1].before);
    const reopened = new AgentCapabilitiesService({} as TenantScopeAwareDatabase);
    expect((await reopened.get(b.id, p)).memory?.successor).toBe(a.id);
    expect(context()).toContain('周一的周报合为一页');
    expect(context()).not.toContain('同一页展示');
    expect(JSON.parse(await readFile(file, 'utf8')).writing).toBeUndefined();
  });
  it('invalidates reused sessions at the expiry boundary without writing a memory file', async () => {
    const { add, context } = await setup();
    const now = Date.now();
    await add('本月约定', '特殊时段。', { expires_at: new Date(now + 60000).toISOString() });
    expect(context()).toContain('特殊时段');
    vi.spyOn(Date, 'now').mockReturnValue(now + 60001);
    expect(context()).not.toContain('特殊时段');
  });
});
