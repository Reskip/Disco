import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { resolveDiscoUserWorkspaceDirectory } from '@disco/core';
import { getConfigPath, getUserWorkspacesRoot } from '@disco/core/config';
import {
  createDatabaseAsync,
  deleteFrom,
  eq,
  insert,
  messages,
  runMigrations,
  ScheduleRepository,
  SessionRepository,
  sessions,
  type TenantScopeAwareDatabase,
  UploadRepository,
  UsersRepository,
  update,
} from '@disco/core/db';
import {
  type KnowledgeOwner,
  type KnowledgeSummaryProgress,
  type MessageID,
  MessageRole,
  type Session,
  type SessionID,
  type User,
} from '@disco/core/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackgroundSchedules } from '../services/background-schedules';
import * as documents from './documents';
import { extractCases } from './editorial';
import { OpenVikingError } from './openviking';
import { approvedTranscriptCwd, KnowledgeRuntime, knowledgePaths } from './runtime';

// SQLite has no write gate. Preserve the real repositories and emulate only
// PostgreSQL's active tenant gate at its existing enforcement seam.
const { assertTenantWritable } = vi.hoisted(() => ({ assertTenantWritable: vi.fn() }));
vi.mock('@disco/core/db', async (original) => ({
  ...(await original<typeof import('@disco/core/db')>()),
  assertTenantWritable,
}));

describe('knowledge background synchronization', () => {
  let root: string;
  let db: Awaited<ReturnType<typeof createDatabaseAsync>>;
  let runtime: KnowledgeRuntime;
  let primary: User;
  let secondary: User;
  let owner: KnowledgeOwner;
  let otherOwner: KnowledgeOwner;

  beforeEach(async ({ task }) => {
    root = await mkdtemp(join(tmpdir(), 'disco-kb-runtime-'));
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    await mkdir(join(root, '.disco'));
    vi.stubEnv('DISCO_HOME', root);
    vi.stubEnv('DISCO_DATA_HOME', root);
    vi.stubEnv('DISCO_KNOWLEDGE_CONFIG', join(root, 'knowledge', 'runtime.json'));
    vi.stubEnv('DISCO_KNOWLEDGE_PRIVATE_ROOTS', '[]');
    assertTenantWritable.mockReset().mockResolvedValue(undefined);
    // Account schedule cursor writes open another SQLite connection.
    db = await createDatabaseAsync({
      dialect: 'sqlite',
      url: task.meta.sharedConnections ? 'file::memory:?cache=shared' : ':memory:',
    });
    await runMigrations(db);
    const users = new UsersRepository(db);
    primary = (await users.create({
      username: 'runtime_qa_alpha',
      email: 'runtime_qa_alpha@example.invalid',
      name: '甲',
      role: 'member',
    })) as User;
    secondary = (await users.create({
      username: 'runtime_qa_beta',
      email: 'runtime_qa_beta@example.invalid',
      name: '乙',
      role: 'member',
    })) as User;
    owner = { tenantId: 'default', userId: primary.user_id };
    otherOwner = { tenantId: 'default', userId: secondary.user_id };
    runtime = new KnowledgeRuntime({}, db as unknown as TenantScopeAwareDatabase, {});
    runtime.start();
  }, 30_000);

  afterEach(async () => {
    await runtime?.stop();
    (db as unknown as { $client?: { close: () => void } })?.$client?.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    const actual = resolve(root);
    if (!actual.startsWith(`${resolve(tmpdir())}${sep}`) || !actual.includes('disco-kb-runtime-'))
      throw new Error('Unsafe cleanup target');
    await rm(actual, { recursive: true, force: true, maxRetries: 5 });
  });

  const createSession = (user: User, title: string) =>
    new SessionRepository(db).create({
      created_by: user.user_id,
      title,
      working_directory: join(root, user.user_id, randomUUID()),
    });

  it('restores real engine health without indexing work, blocking status, or probing every poll', async () => {
    let complete!: () => void;
    const probe = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            complete = resolve;
          })
      )
      .mockResolvedValue(undefined);
    Object.defineProperty(runtime, 'engine', { value: { probe } });
    const before = await runtime.status(owner);
    expect(before.engine?.status).toBe('unavailable');
    await runtime.status(owner);
    expect(probe).toHaveBeenCalledTimes(1);
    complete();
    await Promise.all(
      (runtime as unknown as { engineProbes: Map<string, Promise<void>> }).engineProbes.values()
    );
    expect((await runtime.status(owner)).engine?.status).toBe('ready');
    expect(probe).toHaveBeenCalledTimes(1);
    await runtime.status(otherOwner);
    await Promise.all(
      (runtime as unknown as { engineProbes: Map<string, Promise<void>> }).engineProbes.values()
    );
    expect(probe).toHaveBeenCalledTimes(2);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 61_000);
    await runtime.status(owner);
    await Promise.all(
      (runtime as unknown as { engineProbes: Map<string, Promise<void>> }).engineProbes.values()
    );
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it('does not let an older successful probe erase a newer semantic search failure', async () => {
    await runtime.library.upsertSource(owner, {
      source: 'manual',
      sourceId: 'probe-race',
      kind: 'note',
      title: '保存资料',
      markdown: '保留所有可访问的资料。',
    });
    let complete!: () => void;
    const probe = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        })
    );
    Object.defineProperty(runtime, 'engine', {
      value: { probe, search: vi.fn().mockRejectedValue(new Error('offline')) },
    });
    await runtime.status(owner);
    await runtime.search(owner, { query: '如何保存资料' });
    const failed = (await runtime.status(owner)).engine;
    expect(failed?.status).toBe('unavailable');
    expect(failed?.message).toContain('语义检索暂不可用');
    complete();
    await Promise.all(
      (runtime as unknown as { engineProbes: Map<string, Promise<void>> }).engineProbes.values()
    );
    expect((await runtime.status(owner)).engine).toEqual(failed);
  });

  it('caches probe failure without exposing provider text or treating configured engine as ready', async () => {
    const probe = vi.fn().mockRejectedValue(new Error('PRIVATE_CREDENTIAL'));
    Object.defineProperty(runtime, 'engine', { value: { probe } });
    await runtime.status(owner);
    await Promise.all(
      (runtime as unknown as { engineProbes: Map<string, Promise<void>> }).engineProbes.values()
    );
    const failed = await runtime.status(owner);
    expect(failed.engine?.status).toBe('unavailable');
    expect(failed.engine?.message).not.toContain('PRIVATE_CREDENTIAL');
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('does not let an older failed probe erase newer search success, or start a probe after stop', async () => {
    await runtime.library.upsertSource(owner, {
      source: 'manual',
      sourceId: 'probe-success-race',
      kind: 'note',
      title: '保存资料',
      markdown: '完整保存资料。',
    });
    let reject!: (error: Error) => void;
    const probe = vi.fn(
      () =>
        new Promise<void>((_resolve, fail) => {
          reject = fail;
        })
    );
    Object.defineProperty(runtime, 'engine', {
      value: { probe, search: vi.fn().mockResolvedValue([]) },
    });
    await runtime.status(owner);
    await runtime.search(owner, { query: '怎样保存资料' });
    reject(new Error('old failure'));
    await Promise.all(
      (runtime as unknown as { engineProbes: Map<string, Promise<void>> }).engineProbes.values()
    );
    expect((await runtime.status(owner)).engine?.status).toBe('ready');
    runtime.observe(otherOwner);
    await runtime.stop();
    expect(probe).toHaveBeenCalledTimes(1);
  });
  // Seed canonical rows directly to isolate the worker's reads.
  const append = (session: Session, index: number, content: string) =>
    insert(db, messages)
      .values({
        message_id: randomUUID() as MessageID,
        session_id: session.session_id as SessionID,
        created_at: new Date(),
        type: 'user',
        role: MessageRole.USER,
        index,
        timestamp: new Date(Date.now() - 96 * 3600_000 + index * 1000),
        content_preview: content,
        data: { content },
      })
      .run();

  it('only schedules inactive, explicitly archived or manually requested conversations and points to the correct message', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    runtime.settings.conversationsOnly = true;
    const now = Date.now();
    const live = await createSession(primary, '正在沟通');
    const archived = await createSession(primary, '主动归档');
    const indirect = await createSession(primary, '跟随上级归档');
    const idle = await createSession(primary, '近期对话');
    const seed = async (session: Session, index = 0) => {
      const body = '😀 证据 ' + index;
      await insert(db, messages)
        .values({
          message_id: randomUUID() as MessageID,
          session_id: session.session_id,
          created_at: new Date(now),
          timestamp: new Date(now - 12000 + index),
          role: MessageRole.USER,
          type: 'user',
          index,
          content_preview: body,
          data: { content: body },
        })
        .run();
    };
    for (const s of [archived, indirect, idle, live]) await seed(s);
    for (let i = 1; i < 10; i++) await seed(live, i);
    const repository = new SessionRepository(db);
    const archive = (s: Session, reason: 'manual' | 'parent_archived') =>
      update(db, sessions)
        .set({ archived: true, archived_reason: reason })
        .where(eq(sessions.session_id, s.session_id))
        .run();
    await archive(archived, 'manual');
    await archive(indirect, 'parent_archived');
    await runtime.runOnce(false);
    const { evaluateBatch } = await import('./hourly-batch.js');
    const snap = () => runtime.library.summarySnapshot(owner);
    const idOf = (s: Session) => runtime.library.entryId(owner, 'disco', s.session_id);
    expect(evaluateBatch(await snap(), undefined, now).waiting.map((e) => e.id)).toEqual([
      idOf(archived),
    ]);
    expect(evaluateBatch(await snap(), undefined, now + 72 * 3600000 - 12001).waiting).toHaveLength(
      1
    );
    expect(evaluateBatch(await snap(), undefined, now + 72 * 3600000).waiting).toHaveLength(4);
    expect(await runtime.requestConversation(otherOwner, live.session_id)).toBe('unavailable');
    expect(await runtime.requestConversation(owner, live.session_id)).toBe('queued');
    expect(await runtime.requestConversation(owner, live.session_id)).toBe('queued');
    expect(evaluateBatch(await snap(), undefined, now).waiting.map((e) => e.id)).toEqual([
      idOf(live),
      idOf(archived),
    ]);
    const original = (await runtime.library.get(owner, idOf(live)))!;
    const start = original.markdown.indexOf('证据 4');
    const ctx = await runtime.passage(
      owner,
      original.entry.id,
      original.contentHash,
      start,
      start + 4
    );
    expect(ctx?.mode).toBe('session');
    expect(ctx?.messages).toHaveLength(7);
    expect(ctx?.messages[3]).toMatchObject({ text: '😀 证据 4', highlight: [3, 7] });
    expect(ctx?.messageId).toBeTruthy();
    expect(ctx?.earlier).toBe(0);
    expect(ctx?.later).toBe(8);
    const earlier = await runtime.passage(
      owner,
      original.entry.id,
      original.contentHash,
      start,
      start + 4,
      ctx?.earlier
    );
    expect(earlier?.messages).toHaveLength(1);
    expect(earlier?.later).toBe(1);
    const back = await runtime.passage(
      owner,
      original.entry.id,
      original.contentHash,
      start,
      start + 4,
      earlier?.later
    );
    expect(back?.messages).toEqual(ctx?.messages);
    expect(
      await runtime.passage(otherOwner, original.entry.id, original.contentHash, start, start + 4)
    ).toBeUndefined();
    expect(
      await runtime.passage(owner, original.entry.id, '0'.repeat(64), start, start + 4)
    ).toBeUndefined();
    await archive(live, 'manual');
    expect(
      (await runtime.passage(owner, original.entry.id, original.contentHash, start, start + 4))
        ?.mode
    ).toBe('archive');
    expect((await repository.findById(live.session_id))?.archived).toBe(true);
    await runtime.library.markSummarized(owner, original.entry.id, original.contentHash);
    expect(await runtime.requestConversation(owner, live.session_id)).toBe('current');
    clock.mockRestore();
  }, 30000);

  it('records exactly one usage event per provider response, scoped to its owner and merged into the dashboard', async () => {
    const { openVikingAccountId } = await import('./openviking.js');
    const { drainUsage } = await import('./usage.js');
    const { LeaderboardService } = await import('../services/leaderboard.js');
    const { taskUsageLedger } = await import('@disco/core/db');
    const config = join(root, 'billing.json');
    const scope = openVikingAccountId(owner),
      folder = join(root, 'summary-usage', scope);
    await mkdir(folder, { recursive: true });
    const attempt = 'b'.repeat(64),
      at = new Date();
    const row = {
      scope,
      attempt,
      completedAt: at.toISOString(),
      model: 'gpt-6.1-sol',
      inputTokens: 200,
      outputTokens: 50,
      cachedInputTokens: 100,
    };
    const store = () => writeFile(join(folder, attempt + '.json'), JSON.stringify(row));
    await store();
    await writeFile(join(folder, 'a'.repeat(64) + '.json'), '{');
    await writeFile(
      join(folder, 'c'.repeat(64) + '.json'),
      JSON.stringify({ ...row, attempt: 'c'.repeat(64), scope: openVikingAccountId(otherOwner) })
    );
    const run = (o: KnowledgeOwner) =>
      drainUsage(db as unknown as TenantScopeAwareDatabase, o, config);
    await run(otherOwner);
    await run(owner);
    await store();
    await run(owner);
    const service = new LeaderboardService(db);
    const totals = (id: string) => service.find({ query: { groupBy: 'user,model', userId: id } });
    expect((await totals(otherOwner.userId)).data).toHaveLength(0);
    expect((await totals(owner.userId)).data[0].totalCost).toBeCloseTo(0.00071, 8);
    expect((await totals(owner.userId)).data[0]).toMatchObject({
      userId: owner.userId,
      taskCount: 0,
      sessionCount: 0,
      totalTokens: 250,
      totalCacheReadTokens: 100,
    });
    await insert(db, taskUsageLedger)
      .values({
        task_id: 'direct',
        session_id: 'direct',
        user_id: owner.userId,
        agentic_tool: 'codex',
        model: row.model,
        input_tokens: 25,
        output_tokens: 5,
        total_tokens: 30,
        task_created_at: at,
        task_completed_at: at,
        recorded_at: at,
        updated_at: at,
      })
      .run();
    const merged = await totals(owner.userId);
    expect(merged.data[0]).toMatchObject({
      taskCount: 1,
      sessionCount: 1,
      totalTokens: 280,
      totalCacheReadTokens: 100,
    });
    const activity = await service.find({
      query: {
        groupBy: '',
        timeSource: 'samples',
        sortBy: 'tokens',
        userId: owner.userId,
        bucket: '30s',
      },
    });
    expect(activity.data).toHaveLength(1);
    expect(activity.data[0]).toMatchObject({
      totalTokens: 280,
      knowledgeTokens: 250,
      taskCount: 1,
      sessionCount: 1,
    });
  });

  it('uses only changes since the last successful version and preserves receipts on metadata edits', async () => {
    const old =
      '## user · 2026-10-02T00:00:00Z\n\n📖 第一段\n\n## assistant · 2026-10-02T00:00:01Z\n\n原文答复';
    const extra = '## user · 2026-12-17T00:01:00Z\n\n本次补充';
    const store = async (title: string, body: string) =>
      (await runtime.library.upsertSource(owner, {
        source: 'disco',
        kind: 'conversation',
        sourceId: 'version',
        title,
        markdown: '# ' + title + '\n\n' + body,
      }))!;
    const initial = await store('会话', old);
    await runtime.library.markSummarized(owner, initial.entry.id, initial.contentHash);
    const renamed = await store('会话改名', old);
    expect(renamed.entry.summaryContentHash).toBe(renamed.contentHash);
    expect(renamed.entry.conversation?.lastInteractionAt).toBe(
      initial.entry.conversation?.lastInteractionAt
    );
    expect(await runtime.library.requestConversation(owner, initial.entry.id)).toBe('current');
    const append = await store('又改名', old + '\n\n' + extra);
    expect(append.entry.summaryDisposition).toBeUndefined();
    const diff = await runtime.library.summaryDelta(owner, append);
    expect(append.markdown.slice(diff!.start, diff!.end)).toBe(extra);
    expect(diff!.before).toContain('原文答复');
    await runtime.library.markSummarized(owner, append.entry.id, append.contentHash);
    const deletion = await store('又改名', old);
    expect(await runtime.library.summaryDelta(owner, deletion)).toBeUndefined();
  });

  it('can rebuild just conversations without reimporting Disco uploads or Codex files', async () => {
    runtime.settings.conversationsOnly = true;
    const listUploads = vi.spyOn(UploadRepository.prototype, 'listByUploader');
    const session = await createSession(primary, '独立会话');
    await append(session, 0, '仅保留此会话的正文');
    const host = join(root, 'history');
    const sessionsDir = join(host, 'sessions');
    await mkdir(sessionsDir, { recursive: true });
    const attachment = join(host, 'attachment.txt');
    await writeFile(attachment, 'irrelevant document');
    const id = randomUUID();
    const raw =
      [
        { type: 'session_meta', payload: { id, cwd: host } },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '阅读材料 ' + attachment }],
          },
        },
      ]
        .map((v) => JSON.stringify(v))
        .join('\n') + '\n';
    await writeFile(join(sessionsDir, 'rollout-2026-01-01T00-00-00-' + id + '.jsonl'), raw);
    runtime.settings.host = {
      ...owner,
      codexHome: host,
      attachmentRoots: [host],
      token: 'example',
    };
    await runtime.runOnce(false);
    await runtime.runOnce(false);
    expect(listUploads).not.toHaveBeenCalled();
    const entries = await runtime.library.snapshot(owner);
    expect(entries.map((e) => e.source).sort()).toEqual(['codex', 'disco']);
    expect(entries.every((e) => e.kind === 'conversation' && !e.attachments?.length)).toBe(true);
    expect(await runtime.library.snapshot(otherOwner)).toEqual([]);
  });

  it('imports each user’s complete conversation into their own portable library', async () => {
    const first = await createSession(primary, '甲的会话');
    const second = await createSession(secondary, '乙的会话');
    const content = '第一行\n第二行\n完整记录';
    await append(first, 0, content);
    await append(second, 0, '仅乙的秘密');
    await runtime.runOnce();
    const a = await runtime.library.list(owner);
    const b = await runtime.library.list(otherOwner);
    expect(a.entries).toHaveLength(1);
    expect(b.entries).toHaveLength(1);
    expect(a.entries[0]).toMatchObject({
      source: 'disco',
      sourceId: first.session_id,
      title: '甲的会话',
    });
    expect(b.entries[0]).toMatchObject({ sourceId: second.session_id, title: '乙的会话' });
    expect((await runtime.library.get(owner, a.entries[0].id))?.markdown).toContain(content);
    expect(await runtime.library.get(owner, b.entries[0].id)).toBeNull();
    expect(await runtime.library.get(otherOwner, a.entries[0].id)).toBeNull();
    expect(runtime.library.ownerPath(owner)).not.toBe(runtime.library.ownerPath(otherOwner));
    expect((await runtime.status(owner)).sync?.state).toBe('idle');
  });

  it('repairs imported placeholder titles from the readable archive without reimporting raw history', async () => {
    const sourceId = '01a116ed-6f30-7833-bf5d-31f35ba3c9c5';
    const imported = (await runtime.library.upsertSource(owner, {
      source: 'codex',
      sourceId,
      kind: 'conversation',
      title: `恢复归档 · ${sourceId}`,
      markdown: `# 恢复归档 · ${sourceId}\n\n## user · 2026-10-01T00:00:00Z\n\n修复照片重名问题\n\n## assistant · 2026-10-01T00:00:01Z\n\n先核对原件。`,
      rawContent: '{"complete":"original"}\n',
    }))!;
    await runtime.library.markSummarized(owner, imported.entry.id, imported.contentHash);
    await runtime.runOnce(false);
    const repaired = (await runtime.library.get(owner, imported.entry.id))!;
    expect(repaired.entry.title).toBe('修复照片重名问题');
    expect(repaired.entry.titleProjectionVersion).toBe(1);
    expect(repaired.markdown).toBe(imported.markdown);
    expect(repaired.contentHash).toBe(imported.contentHash);
    expect(repaired.entry.summaryContentHash).toBe(imported.contentHash);
  });

  it('imports appended messages even when the session updated_at value is unchanged', async () => {
    const session = await createSession(primary, '增量会话');
    await append(session, 0, '第一次消息');
    await runtime.runOnce();
    const first = (await runtime.library.list(owner)).entries[0];
    await append(session, 1, '后续消息\n继续记录');
    expect((await new SessionRepository(db).findById(session.session_id))?.last_updated).toBe(
      session.last_updated
    );
    await runtime.runOnce();
    const updated = await runtime.library.get(owner, first.id);
    expect(updated?.markdown).toContain('第一次消息');
    expect(updated?.markdown).toContain('后续消息\n继续记录');
    expect((await runtime.library.list(owner)).total).toBe(1);
  });

  it('refreshes an edited earlier message while the last message and count are unchanged', async () => {
    const session = await createSession(primary, '更正历史消息');
    await append(session, 0, '早先的发言');
    await append(session, 1, '最后的发言');
    await runtime.runOnce();
    const entry = (await runtime.library.list(owner)).entries[0];
    await update(db, messages)
      .set({ data: { content: '纠正后的发言' } })
      .where(eq(messages.index, 0))
      .run();
    await runtime.runOnce();
    const text = (await runtime.library.get(owner, entry.id))?.markdown;
    expect(text).toContain('纠正后的发言');
    expect(text).toContain('最后的发言');
    expect(text).not.toContain('早先的发言');
  });

  it('retains the independent archive after the source session is deleted', async () => {
    const session = await createSession(primary, '删除前的会话');
    await append(session, 0, '独立保留资料');
    await runtime.runOnce();
    const entry = (await runtime.library.list(owner)).entries[0];
    // Mirror append(): exercise the worker against a genuinely removed row.
    // Repository deletion runs in its own connection (covered by sessions.test.ts)
    // which cannot share this connection's in-memory SQLite database.
    await deleteFrom(db, sessions).where(eq(sessions.session_id, session.session_id)).run();
    expect(await new SessionRepository(db).findById(session.session_id)).toBeNull();
    await runtime.runOnce();
    expect((await runtime.library.get(owner, entry.id))?.markdown).toContain('独立保留资料');
    expect((await runtime.library.get(owner, entry.id))?.entry.sourceUrl).toBeUndefined();
  });

  it('does not perform archive or index writes while the authenticated tenant is write-gated', async () => {
    const session = await createSession(primary, '暂停写入');
    await append(session, 0, '不能归档');
    const archive = vi.spyOn(runtime.library, 'upsertSource');
    const reconcile = vi.spyOn(runtime.library, 'reconcile');
    const engine = { index: vi.fn(), summarize: vi.fn(), search: vi.fn() };
    Object.defineProperty(runtime, 'engine', { value: engine });
    assertTenantWritable.mockRejectedValue(new Error('tenant write gate active'));
    await runtime.runOnce();
    expect(assertTenantWritable).toHaveBeenCalledWith(expect.anything(), 'default');
    expect(archive).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(engine.index).not.toHaveBeenCalled();
    expect(engine.summarize).not.toHaveBeenCalled();
    expect((await runtime.status(owner)).sync?.state).toBe('error');
    expect((await runtime.library.list(owner)).total).toBe(0);
  });

  it.each(['success', 'failure'] as const)(
    'removes a late provider write when a deleted entry finishes indexing with %s',
    async (outcome) => {
      const record = (await runtime.library.upsertSource(owner, {
        source: 'manual',
        sourceId: 'delete-during-index',
        kind: 'note',
        title: '删除与索引并发',
        markdown: '删除后不应留在派生索引中的内容',
      }))!;
      const providerDocuments = new Set([record.entry.id]);
      let startIndex!: () => void;
      let resumeIndex!: () => void;
      const started = new Promise<void>((done) => {
        startIndex = done;
      });
      const resumed = new Promise<void>((done) => {
        resumeIndex = done;
      });
      const engine = {
        index: vi.fn(async (_owner: KnowledgeOwner, document: { id: string }) => {
          startIndex();
          await resumed;
          // batch-write may persist content before embedding/status handling fails.
          providerDocuments.add(document.id);
          if (outcome === 'failure') throw new Error('INDEX_NOT_READY after content commit');
        }),
        delete: vi.fn(async (_owner: KnowledgeOwner, id: string) => {
          providerDocuments.delete(id);
        }),
        summarize: vi.fn(),
      };
      Object.defineProperty(runtime, 'engine', { value: engine });
      const indexing = runtime.runOnce();
      await started;
      try {
        expect(await runtime.remove(owner, record.entry.id)).toBe(true);
        expect(providerDocuments.has(record.entry.id)).toBe(false);
        expect(engine.delete).toHaveBeenCalledTimes(1);
      } finally {
        resumeIndex();
        await indexing;
      }
      expect(providerDocuments.has(record.entry.id)).toBe(false);
      expect(engine.delete).toHaveBeenCalledTimes(2);
      expect(await runtime.library.get(owner, record.entry.id)).toBeNull();
      expect((await runtime.library.inventory(owner)).deleted).toContain(record.entry.id);
      await runtime.runOnce();
      expect(engine.index).toHaveBeenCalledTimes(1);
      expect(providerDocuments.has(record.entry.id)).toBe(false);
    }
  );

  it('archives new messages while a separate indexing job is waiting', async () => {
    const session = await createSession(primary, '独立后台任务');
    await append(session, 0, '初始内容');
    await runtime.runOnce(false);
    let release!: () => void;
    let began!: () => void;
    const started = new Promise<void>((resolve) => {
      began = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    Object.defineProperty(runtime, 'engine', {
      value: {
        index: vi.fn(async () => {
          began();
          await barrier;
        }),
        delete: vi.fn(),
      },
    });
    const indexing = runtime.runIndexOnce();
    await started;
    try {
      await append(session, 1, '索引期间新增消息');
      await runtime.runOnce(false);
      const source = (await runtime.library.list(owner)).entries[0];
      expect((await runtime.library.get(owner, source.id))?.markdown).toContain('索引期间新增消息');
    } finally {
      release();
      await indexing;
    }
  });

  it('updates index readiness and settles local receipts while another owner uses the model', async () => {
    runtime.settings.conversationsOnly = true;
    runtime.settings.openviking = {
      baseUrl: 'http://localhost.invalid',
      identities: [],
      summary: { pythonExecutable: 'unused', scriptPath: 'unused', configPath: 'unused' },
    };
    await append(await createSession(primary, '私有的长任务'), 0, '私有的内容');
    const summarizeContent = vi.fn(async () => {
      for (let n = 0; n < 6; n++) {
        await runtime.library.upsertSource(otherOwner, {
          source: 'codex',
          sourceId: 'receipt-' + n,
          kind: 'conversation',
          title: '独立回执 ' + n,
          titleProjectionVersion: 1,
          markdown: '# 校对\n\n## assistant · 2025-12-17T09:00:00Z\n\n校对完成。' + n,
        });
      }
      const summary = async () => (await runtime.status(otherOwner)).processing?.summary;
      clock.mockReturnValue(Date.now() + 3_601_000);
      await runtime.runOnce(false);
      expect(await summary()).toMatchObject({ state: 'indexing', batch: { total: 6 } });
      await runtime.runIndexOnce();
      const ready = await summary();
      expect(ready).toMatchObject({ state: 'queued', queueReason: 'busy', batch: { pending: 6 } });
      expect(JSON.stringify(ready)).not.toContain('私有的');
      await runtime.runOnce(false);
      expect((await summary())?.batch).toMatchObject({ completed: 4, pending: 2 });
      await runtime.runOnce(false);
      expect((await summary())?.batch).toMatchObject({
        state: 'completed',
        total: 6,
        completed: 6,
      });
      return { archiveOnly: true };
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    Object.defineProperty(runtime, 'engine', {
      value: { summarizeContent, index: vi.fn(), delete: vi.fn() },
    });
    await runtime.runOnce();
    expect(summarizeContent).toHaveBeenCalledTimes(1);
    await expect(summarizeContent.mock.results[0].value).resolves.toEqual({ archiveOnly: true });
  });

  it('reports local article operations but exposes only queue availability to another owner', async () => {
    await runtime.runOnce(false);
    runtime.settings.openviking = {
      baseUrl: 'http://localhost.invalid',
      identities: [],
      summary: { pythonExecutable: 'unused', scriptPath: 'unused', configPath: 'unused' },
    };
    const concepts = new Map([
      [owner.userId, '计算强度'],
      [otherOwner.userId, '色温'],
    ]);
    for (const person of [owner, otherOwner]) {
      const concept = concepts.get(person.userId)!;
      const source = (await runtime.library.upsertSource(person, {
        source: 'disco',
        sourceId: 'private',
        kind: 'conversation',
        activity: { archived: true },
        title: concept,
        markdown: `${concept}相关的独立证据`,
      }))!;
      const [evidence] = extractCases(
        {
          cases: [
            {
              domain: '研究',
              section: '方法',
              concept,
              title: `${concept}示例`,
              text: source.markdown,
              standalone: true,
              ranges: [[0, source.markdown.length]],
            },
          ],
        },
        source,
        [],
        []
      );
      await runtime.library.upsertSource(person, evidence);
      await runtime.library.markSummarized(person, source.entry.id, source.contentHash, {
        disposition: 'summarized',
      });
    }
    const summarizeContent = vi.fn(
      async (person: KnowledgeOwner, input: { onProgress(p: KnowledgeSummaryProgress): void }) => {
        const waiting = person.userId === owner.userId ? otherOwner : owner;
        const ownConcept = concepts.get(person.userId)!;
        for (const operation of ['write', 'review'] as const) {
          input.onProgress({
            operation,
            stage: 'reduce',
            phase: 'waiting_model',
            completed: 0,
            total: 1,
          });
          expect((await runtime.status(person)).processing?.summary).toMatchObject({
            state: 'running',
            activeArticleTitle: ownConcept,
            progress: { operation },
          });
          const queued = (await runtime.status(waiting)).processing?.summary;
          expect(queued).toMatchObject({
            state: 'queued',
            queueReason: 'busy',
            pendingArticles: 1,
            pendingArticleTitle: concepts.get(waiting.userId),
            queue: expect.arrayContaining([
              { action: 'write', title: concepts.get(waiting.userId) },
            ]),
          });
          expect(queued?.active).toBeUndefined();
          expect(queued?.activeArticleTitle).toBeUndefined();
          expect(queued?.progress).toBeUndefined();
          expect(JSON.stringify(queued)).not.toContain(ownConcept);
        }
        return { editorial: { defer: true } };
      }
    );
    Object.defineProperty(runtime, 'engine', { value: { summarizeContent } });
    await runtime.runSummaryOnce();
    expect(summarizeContent).toHaveBeenCalledTimes(1);
    // The worker handles provider errors internally. Check the mock itself as well.
    await expect(summarizeContent.mock.results[0].value).resolves.toEqual({
      editorial: { defer: true },
    });
    const finished = (await runtime.status(summarizeContent.mock.calls[0][0])).processing?.summary;
    expect(finished?.pendingArticleTitle).toBeUndefined();
    expect(finished?.activeArticleTitle).toBeUndefined();
    expect(finished?.progress).toBeUndefined();
  });

  it('separates subjects, groups evidence across conversations, and revokes stale results', async () => {
    await runtime.runOnce(false);
    const write = async (id: string, markdown: string) => {
      const item = await runtime.library.upsertSource(owner, {
        source: 'disco',
        sourceId: id,
        kind: 'conversation',
        title: id,
        activity: { archived: true },
        markdown,
      });
      await runtime.library.markIndexed(owner, item!.entry.id);
      return item!;
    };
    const a = await write('mixed', '甲向量样本  逆光取景');
    const b = await write('related', '乙带宽样本');
    const summarizeContent = vi.fn(async (_owner, req) => {
      if (req.editorial.kind === 'article') {
        expect(req.editorial.facts).toHaveLength(2);
        expect(
          req.editorial.facts.flatMap((v: { passages: string[] }) => v.passages).sort()
        ).toEqual(['乙带宽样本', '甲向量样本'].sort());
        return {
          editorial: {
            paragraphs: [
              { text: '计算强度是单位数据量对应的运算量。', evidence: [1, 2] },
              {
                text: '向量加法的运算量小。',
                expression: '1 / (4 * 3)',
                unit: 'FLOP/B',
                evidence: [1],
              },
            ],
            supplements: [{ heading: '估算依据', text: '以单精度的输入为例。', evidence: [2] }],
          },
        };
      }
      const first = req.sources[0].markdown.startsWith('甲');
      const cases = [
        {
          domain: '计算机科学',
          section: '性能分析',
          concept: '计算强度',
          standalone: false,
          title: first ? '向量加法' : '显存带宽',
          text: first ? '每项要读两个数。' : '性能会受可用带宽限制。',
          ranges: [[0, 5]],
        },
      ];
      if (first)
        cases.push({
          domain: '摄影',
          section: '构图',
          concept: '逆光',
          standalone: false,
          title: '背光取景',
          text: '保留剪影。',
          ranges: [[7, 11]],
        });
      return { editorial: { cases } };
    });
    const evictIndex = vi.fn();
    Object.defineProperty(runtime, 'engine', {
      value: { summarizeContent, delete: vi.fn(), evictIndex },
    });
    const step = async () => {
      (runtime as unknown as { lastSummaryAt: number }).lastSummaryAt = 0;
      await runtime.runSummaryOnce();
    };
    await step();
    expect((await runtime.library.catalog(owner, { edition: 'article' })).total).toBe(0);
    await step();
    const cases = await runtime.library.catalog(owner, { edition: 'case' });
    expect((await runtime.status(owner)).processing?.summary.batch).toMatchObject({
      state: 'running',
      total: 2,
      completed: 1,
      pending: 1,
      next: '计算强度',
    });
    expect(cases.total).toBe(3);
    expect(cases.status.processing?.summary).toMatchObject({
      sources: { total: 2, completed: 2 },
      pendingArticles: 1,
      pendingArticleTitle: '计算强度',
    });
    expect(cases.overview.latest?.case?.title).toBeTruthy();
    expect(cases.overview.latest?.article).toBeUndefined();
    await step();
    const articles = await runtime.library.catalog(owner, {
      edition: 'article',
      domain: '计算机科学',
      section: '性能分析',
    });
    expect((await runtime.status(owner)).processing?.summary.batch).toMatchObject({
      state: 'completed',
      total: 2,
      completed: 2,
      pending: 0,
      added: 1,
      updated: 0,
    });
    expect(articles.total).toBe(1);
    expect(articles.status.processing?.summary).toMatchObject({
      sources: { total: 2, completed: 2 },
      pendingArticles: 0,
    });
    expect(articles.status.processing?.summary.pendingArticleTitle).toBeUndefined();
    expect(articles.overview.latest?.article).toEqual({
      id: articles.entries[0].id,
      title: articles.entries[0].title,
      updatedAt: articles.entries[0].updatedAt,
    });
    expect(articles.overview.latest?.case).toEqual(cases.overview.latest?.case);
    expect((await runtime.library.catalog(otherOwner)).overview.latest).toBeUndefined();
    expect(articles.overview.directory).toContainEqual({
      domain: '计算机科学',
      section: '性能分析',
      articles: 1,
      cases: 2,
    });
    const wiki = await runtime.library.catalog(owner, { edition: 'wiki', limit: 1 });
    const links = wiki.overview.directory!.flatMap((g) => g.links ?? []);
    expect(links).toHaveLength(wiki.total);
    expect(links.every((l) => l.kind === 'article')).toBe(true);
    expect(wiki.overview.latest?.case).toBeUndefined();
    expect(wiki.overview.directory?.every((g) => g.articles > 0 && !g.cases)).toBe(true);
    expect(wiki.entries).toHaveLength(1);
    expect(links).toContainEqual({
      id: articles.entries[0].id,
      title: articles.entries[0].title,
      kind: 'article',
      description: expect.any(String),
    });
    expect(
      (await runtime.library.catalog(otherOwner, { edition: 'wiki' })).overview.directory
    ).toBeUndefined();
    expect((await runtime.library.list(owner, { noteType: 'personal' })).total).toBe(0);
    const id = articles.entries[0].id;
    const article = await runtime.library.get(owner, id);
    expect(article?.markdown).not.toContain('甲向量样本');
    expect(article?.entry.edition?.paragraphs[1].calculation?.value).toBeCloseTo(1 / 12);
    expect(article?.entry.edition?.paragraphs[0].citations).toHaveLength(2);
    expect(article?.entry.edition?.paragraphs[2].supplement).toBe(true);
    const hit = await runtime.library.list(owner, { edition: 'article', query: '甲向量样本' });
    const both = await runtime.library.list(owner, { edition: 'wiki', query: '甲向量样本' });
    expect(new Set(both.entries.map((e) => e.edition?.kind))).toEqual(new Set(['article']));
    expect(hit.entries[0]?.searchMatch).toMatchObject({
      citation: true,
      offset: article!.entry.edition!.paragraphs[0].start,
    });
    expect(
      (await runtime.library.list(otherOwner, { edition: 'article', query: '甲向量样本' })).total
    ).toBe(0);
    await step();
    expect(summarizeContent).toHaveBeenCalledTimes(3);
    const keep = (await runtime.library.list(owner, { edition: 'case', domain: '摄影' }))
      .entries[0];
    await runtime.library.edit(owner, keep.id, '人工留下的剪影说明');
    // A new turn on the same conversation may yield nothing publishable.
    // It must not retire valid evidence already used by the article.
    await write('mixed', a.markdown + '\n\n## user · 2026-12-17\n\n谢谢。');
    summarizeContent.mockResolvedValueOnce({ editorial: { cases: [] } });
    await step();
    expect(summarizeContent).toHaveBeenCalledTimes(3);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_601_000);
    await step();
    expect(summarizeContent).toHaveBeenCalledTimes(4);
    expect((await runtime.library.get(owner, id))?.entry.edition?.caseIds).toHaveLength(2);
    expect((await runtime.library.get(owner, a.entry.id))?.entry.summaryDisposition).toBe(
      'summarized'
    );
    await runtime.library.remove(owner, a.entry.id);
    expect(await runtime.library.get(owner, id)).toBeNull();
    expect((await runtime.library.catalog(owner)).overview.latest?.article).toBeUndefined();
    expect(
      (await runtime.library.list(owner, { query: '计算强度', edition: 'article' })).total
    ).toBe(0);
    expect(await runtime.library.get(owner, keep.id)).toMatchObject({
      markdown: '人工留下的剪影说明',
      entry: { needsReview: true },
    });
    await (
      runtime as unknown as { purgeDeleted: (o: KnowledgeOwner) => Promise<void> }
    ).purgeDeleted(owner);
    expect(evictIndex).toHaveBeenCalledWith(owner, id);
    expect(await runtime.library.get(owner, b.entry.id)).not.toBeNull();
  });

  it('admits only due owner plans, preserves paused work over restart and never spawns a session', {
    meta: { sharedConnections: true },
    timeout: 30_000,
  }, async () => {
    const repo = new ScheduleRepository(db);
    const ingest = vi.fn(async () => ({ archiveOnly: true }));
    const start = async () => {
      await runtime.stop();
      runtime = new KnowledgeRuntime(
        { conversationsOnly: true },
        db as unknown as TenantScopeAwareDatabase,
        {}
      );
      runtime.settings.openviking = {
        baseUrl: 'http://localhost.invalid',
        identities: [],
        summary: {
          pythonExecutable: 'unused',
          scriptPath: 'unused',
          configPath: 'unused',
        },
      };
      Object.defineProperty(runtime, 'engine', {
        value: { summarizeContent: ingest, index: vi.fn(), delete: vi.fn() },
      });
      runtime.start(new BackgroundSchedules());
      await Promise.all([runtime.ensureSchedule(owner), runtime.ensureSchedule(owner)]);
      const early = await repo.findAll({ created_by: primary.user_id });
      expect(early).toHaveLength(1);
      await runtime.runScheduledCheck(owner, early[0]!.schedule_id);
      expect((await repo.findById(early[0]!.schedule_id))?.last_run_at).toBe(early[0]!.last_run_at);
      expect(ingest).not.toHaveBeenCalled();
      await runtime.runOnce(false);
    };
    await append(await createSession(primary, '计划核验'), 0, '待整理会话');
    await start();
    await runtime.runOnce(false);
    const rows = await repo.findAll();
    expect(rows).toHaveLength(2);
    const plan = rows.find((r) => r.created_by === owner.userId)!;
    expect(plan.agentic_tool_config.background).toBe('knowledge');
    const [entry] = await runtime.library.snapshot(owner);
    await runtime.library.markIndexed(owner, entry!.id);
    await runtime.runSummaryOnce();
    expect(ingest).not.toHaveBeenCalled();
    await runtime.runScheduledCheck(otherOwner, plan.schedule_id);
    expect(await runtime.library.loadBatch(otherOwner)).toBeUndefined();
    await runtime.runScheduledCheck(owner, plan.schedule_id);
    expect(await runtime.library.loadBatch(owner)).toMatchObject({ state: 'running' });
    expect((await repo.findById(plan.schedule_id))?.next_run_at).toBeGreaterThan(
      Date.now() + 3_599_000
    );
    await repo.update(plan.schedule_id, { enabled: false });
    await runtime.runSummaryOnce();
    expect(ingest).not.toHaveBeenCalled();
    await start();
    await runtime.runSummaryOnce();
    expect(await repo.findAll()).toHaveLength(2);
    expect((await repo.findById(plan.schedule_id))?.enabled).toBe(false);
    expect(ingest).not.toHaveBeenCalled();
    await repo.update(plan.schedule_id, { enabled: true, next_run_at: Date.now() });
    await runtime.runScheduledCheck(owner, plan.schedule_id);
    await runtime.runSummaryOnce();
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(await runtime.library.loadBatch(owner)).toMatchObject({ state: 'completed' });
    expect((await repo.findById(plan.schedule_id))?.last_run_session_id).toBeUndefined();
  });

  it('restores a frozen hourly batch; unchanged and empty conversations cost no model calls', async () => {
    runtime.settings.conversationsOnly = true;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const next = (ms: number) => clock.mockReturnValue(Date.now() + ms);
    const initial = await createSession(primary, '初始会话');
    const second = await createSession(primary, '第二个会话');
    await createSession(primary, '没有消息');
    await append(initial, 0, '第一次的讨论');
    await append(second, 0, '另一份讨论');
    const seen: string[] = [];
    const ingest = vi.fn(async (user, req) => {
      const s = (await runtime.status(user)).processing!.summary;
      seen.push(req.sources[0].title);
      expect(s.batch?.processing).toBe(1);
      const progress = s.batch!;
      expect(progress.pending + progress.completed + 1).toBe(progress.total);
      expect(s.batch?.current).toBe(req.sources[0].title);
      if (seen.length === 1) {
        expect(s.batch).toMatchObject({
          state: 'running',
          total: 2,
          completed: 0,
          pending: 1,
          next: expect.any(String),
        });
        expect(s.batch?.next).not.toBe(s.batch?.current);
        await runtime.runSummaryOnce();
      }
      return { archiveOnly: true };
    });
    const start = async () => {
      Object.defineProperty(runtime, 'engine', {
        value: { summarizeContent: ingest, index: vi.fn(), delete: vi.fn() },
      });
      runtime.settings.openviking = {
        baseUrl: 'http://localhost.invalid',
        identities: [],
        summary: { pythonExecutable: 'unused', scriptPath: 'unused', configPath: 'unused' },
      };
      await runtime.runOnce(false);
      for (const e of await runtime.library.snapshot(owner))
        await runtime.library.markIndexed(owner, e.id);
    };
    const restart = async () => {
      await runtime.stop();
      runtime = new KnowledgeRuntime(
        { conversationsOnly: true },
        db as unknown as TenantScopeAwareDatabase,
        {}
      );
      runtime.start();
      await start();
    };
    const batch = async () => (await runtime.status(owner)).processing?.summary.batch;
    await start();
    expect((await runtime.status(otherOwner)).processing?.summary.batch).toMatchObject({
      state: 'empty',
      total: 0,
    });
    await runtime.runSummaryOnce();
    await expect(ingest.mock.results[0].value).resolves.toEqual({ archiveOnly: true });
    expect(await batch()).toMatchObject({ state: 'running', completed: 1, total: 2 });
    const first = seen[0] === '初始会话' ? initial : second;
    await append(first, 1, '当前批次之后的新讨论');
    await append(await createSession(primary, '新会话'), 0, '新增的问题');
    next(3_700_000);
    await restart();
    expect(await batch()).toMatchObject({ state: 'running', completed: 1, total: 2 });
    await runtime.runSummaryOnce();
    expect(new Set(seen)).toEqual(new Set(['初始会话', '第二个会话']));
    const done = await batch();
    expect(done).toMatchObject({
      state: 'completed',
      total: 2,
      completed: 2,
      processing: 0,
      pending: 0,
      added: 0,
      updated: 0,
    });
    expect(Date.parse(done!.nextCheckAt!) - Date.parse(done!.completedAt!)).toBe(3_600_000);
    next(3_599_999);
    await restart();
    await runtime.runSummaryOnce();
    expect(await batch()).toEqual(done);
    expect(seen.length).toBe(2);
    next(1);
    await runtime.runSummaryOnce();
    expect(seen.length).toBe(2); // the next fresh archive pass opens the batch
    await runtime.runOnce(false);
    await runtime.runSummaryOnce();
    expect(await batch()).toMatchObject({ state: 'running', total: 2, completed: 1 });
    next(61_000);
    await runtime.runSummaryOnce();
    expect(new Set(seen.slice(2))).toEqual(new Set([seen[0], '新会话']));
    expect(await batch()).toMatchObject({ state: 'completed', total: 2, completed: 2 });
    next(3_600_001);
    await runtime.runOnce(false);
    await runtime.runSummaryOnce();
    expect(await batch()).toMatchObject({ state: 'empty', total: 0, completed: 0 });
    expect(ingest).toHaveBeenCalledTimes(4);
    for (const result of ingest.mock.results)
      await expect(result.value).resolves.toEqual({ archiveOnly: true });
    expect(await runtime.library.loadBatch(owner)).not.toHaveProperty('inputs');
  }, 30_000);

  it('leaves superseded inputs for the next hour, and never retries an unchanged receipt', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const persist = async (id: string, markdown: string) => {
      const source = (await runtime.library.upsertSource(owner, {
        title: '同名会话',
        activity: { archived: true },
        source: 'disco',
        sourceId: id,
        kind: 'conversation',
        markdown,
      }))!;
      await runtime.library.markIndexed(owner, source.entry.id);
      return source;
    };
    const first = await persist('one', '原始记录甲');
    const second = await persist('two', '原始记录乙');
    const seen: string[] = [];
    let replacement = '';
    const summarizeContent = vi.fn(async (_user, req) => {
      seen.push(req.sources[0].markdown);
      if (seen.length === 1) {
        const s = await runtime.status(owner);
        expect(s.processing?.summary.batch).toMatchObject({
          current: '同名会话',
          next: '同名会话',
          total: 2,
          pending: 1,
        });
        const opposite = first.entry.id === req.id ? second : first;
        replacement = opposite.markdown + '（新版本）';
        await persist(opposite.entry.sourceId, replacement);
        await persist('three', '新增会话');
      }
      return { archiveOnly: true };
    });
    Object.defineProperty(runtime, 'engine', { value: { summarizeContent } });
    await runtime.runOnce(false);
    await runtime.runSummaryOnce();
    await expect(summarizeContent.mock.results[0].value).resolves.toEqual({ archiveOnly: true });
    expect((await runtime.status(owner)).processing?.summary.batch).toMatchObject({
      state: 'completed',
      total: 2,
      completed: 1,
      skipped: 1,
    });
    clock.mockReturnValue(Date.now() + 3_599_999);
    await runtime.runSummaryOnce();
    expect(seen.length).toBe(1);
    clock.mockReturnValue(Date.now() + 1);
    await runtime.runSummaryOnce();
    clock.mockReturnValue(Date.now() + 61_000);
    await runtime.runSummaryOnce();
    expect(seen.slice(1).sort()).toEqual([replacement, '新增会话'].sort());
  });

  it('keeps failed items pending and admits new work at the next check during backoff', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const session = await createSession(primary, '等待重试');
    await append(session, 0, '旧消息');
    const summarizeContent = vi.fn().mockResolvedValue({ archiveOnly: true });
    Object.defineProperty(runtime, 'engine', { value: { summarizeContent } });
    runtime.settings.conversationsOnly = true;
    runtime.settings.openviking = {
      baseUrl: 'http://localhost.invalid',
      identities: [],
      summary: { pythonExecutable: 'unused', scriptPath: 'unused', configPath: 'unused' },
    };
    await runtime.runOnce(false);
    const saved = (await runtime.library.snapshot(owner))[0];
    const source = (await runtime.library.get(owner, saved.id))!;
    await runtime.library.markIndexed(owner, saved.id);
    await runtime.library.markSummaryFailed(
      owner,
      saved.id,
      source.contentHash,
      '稍后重试',
      7_200_000
    );
    await runtime.runSummaryOnce();
    expect((await runtime.status(owner)).processing?.summary).toMatchObject({
      state: 'retry',
      batch: { state: 'running', total: 1, completed: 0 },
    });
    const added = await createSession(primary, '新任务');
    await append(added, 0, '新消息');
    clock.mockReturnValue(Date.now() + 3_601_000);
    await runtime.runOnce(false);
    const newSource = (await runtime.library.snapshot(owner)).find((e) => e.id !== saved.id)!;
    await runtime.library.markIndexed(owner, newSource.id);
    await runtime.runSummaryOnce();
    expect(summarizeContent).toHaveBeenCalledTimes(1);
    expect(summarizeContent.mock.calls[0][1].id).toBe(newSource.id);
    expect((await runtime.status(owner)).processing?.summary.batch).toMatchObject({
      state: 'running',
      total: 2,
      completed: 1,
    });
  });

  it('creates categorized summaries without waiting for another failed document', async () => {
    const session = await createSession(primary, '原始较长的会话标题');
    await append(session, 0, '确定用本地模型建立索引，原件长期保留。');
    await runtime.runOnce(false);
    const source = (await runtime.library.list(owner)).entries[0];
    await runtime.library.markIndexed(owner, source.id);
    await runtime.library.upsertSource(otherOwner, {
      source: 'manual',
      sourceId: 'failed',
      kind: 'document',
      title: '待索引',
      markdown: '其它用户尚未索引',
    });
    Object.defineProperty(runtime, 'engine', {
      value: {
        summarizeContent: vi.fn().mockResolvedValue({
          title: '本地知识库保留规则',
          topic: '软件与系统',
          tags: ['知识库'],
          abstract: '使用本地索引，原件保留。',
          overview: '## 结论\n原件长期保存。',
        }),
      },
    });
    await runtime.runSummaryOnce();
    const summaries = await runtime.library.list(owner, { level: 'summary' });
    expect(summaries.total).toBe(1);
    expect(summaries.entries[0]).toMatchObject({
      title: '本地知识库保留规则',
      humanEdited: false,
      organization: { topic: '软件与系统', state: 'draft' },
    });
    expect((await runtime.library.get(owner, summaries.entries[0].id))?.sources?.[0].id).toBe(
      source.id
    );
    expect((await runtime.library.get(owner, source.id))?.entry.organization?.topic).toBe(
      '软件与系统'
    );
  });

  it('keeps trivial exchanges fully archived without manufacturing a knowledge note', async () => {
    const session = await createSession(primary, '连通测试');
    await append(session, 0, '测试');
    await runtime.runOnce(false);
    const source = (await runtime.library.list(owner)).entries[0];
    await runtime.library.markIndexed(owner, source.id);
    Object.defineProperty(runtime, 'engine', {
      value: {
        summarizeContent: vi.fn().mockResolvedValue({
          abstract: '仅一次连通测试',
          overview: '收到回复，无其他结论。',
          archiveOnly: true,
          reason: '没有可复用知识。',
        }),
      },
    });
    await runtime.runSummaryOnce();
    expect((await runtime.library.list(owner, { kind: 'note' })).total).toBe(0);
    const kept = await runtime.library.get(owner, source.id);
    expect(kept?.markdown).toContain('测试');
    expect(kept?.entry.summaryDisposition).toBe('archive_only');
    expect((await runtime.status(owner)).processing?.summary).toMatchObject({
      completed: 1,
      archivedOnly: 1,
      pending: 0,
    });
  });

  it('backfills newly supported map originals without retrying unrelated or deterministic failures', async () => {
    await runtime.runOnce(false);
    const expected = [];
    for (const [name, status, retryable, historical] of [
      ['old.gpx', 'unsupported', undefined, false],
      ['old.kml', 'unsupported', undefined, false],
      ['photo.png', 'unsupported', undefined, false],
      ['broken.gpx', 'error', false, false],
      ['archive.kml', 'unsupported', undefined, true],
    ] as const) {
      const detail = (await runtime.library.upsertSource(owner, {
        source: 'manual',
        sourceId: name,
        title: name,
        kind: 'document',
        markdown: '旧版元数据',
      }))!;
      await runtime.library.putAttachment(owner, detail.entry.id, {
        name,
        bytes: Buffer.from(name),
      });
      await runtime.library.markParsed(owner, detail.entry.id, status, undefined, { retryable });
      if (historical) await runtime.library.markHistorical(owner, detail.entry.id);
      if (name.startsWith('old.')) expected.push(detail.entry.id);
    }
    const extract = vi
      .spyOn(documents, 'extractKnowledgeDocument')
      .mockResolvedValue({ parsed: true, status: 'parsed' });
    await runtime.runIndexOnce();
    expect(extract.mock.calls.map((call) => call[2]).sort()).toEqual(expected.sort());
  });

  it('only sends the parser attestation for unchanged nonhuman map projections', async () => {
    await runtime.runOnce(false);
    for (const mode of ['current', 'changed', 'human']) {
      const input = {
        source: 'manual' as const,
        sourceId: mode,
        title: `${mode}.gpx`,
        kind: 'document' as const,
        markdown: '# 地图名称与描述',
      };
      const detail = (await runtime.library.upsertSource(owner, input))!;
      await runtime.library.markParsed(owner, detail.entry.id, 'parsed', undefined, {
        projection: { kind: 'geospatial', version: 1, contentHash: detail.contentHash },
      });
      if (mode === 'changed')
        await runtime.library.upsertSource(owner, { ...input, markdown: '# 新版正文' });
      if (mode === 'human') await runtime.library.edit(owner, detail.entry.id, '# 人工解释');
      await runtime.library.markIndexed(owner, detail.entry.id);
    }
    const summarizeContent = vi.fn(async (_owner, input) => ({
      title: `${input.sources[0].title} 概览`,
      abstract: '说明',
      overview: '结构计数',
      summaryMode: 'structured_overview',
    }));
    Object.defineProperty(runtime, 'engine', { value: { summarizeContent } });
    await runtime.runSummaryOnce();
    expect(summarizeContent).toHaveBeenCalledTimes(3);
    const sources = summarizeContent.mock.calls.map((call) => call[1].sources[0]);
    expect(sources.find((item) => item.title === 'current.gpx')?.projection).toMatchObject({
      kind: 'geospatial',
      version: 1,
    });
    expect(sources.find((item) => item.title === 'changed.gpx')?.projection).toBeUndefined();
    expect(sources.find((item) => item.title === 'human.gpx')?.projection).toBeUndefined();
  });

  it('batches local file inventories without spending the model cooldown and preserves synthesis provenance', async () => {
    const session = await createSession(primary, '知识库决定');
    await append(session, 0, '人工编辑不得被覆盖。');
    await runtime.runOnce(false);
    for (const title of ['stations.json', 'tracks.csv']) {
      const detail = (await runtime.library.upsertSource(owner, {
        source: 'manual',
        sourceId: title,
        title,
        kind: 'document',
        markdown: '原件完整数据',
      }))!;
      await runtime.library.markParsed(owner, detail.entry.id, 'parsed');
    }
    for (const entry of (await runtime.library.list(owner)).entries)
      await runtime.library.markIndexed(owner, entry.id);
    const summarizeContent = vi.fn(async (_owner, input) => ({
      title: `${input.sources[0].title}概览`,
      abstract: '真实来源的说明',
      overview: '## 可核实内容\n字段与记录完整统计。',
      summaryMode: input.sources[0].kind === 'document' ? 'structured_overview' : 'model',
    }));
    Object.defineProperty(runtime, 'engine', { value: { summarizeContent } });
    await runtime.runSummaryOnce();
    expect(summarizeContent).toHaveBeenCalledTimes(3);
    expect(
      summarizeContent.mock.calls
        .slice(0, 2)
        .every((call) => call[1].sources[0].kind === 'document')
    ).toBe(true);
    expect(summarizeContent.mock.calls[0][1].forceSynthesis).toBe(false);
    const notes = await runtime.library.list(owner, { kind: 'note' });
    expect(
      notes.entries.filter((entry) => entry.summaryMode === 'structured_overview')
    ).toHaveLength(2);
    const overview = notes.entries.find((entry) => entry.summaryMode === 'structured_overview')!;
    expect((await runtime.library.get(owner, overview.id))?.markdown).toContain('不代表逐条解读');
    await runtime.runSummaryOnce();
    expect(summarizeContent).toHaveBeenCalledTimes(3);
  });

  it('replaces legacy machine drafts only after a successful retry and skips confirmed, edited and deleted notes', async () => {
    await runtime.runOnce(false);
    const fixtures = [];
    for (const label of ['draft', 'confirmed', 'human', 'deleted']) {
      const input = (await runtime.library.upsertSource(owner, {
        source: 'codex',
        sourceId: `old-${label}`,
        kind: 'conversation',
        title: label,
        activity: { archived: true },
        markdown: '按轨道约束路线。',
      }))!;
      await runtime.library.markIndexed(owner, input.entry.id);
      await runtime.library.markSummarized(owner, input.entry.id, input.contentHash);
      const note = (await runtime.library.upsertSource(owner, {
        source: 'codex',
        sourceId: `summary:${input.entry.id}`,
        kind: 'note',
        title: label,
        markdown: '此前的单次归纳',
        automated: true,
        summaryMode: 'model',
        derivedFrom: { entryId: input.entry.id, contentHash: input.contentHash },
        organization: {
          topic: '旅行与生活',
          level: 'summary',
          state: label === 'confirmed' ? 'reviewed' : 'draft',
        },
      }))!;
      if (label === 'human') await runtime.library.edit(owner, note.entry.id, '用户的正文');
      if (label === 'deleted') await runtime.library.remove(owner, note.entry.id);
      fixtures.push({ input, note });
    }
    const summarizeContent = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporarily busy'))
      .mockResolvedValue({
        editorial: {
          cases: [
            {
              title: '线路匹配',
              domain: '地理信息',
              section: '路线',
              concept: '轨迹重建',
              standalone: false,
              text: '沿线估计位置。',
              ranges: [[0, 5]],
            },
          ],
        },
      });
    Object.defineProperty(runtime, 'engine', { value: { summarizeContent } });
    const run = async () => {
      (runtime as unknown as { lastSummaryAt: number }).lastSummaryAt = 0;
      await runtime.runSummaryOnce();
    };
    const [draft, confirmed, human, deleted] = fixtures;
    expect((await runtime.library.catalog(owner)).status.processing?.summary.pending).toBe(1);
    await run();
    expect((await runtime.library.get(owner, draft.note.entry.id))?.entry.historical).toBeFalsy();
    expect((await runtime.library.list(owner, { edition: 'case' })).total).toBe(0);
    const retryAt = (await runtime.library.get(owner, draft.input.entry.id))!.entry.summaryRetryAt!;
    const time = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(retryAt) + 1000);
    try {
      await run();
      await run();
    } finally {
      time.mockRestore();
    }
    expect(summarizeContent).toHaveBeenCalledTimes(2);
    expect((await runtime.library.get(owner, draft.note.entry.id))?.entry.historical).toBe(true);
    expect((await runtime.library.list(owner, { edition: 'case' })).total).toBe(1);
    expect((await runtime.library.get(owner, human.note.entry.id))?.markdown).toBe('用户的正文');
    expect(
      (await runtime.library.get(owner, confirmed.note.entry.id))?.entry.historical
    ).toBeFalsy();
    expect(await runtime.library.get(owner, deleted.note.entry.id)).toBeNull();
    expect((await runtime.library.catalog(owner)).status.processing?.summary.pending).toBe(0);
  });

  it('refreshes outdated automatic overviews once and preserves human or confirmed notes', async () => {
    await runtime.runOnce(false);
    const fixtures = [];
    for (const label of ['draft', 'human', 'reviewed', 'deleted']) {
      const input = (await runtime.library.upsertSource(owner, {
        source: 'manual',
        sourceId: `overview-source-${label}`,
        kind: 'document',
        title: `${label}.json`,
        markdown: '[{"latitude":1,"longitude":2}]',
      }))!;
      await runtime.library.markParsed(owner, input.entry.id, 'parsed');
      await runtime.library.markIndexed(owner, input.entry.id);
      await runtime.library.markSummarized(owner, input.entry.id, input.contentHash);
      const note = (await runtime.library.upsertSource(owner, {
        source: 'manual',
        sourceId: `summary:${input.entry.id}`,
        kind: 'note',
        title: label,
        markdown: '旧概览完整内容',
        automated: true,
        summaryMode: 'structured_overview',
        derivedFrom: { entryId: input.entry.id, contentHash: input.contentHash },
        organization: {
          topic: '软件与系统',
          level: 'summary',
          state: label === 'reviewed' ? 'reviewed' : 'draft',
          sourceEntryIds: [input.entry.id],
        },
        generation: { state: 'complete' },
      }))!;
      if (label === 'human') await runtime.library.edit(owner, note.entry.id, '人工整理保留');
      if (label === 'deleted') await runtime.library.remove(owner, note.entry.id);
      fixtures.push({ label, input, note });
    }
    const summarizeContent = vi.fn().mockResolvedValue({
      title: '铁路数据概览',
      topic: '旅行与生活',
      abstract: '本地结构说明',
      overview: '新的可读来源标题',
      summaryMode: 'structured_overview',
    });
    Object.defineProperty(runtime, 'engine', { value: { summarizeContent } });
    await runtime.runSummaryOnce();
    expect(summarizeContent).toHaveBeenCalledTimes(1);
    const draft = fixtures.find((item) => item.label === 'draft')!;
    const fresh = (await runtime.library.get(owner, draft.note.entry.id))!;
    expect(fresh.entry.summaryFormatVersion).toBe(1);
    expect(fresh.entry.organization?.topic).toBe('旅行与生活');
    expect(fresh.markdown).toContain('新的可读来源标题');
    for (const item of fixtures) {
      expect((await runtime.library.get(owner, item.input.entry.id))?.contentHash).toBe(
        item.input.contentHash
      );
      if (item.label === 'human')
        expect((await runtime.library.get(owner, item.note.entry.id))?.markdown).toBe(
          '人工整理保留'
        );
      if (item.label === 'reviewed')
        expect((await runtime.library.get(owner, item.note.entry.id))?.markdown).toBe(
          '旧概览完整内容'
        );
      if (item.label === 'deleted')
        expect(await runtime.library.get(owner, item.note.entry.id)).toBeNull();
    }
    await runtime.runSummaryOnce();
    expect(summarizeContent).toHaveBeenCalledTimes(1);
  });

  it('does not repeatedly refresh an old overview after its current source is archive-only', async () => {
    await runtime.runOnce(false);
    const source = (await runtime.library.upsertSource(owner, {
      source: 'manual',
      sourceId: 'overview-now-archive-only',
      kind: 'document',
      title: '连通检查.json',
      markdown: '{"message":"连接正常，无需操作"}',
    }))!;
    await runtime.library.markParsed(owner, source.entry.id, 'parsed');
    await runtime.library.markIndexed(owner, source.entry.id);
    await runtime.library.markSummarized(owner, source.entry.id, source.contentHash);
    const note = (await runtime.library.upsertSource(owner, {
      source: 'manual',
      sourceId: `summary:${source.entry.id}`,
      kind: 'note',
      title: '旧资料概览',
      markdown: '旧概览原文保留',
      automated: true,
      summaryMode: 'structured_overview',
      derivedFrom: { entryId: source.entry.id, contentHash: source.contentHash },
      organization: { topic: '其他', level: 'summary', state: 'draft' },
      generation: { state: 'complete' },
    }))!;
    const summarizeContent = vi.fn().mockResolvedValue({
      archiveOnly: true,
      reason: '只有连通检查，原始资料已归档。',
    });
    Object.defineProperty(runtime, 'engine', { value: { summarizeContent } });
    await runtime.runSummaryOnce();
    expect(summarizeContent).toHaveBeenCalledTimes(1);
    expect((await runtime.library.get(owner, source.entry.id))?.entry).toMatchObject({
      summaryDisposition: 'archive_only',
      summaryContentHash: source.contentHash,
    });
    (runtime as unknown as { lastSummaryAt: number }).lastSummaryAt = 0;
    await runtime.runSummaryOnce();
    expect(summarizeContent).toHaveBeenCalledTimes(1);
    expect((await runtime.library.get(owner, note.entry.id))?.markdown).toBe(note.markdown);
    expect((await runtime.library.get(owner, source.entry.id))?.contentHash).toBe(
      source.contentHash
    );
  });

  it('prioritizes explicit synthesis across owners before unattended historical summaries', async () => {
    const session = await createSession(primary, '后台历史');
    await append(session, 0, '后台需要整理的资料');
    await runtime.runOnce(false);
    const archived = (await runtime.library.list(owner)).entries[0];
    await runtime.library.markIndexed(owner, archived.id);
    const source = (await runtime.library.upsertSource(otherOwner, {
      source: 'manual',
      sourceId: 'requested-source',
      kind: 'note',
      title: '主动选择的资料',
      markdown: '用户现在希望整理这些结论',
    }))!;
    const summarizeContent = vi.fn().mockResolvedValue({
      abstract: '主动任务完成',
      overview: '用户选择的来源结论',
      archiveOnly: true,
    });
    Object.defineProperty(runtime, 'engine', { value: { summarizeContent } });
    const draft = await runtime.organize(otherOwner, {
      entryIds: [source.entry.id],
      mode: 'automatic',
    });
    await runtime.runSummaryOnce();
    expect(summarizeContent).toHaveBeenCalledTimes(1);
    expect(summarizeContent.mock.calls[0][0]).toEqual(otherOwner);
    expect((await runtime.library.get(otherOwner, draft.entry.id))?.entry.generation?.state).toBe(
      'complete'
    );
    expect((await runtime.library.list(owner, { kind: 'note' })).total).toBe(0);
    await runtime.runSummaryOnce();
    expect(summarizeContent).toHaveBeenCalledTimes(1);
  });

  it('alternates due retries and saved work with fresh originals without bypassing a retry delay', async () => {
    for (const title of ['需要重试', '等待冷却', '已保存', '未处理一', '未处理二']) {
      const session = await createSession(primary, title);
      await append(session, 0, title + '的长期规则。');
    }
    await runtime.runOnce(false);
    const inputs = (await runtime.library.list(owner)).entries;
    for (const e of inputs) await runtime.library.markIndexed(owner, e.id);
    const now = Date.now();
    for (const [n, entry] of inputs.slice(0, 3).entries()) {
      const source = (await runtime.library.get(owner, entry.id))!;
      await runtime.library.markSummaryProgress(
        owner,
        entry.id,
        source.contentHash,
        { phase: 'queued', stage: 'map', completed: 1, total: 3 },
        new Date(now - (n + 1) * 10000).toISOString()
      );
      if (n === 2) continue;
      await runtime.library.markSummaryFailed(
        owner,
        entry.id,
        source.contentHash,
        '格式错误',
        n ? 3600000 : 300000
      );
    }
    const summarizeContent = vi.fn().mockResolvedValue({
      pending: true,
      progress: { phase: 'queued', stage: 'map', completed: 2, total: 3 },
    });
    Object.defineProperty(runtime, 'engine', { value: { summarizeContent } });
    const time = vi.spyOn(Date, 'now').mockReturnValue(now + 600000);
    try {
      for (let n = 0; n < 4; n++) {
        (runtime as unknown as { lastSummaryAt: number }).lastSummaryAt = 0;
        await runtime.runSummaryOnce();
      }
    } finally {
      time.mockRestore();
    }
    const order = summarizeContent.mock.calls.map((call) => call[1].id);
    expect(order[0]).toBe(inputs[0].id);
    expect(order).not.toContain(inputs[1].id);
    expect(order[2]).toBe(inputs[2].id);
    expect([order[1], order[3]].sort()).toEqual(
      inputs
        .slice(3)
        .map((e) => e.id)
        .sort()
    );
    expect((await runtime.library.get(owner, inputs[0].id))?.entry.summaryMessage).toBeUndefined();
  });

  it('resumes partial summaries without failures and gives untouched sources their turn', async () => {
    for (const title of ['甲资料', '乙资料']) {
      const session = await createSession(primary, title);
      await append(session, 0, `${title}的长期保留规则。`);
    }
    await runtime.runOnce(false);
    for (const entry of (await runtime.library.list(owner)).entries)
      await runtime.library.markIndexed(owner, entry.id);
    const saved = vi.spyOn(runtime.library, 'markSummaryProgress');
    const summarizeContent = vi.fn(async (_owner, input) => {
      const phase = { phase: 'waiting_model', stage: 'map', completed: 0, total: 4 };
      // An operation change must bypass the progress write throttle even in the same stage.
      input.onProgress({ ...phase, operation: 'extract' });
      input.onProgress({ ...phase, operation: 'decide' });
      expect((await runtime.status(owner)).processing?.summary.state).toBe('running');
      const inFlight = (await runtime.status(owner)).processing?.summary;
      expect(inFlight?.queue?.map((job) => job.title)).not.toContain(inFlight?.active);
      expect(inFlight?.queue?.length).toBe(1);
      expect((await runtime.status(otherOwner)).processing?.summary.state).not.toBe('running');
      expect((await runtime.status(owner)).processing?.summary.progress).toMatchObject({
        operation: 'decide',
        phase: 'waiting_model',
        completed: 0,
        total: 4,
      });
      return { pending: true, progress: { phase: 'queued', stage: 'map', completed: 2, total: 4 } };
    });
    Object.defineProperty(runtime, 'engine', { value: { summarizeContent } });
    await runtime.runSummaryOnce();
    const firstId = summarizeContent.mock.calls[0][1].id;
    const operations = saved.mock.calls.map((call) => call[3]?.operation).filter(Boolean);
    expect(operations).toEqual(['extract', 'decide']);
    const first = (await runtime.library.get(owner, firstId))!;
    expect(first.entry.summaryProgress).toMatchObject({ phase: 'queued', completed: 2, total: 4 });
    expect(first.entry.summaryAttempts).toBeUndefined();
    expect(first.entry.summaryMessage).toBeUndefined();
    expect(first.entry.summaryContentHash).toBeUndefined();
    expect((await runtime.status(owner)).processing?.summary).toMatchObject({
      pending: 2,
      failed: 0,
      sources: { total: 2, completed: 0, partial: 1 },
      lastRunAt: expect.any(String),
    });
    expect((await runtime.status(otherOwner)).processing?.summary.lastRunAt).toBeUndefined();
    expect((await runtime.status(owner)).processing?.summary.progress).toBeUndefined();
    (runtime as unknown as { lastSummaryAt: number }).lastSummaryAt = 0;
    await runtime.runSummaryOnce();
    expect(summarizeContent.mock.calls[1][1].id).not.toBe(firstId);
  });

  it('persists explicit partial work as queued and fairly rotates requested drafts', async () => {
    await runtime.runOnce(false);
    const source = (await runtime.library.upsertSource(owner, {
      source: 'manual',
      sourceId: 'partial-source',
      kind: 'note',
      title: '来源',
      markdown: '完整来源',
    }))!;
    const summarizeContent = vi.fn().mockResolvedValue({
      pending: true,
      progress: { phase: 'queued', stage: 'reduce', completed: 1, total: 3, stageLevel: 1 },
    });
    Object.defineProperty(runtime, 'engine', { value: { summarizeContent } });
    const drafts = await Promise.all(
      ['专题甲', '专题乙'].map((title) =>
        runtime.organize(owner, { entryIds: [source.entry.id], mode: 'automatic', title })
      )
    );
    await runtime.runSummaryOnce();
    const firstId = summarizeContent.mock.calls[0][1].id;
    const first = (await runtime.library.get(owner, firstId))!;
    expect(first.entry.generation).toMatchObject({
      state: 'queued',
      progress: { stage: 'reduce', completed: 1, total: 3 },
    });
    expect(first.entry.generation?.attempts).toBeUndefined();
    expect(first.entry.generation?.retryAt).toBeUndefined();
    (runtime as unknown as { lastSummaryAt: number }).lastSummaryAt = 0;
    await runtime.runSummaryOnce();
    expect(summarizeContent.mock.calls[1][1].id).toBe(
      drafts.find((item) => item.entry.id !== firstId)!.entry.id
    );
  });

  it('stops background synthesis without marking a graceful pause as a failure', async () => {
    const session = await createSession(primary, '可恢复任务');
    await append(session, 0, '保存资料，后台逐步整理。');
    await runtime.runOnce(false);
    const source = (await runtime.library.list(owner)).entries[0];
    await runtime.library.markIndexed(owner, source.id);
    let cancel!: () => void;
    let began!: () => void;
    const started = new Promise<void>((resolve) => {
      began = resolve;
    });
    const engine = {
      summarizeContent: vi.fn(async (_owner, input) => {
        input.onProgress({ phase: 'waiting_model', stage: 'map', completed: 2, total: 5 });
        return new Promise((_, reject) => {
          cancel = () => reject(new OpenVikingError('暂停', 'CANCELLED'));
          began();
        });
      }),
      cancelPending: vi.fn(async () => cancel?.()),
    };
    Object.defineProperty(runtime, 'engine', { value: engine });
    const work = runtime.runSummaryOnce();
    await started;
    await runtime.stop();
    await work;
    const result = (await runtime.library.get(owner, source.id))!;
    expect(result.entry.summaryProgress).toMatchObject({ phase: 'queued', completed: 2 });
    expect(result.entry.summaryAttempts).toBeUndefined();
    expect(result.entry.summaryMessage).toBeUndefined();
  });

  it('clears the active label when initial progress persistence fails', async () => {
    const session = await createSession(primary, '进度写入失败');
    await append(session, 0, '仍需重试，不能留下永远运行的标记。');
    await runtime.runOnce(false);
    const source = (await runtime.library.list(owner)).entries[0];
    await runtime.library.markIndexed(owner, source.id);
    const engine = { summarizeContent: vi.fn() };
    Object.defineProperty(runtime, 'engine', { value: engine });
    vi.spyOn(runtime.library, 'markSummaryProgress').mockRejectedValueOnce(
      new Error('synthetic write error')
    );
    await runtime.runSummaryOnce();
    expect(engine.summarizeContent).not.toHaveBeenCalled();
    expect((await runtime.status(owner)).processing?.summary.active).toBeUndefined();
  });

  it('does not start a model after shutdown during source preparation', async () => {
    const session = await createSession(primary, '准备期间停止');
    await append(session, 0, '应停止发出新的请求。');
    await runtime.runOnce(false);
    const source = (await runtime.library.list(owner)).entries[0];
    await runtime.library.markIndexed(owner, source.id);
    const engine = { summarizeContent: vi.fn(), cancelPending: vi.fn() };
    Object.defineProperty(runtime, 'engine', { value: engine });
    vi.spyOn(runtime.library, 'markSummaryProgress').mockImplementationOnce(async () => {
      await runtime.stop();
      return true;
    });
    await runtime.runSummaryOnce();
    expect(engine.summarizeContent).not.toHaveBeenCalled();
  });

  it('keeps manual takeover when a queued automatic draft finishes late', async () => {
    const source = (await runtime.library.upsertSource(owner, {
      source: 'manual',
      sourceId: 'source',
      kind: 'document',
      title: '来源',
      markdown: '可用原文',
    }))!;
    let finish!: () => void;
    let began!: () => void;
    const started = new Promise<void>((resolve) => {
      began = resolve;
    });
    Object.defineProperty(runtime, 'engine', {
      value: {
        summarizeContent: vi.fn(async () => {
          began();
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
          return { abstract: '自动结果', overview: '不能覆盖人工结果' };
        }),
      },
    });
    const draft = await runtime.organize(owner, {
      entryIds: [source.entry.id],
      mode: 'automatic',
      title: '我的专题',
    });
    runtime.observe(owner);
    const work = (
      runtime as unknown as { summarizeOwner(owner: KnowledgeOwner): Promise<void> }
    ).summarizeOwner(owner);
    await started;
    await runtime.library.edit(
      owner,
      draft.entry.id,
      '# 我的人工总结\n保留我的分析',
      draft.entry.updatedAt,
      '我的标题'
    );
    finish();
    await work;
    const result = await runtime.library.get(owner, draft.entry.id);
    expect(result?.markdown).toContain('保留我的分析');
    expect(result?.entry.title).toBe('我的标题');
    expect(result?.entry.generation?.state).toBe('complete');
  });

  it('captures manual source versions and refreshes automatic multi-source baselines only on generation', async () => {
    await runtime.runOnce(false);
    const first = (await runtime.library.upsertSource(owner, {
      source: 'manual',
      sourceId: 'reference-first',
      kind: 'note',
      title: '第一份资料',
      markdown: '第一份结论',
    }))!;
    const secondInput = {
      source: 'disco' as const,
      sourceId: 'reference-second',
      kind: 'conversation' as const,
      title: '第二份资料',
      markdown: '第二份结论',
    };
    const second = (await runtime.library.upsertSource(owner, secondInput))!;
    const ids = [first.entry.id, second.entry.id];
    const summarizeContent = vi
      .fn()
      .mockResolvedValue({ abstract: '综合结论', overview: '依据最新两份来源整理。' });
    Object.defineProperty(runtime, 'engine', { value: { summarizeContent } });
    const manual = await runtime.organize(owner, {
      entryIds: ids,
      mode: 'manual',
      title: '手工专题',
    });
    const automatic = await runtime.organize(owner, {
      entryIds: ids,
      mode: 'automatic',
      title: '自动专题',
    });
    expect(manual.entry.sourceReferences?.map((item) => item.contentHash)).toEqual([
      first.contentHash,
      second.contentHash,
    ]);
    expect(automatic.entry.sourceReferences).toEqual(manual.entry.sourceReferences);
    const changed = (await runtime.library.upsertSource(owner, {
      ...secondInput,
      markdown: '新的第二份结论',
    }))!;
    await runtime.runSummaryOnce();
    expect(summarizeContent).toHaveBeenCalledTimes(1);
    const complete = (await runtime.library.get(owner, automatic.entry.id))!;
    expect(complete.entry.sourceReferences?.map((item) => item.contentHash)).toEqual([
      first.contentHash,
      changed.contentHash,
    ]);
    expect(complete.sources?.map((item) => item.revisionStatus)).toEqual(['current', 'current']);
    const untouched = (await runtime.library.get(owner, manual.entry.id))!;
    expect(untouched.markdown).toBe(manual.markdown);
    expect(untouched.entry.sourceReferences).toEqual(manual.entry.sourceReferences);
    expect(untouched.sources?.map((item) => item.revisionStatus)).toEqual(['current', 'changed']);
  });

  it.each(['changed', 'deleted'] as const)(
    'does not create a manual template when its source was %s after reading',
    async (outcome) => {
      const record = (await runtime.library.upsertSource(owner, {
        source: 'manual',
        sourceId: 'organize-race',
        kind: 'note',
        title: '原始资料',
        markdown: '原始结论',
      }))!;
      const upsert = runtime.library.upsertSource.bind(runtime.library);
      vi.spyOn(runtime.library, 'upsertSource').mockImplementationOnce(
        async (targetOwner, input) => {
          expect(input.expectedSources).toEqual([
            { id: record.entry.id, contentHash: record.contentHash },
          ]);
          if (outcome === 'changed')
            await runtime.library.edit(owner, record.entry.id, '来源已被修改');
          else await runtime.library.remove(owner, record.entry.id);
          return upsert(targetOwner, input);
        }
      );
      await expect(
        runtime.organize(owner, {
          entryIds: [record.entry.id],
          mode: 'manual',
          title: '不应生成的旧模板',
        })
      ).rejects.toThrow('无法建立整理笔记');
      expect(
        (await runtime.library.snapshot(owner)).some((item) => item.title === '不应生成的旧模板')
      ).toBe(false);
    }
  );

  it('rejects cross-user source selection for manual synthesis', async () => {
    const privateSource = (await runtime.library.upsertSource(otherOwner, {
      source: 'manual',
      sourceId: 'secret',
      kind: 'note',
      title: '乙的资料',
      markdown: '秘密',
    }))!;
    await expect(
      runtime.organize(owner, { entryIds: [privateSource.entry.id], mode: 'manual' })
    ).rejects.toThrow('不存在');
  });

  it('treats an explicitly empty search scope as empty instead of broadening to the entire library', async () => {
    await runtime.library.upsertSource(owner, {
      source: 'manual',
      sourceId: 'scope-empty',
      kind: 'note',
      title: '范围目标',
      markdown: '范围目标',
    });
    const engine = { search: vi.fn().mockResolvedValue([]) };
    Object.defineProperty(runtime, 'engine', { value: engine });
    const listing = vi.spyOn(runtime.library, 'list');
    expect(await runtime.search(owner, { query: '范围目标', entryIds: [] })).toEqual({
      engine: 'local',
      results: [],
    });
    expect(listing).not.toHaveBeenCalled();
    expect(engine.search).not.toHaveBeenCalled();
  });

  it('rejects transcript cwd junctions into sibling accounts and service-private directories', async () => {
    const ownRoot = resolveDiscoUserWorkspaceDirectory(
      getUserWorkspacesRoot(owner.tenantId),
      owner.userId
    );
    const sibling = resolveDiscoUserWorkspaceDirectory(
      getUserWorkspacesRoot(otherOwner.tenantId),
      otherOwner.userId
    );
    const host = join(root, 'host-codex');
    const privateIndex = join(root, 'openviking');
    await Promise.all(
      [ownRoot, sibling, host, privateIndex].map((directory) =>
        mkdir(directory, { recursive: true })
      )
    );
    vi.stubEnv('DISCO_KNOWLEDGE_PRIVATE_ROOTS', JSON.stringify([privateIndex]));
    const siblingAlias = join(ownRoot, 'sibling-link');
    const privateAlias = join(ownRoot, 'index-link');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await symlink(sibling, siblingAlias, linkType);
    await symlink(privateIndex, privateAlias, linkType);
    expect(await approvedTranscriptCwd(ownRoot, owner, host, knowledgePaths({}))).toBe(
      resolve(ownRoot)
    );
    for (const denied of [sibling, host, privateIndex, siblingAlias, privateAlias]) {
      expect(await approvedTranscriptCwd(denied, owner, host, knowledgePaths({}))).toBeUndefined();
    }
  });

  it('rejects other accounts and tenants when tenant files live outside the main data home', async () => {
    const dataHome = join(root, 'main-data');
    const tenantsBase = join(root, 'separate-tenant-volume');
    vi.stubEnv('DISCO_DATA_HOME', dataHome);
    await writeFile(
      getConfigPath(),
      JSON.stringify({
        multi_tenancy: { filesystem_isolation_enabled: true, tenants_base_folder: tenantsBase },
      })
    );
    const paths = knowledgePaths({
      multi_tenancy: { filesystem_isolation_enabled: true, tenants_base_folder: tenantsBase },
    } as never);
    const ownRoot = resolveDiscoUserWorkspaceDirectory(
      getUserWorkspacesRoot(owner.tenantId),
      owner.userId
    );
    const sibling = resolveDiscoUserWorkspaceDirectory(
      getUserWorkspacesRoot(owner.tenantId),
      secondary.user_id
    );
    const foreignTenant = resolveDiscoUserWorkspaceDirectory(
      getUserWorkspacesRoot('another-tenant'),
      primary.user_id
    );
    const host = join(root, 'host-codex');
    await Promise.all(
      [ownRoot, sibling, foreignTenant, host].map((directory) =>
        mkdir(directory, { recursive: true })
      )
    );
    expect(ownRoot.startsWith(tenantsBase)).toBe(true);
    await writeFile(getConfigPath(), '{}');
    expect(await approvedTranscriptCwd(ownRoot, owner, host, paths)).toBe(resolve(ownRoot));
    expect(await approvedTranscriptCwd(sibling, owner, host, paths)).toBeUndefined();
    expect(await approvedTranscriptCwd(foreignTenant, owner, host, paths)).toBeUndefined();
  });

  it('finds an explicitly scoped older record beyond the first hundred local matches', async () => {
    const target = (await runtime.library.upsertSource(owner, {
      source: 'manual',
      sourceId: 'old-target',
      kind: 'note',
      title: '共同词 目标',
      markdown: '共同词，完整目标正文',
    }))!;
    for (let index = 0; index < 101; index++) {
      await runtime.library.upsertSource(owner, {
        source: 'manual',
        sourceId: `new-${index}`,
        kind: 'note',
        title: `共同词 ${index}`,
        markdown: '共同词，较新的资料',
      });
    }
    expect(
      (await runtime.library.list(owner, { query: '共同词', limit: 100 })).entries.map(
        (entry) => entry.id
      )
    ).not.toContain(target.entry.id);
    const engine = { search: vi.fn().mockRejectedValue(new Error('offline fixture')) };
    Object.defineProperty(runtime, 'engine', { value: engine });
    const result = await runtime.search(owner, { query: '共同词', entryIds: [target.entry.id] });
    expect(result.engine).toBe('local');
    expect(result.results).toHaveLength(1);
    expect(result.results[0].entry.id).toBe(target.entry.id);
    expect(result.results[0].excerpt).toContain('完整目标正文');
    expect(
      (await runtime.search(otherOwner, { query: '共同词', entryIds: [target.entry.id] })).results
    ).toEqual([]);
  }, 30_000);
});
