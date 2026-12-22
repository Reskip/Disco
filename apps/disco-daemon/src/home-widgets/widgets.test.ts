import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AppVariableRepository,
  createTenantScopedDatabaseProxy,
  deleteFrom,
  eq,
  generateId,
  insert,
  MessagesRepository,
  messages as messageRows,
  runWithTenantContext,
  runWithTenantDatabaseScope,
  runWithTenantDatabaseTransaction,
  ScheduleRepository,
  SessionRepository,
  select,
  sessions,
  sessionVersions,
  TaskRepository,
  tasks as taskRows,
  taskUsageLedger,
  UploadRepository,
  UsersRepository,
  update,
} from '@disco/core/db';
import type { MessageID, UploadOwner, UploadRef } from '@disco/core/types';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dbTest } from '../../../../packages/core/src/db/test-helpers';
import { openVikingAccountId } from '../knowledge/openviking.js';
import { recordModelUsage } from '../knowledge/usage.js';
import { SchedulerService } from '../services/scheduler.js';
import { type ScheduleParams, SchedulesService } from '../services/schedules.js';
import { validateScheduleConfig } from '../utils/schedule-hooks.js';
import {
  approvePlan,
  newWidgetPlan,
  planQuestions,
  revisePlan,
} from '../widgets/questions/index.js';
import { scanChats } from './chat-scan.js';
import { acceptsPlan } from './confirmation.js';
import { conversationStats } from './conversations.js';
import { checkExecution, describeExecution } from './execution.js';
import { WidgetFiles } from './files.js';
import { publicAddress } from './network.js';
import { browserOwner, registerHomeWidgets } from './routes.js';
import { checkScene, renderCard, runAction } from './runtime.js';
import { apiUrl, draft, segment, widget } from './schema.js';
import { HomeWidgetService } from './service.js';
import { WidgetStudio } from './studio.js';

const sample = widget.parse({
  id: 'w-' + 'a'.repeat(32),
  name: '运动看板',
  dataset: '个人运动',
  messages: [],
  render: 'return {value:data?.kcal??0,unit:"千卡"};',
  run: 'return {kcal:(data?.kcal??0)+1};',
  plans: [{ key: 'sync', name: '同步', cron: '0 * * * *' }],
});
const home = draft.parse({
  revision: '',
  widgets: [sample],
  tiles: [{ id: sample.id, width: 6 }],
  timezone: 'Asia/Shanghai',
  imports: { 个人运动: { kcal: 20 } },
  credentials: {},
});
const temp: string[] = [];
async function folder() {
  const path = await mkdtemp(join(tmpdir(), 'disco-widget-'));
  temp.push(path);
  return path;
}
afterEach(async () => {
  for (const dir of temp.splice(0)) await rm(dir, { recursive: true, force: true });
});
describe('private home widgets', () => {
  dbTest(
    'offers text targets only for readable uploads and keeps the full inventory',
    async ({ db }) => {
      const users = new UsersRepository(db);
      const alice = await users.create({ username: 'upload-alice', name: '甲', role: 'member' });
      const bob = await users.create({ username: 'upload-bob', name: '乙', role: 'member' });
      const owner = { tenantId: 'default', userId: alice.user_id };
      const session = await new SessionRepository(db).create({ created_by: alice.user_id });
      const uploadOwner = {
        tenantId: owner.tenantId,
        createdBy: alice.user_id,
        sessionId: session.session_id,
        agentId: null,
      } as UploadOwner;
      const upload = async (name: string, size: number, mimeType: string) => {
        const ref = `upl_${crypto.randomUUID()}` as UploadRef;
        await new UploadRepository(db).create(uploadOwner, {
          ref,
          name,
          size,
          mimeType,
          provenance: 'browser',
          createdAt: new Date().toISOString(),
          expiresAt: null,
        });
        return ref;
      };
      const photo = await upload('photo.png', 512, 'image/png');
      const screenshot = await upload('shot.jpg', 800000, 'image/jpeg');
      const oversized = await upload('big.csv', 224 * 1024 + 1, 'text/csv');
      const text = await upload('rows.CSV', 224 * 1024, 'text/csv');
      const svc = new HomeWidgetService(createTenantScopedDatabaseProxy(db), await folder());
      const list = { kind: 'account', from: 'uploads', timezone: 'Asia/Shanghai' } as const;
      const { excerpt, count } = await svc.inspect(owner, list);
      expect(count).toBe(4);
      const { rows } = JSON.parse(excerpt);
      expect(rows).toContainEqual(
        expect.objectContaining({ name: 'rows.CSV', target: text, canReadText: true })
      );
      for (const ref of [photo, screenshot, oversized]) {
        expect(excerpt).not.toContain(ref);
        await expect(svc.inspect(owner, { ...list, target: ref })).rejects.toThrow(/这里只能读取/);
      }
      expect(rows.filter((row: { canReadText: boolean }) => !row.canReadText)).toHaveLength(3);
      const other = { ...owner, userId: bob.user_id };
      expect((await svc.inspect(other, list)).count).toBe(0);
      await expect(svc.inspect(other, { ...list, target: photo })).rejects.toThrow(/找不到本人/);
    }
  );

  it('checks names, capabilities, sizes and owners', () => {
    for (const bad of [
      '..',
      '..\\abc',
      'C:evil',
      'NUL',
      'a.',
      'foo/bar',
      'con',
      'x:y',
      '__proto__',
      'constructor',
      'toString',
      'd\\evil',
      'a ',
    ])
      expect(segment.safeParse(bad).success).toBe(false);
    expect(segment.safeParse('星铃 · 黑胶舞台').success).toBe(true);
    expect(draft.safeParse({ ...home, userId: 'other' }).success).toBe(false);
    const grouped = [
      { id: 'today', width: 4 },
      { id: 'history', width: 8, rowStart: true },
      { id: 'models', width: 4 },
    ];
    expect(draft.parse({ ...home, tiles: grouped }).tiles).toEqual(grouped);
    expect(draft.safeParse({ ...home, tiles: [{ ...grouped[1], rowStart: 'yes' }] }).success).toBe(
      false
    );
    expect(draft.safeParse({ ...home, tiles: [{ id: 'week', width: 5 }] }).success).toBe(false);
    expect(
      draft.safeParse({ ...home, tiles: [{ id: 'week', width: 12, height: 2 }] }).success
    ).toBe(true);
    expect(
      draft.safeParse({ ...home, tiles: [{ id: 'quota', width: 4, height: 1 }] }).success
    ).toBe(false);
    expect(
      draft.safeParse({ ...home, tiles: [{ id: 'quota', width: 6, height: 1 }] }).success
    ).toBe(true);
    expect(
      draft.safeParse({ ...home, tiles: [{ id: 'history', width: 8, height: 3 }] }).success
    ).toBe(false);
    expect(
      draft.safeParse({ ...home, tiles: [{ id: 'week', width: 4, height: 2.5 }] }).success
    ).toBe(false);
    expect(draft.safeParse({ ...home, tiles: [...home.tiles, ...home.tiles] }).success).toBe(false);
    expect(() => browserOwner()).toThrow();
    expect(() =>
      browserOwner({
        tenant: { tenant_id: 'default' },
        user: { user_id: 'other', _isServiceAccount: true },
      } as never)
    ).toThrow();
    for (const ip of [
      '127.0.0.1',
      '169.254.169.254',
      '192.168.1.4',
      '100.100.100.200',
      '::1',
      '224.1.2.3',
    ])
      expect(publicAddress(ip)).toBe(false);
    for (const url of [
      'http://example.com',
      'https://127.0.0.1/',
      'https://a:b@example.org',
      'file:///a',
    ])
      expect(() => apiUrl(url)).toThrow();
  });
  it('validates read-only sources on previously saved widgets', () => {
    const card = widget.parse({
      ...sample,
      run: '',
      plans: [],
      source: { timezone: 'Asia/Shanghai', metric: 'characters', kind: 'conversations', days: 7 },
    });
    for (const invalid of [
      { userId: 'other' },
      { days: -1 },
      { days: 91 },
      { timezone: 'bad/zone' },
      { metric: 'content' },
    ]) {
      expect(widget.safeParse({ ...card, source: { ...card.source, ...invalid } }).success).toBe(
        false
      );
    }
    expect(
      draft.safeParse({ ...home, imports: {}, widgets: [{ ...card, plans: sample.plans }] }).success
    ).toBe(false);
  });
  it('derives the table from the runtime scope and rejects wider or unconfirmed schedules', () => {
    const source = {
      kind: 'account' as const,
      from: 'chats' as const,
      days: 3,
      timezone: 'UTC',
      role: 'user' as const,
    };
    const proposal = {
      name: '步数',
      style: '数字',
      configuration: '无',
      source: '全部',
      initial: '任意',
      frequency: '不用同步',
      updateMode: '全量',
      execution: { timezone: 'UTC', plans: [{ cron: '*/30 * * * *', source, model: true }] },
    };
    const plan = describeExecution(newWidgetPlan.parse(proposal));
    expect(plan).toMatchObject({ autoUpdate: true, frequency: '每 30 分钟，每天 48 次（UTC）' });
    expect(plan.source).toContain('仅我的发言，近 3 天');
    expect(plan.updateMode).toContain('合并新增发言');
    const action = { ...sample.plans[0], cron: '*/30 * * * *', source, prompt: '统计' };
    const check = (change: Partial<typeof action>) =>
      checkExecution(proposal.execution, { ...sample, plans: [{ ...action, ...change }] });
    expect(() => check({})).not.toThrow();
    expect(() => check({ cron: '* * * * *' })).toThrow('确认表');
    expect(() => check({ source: { ...source, days: 30 } })).toThrow('确认表');
    expect(() => check({ prompt: undefined })).toThrow('确认表');
    expect(newWidgetPlan.safeParse({ ...proposal, execution: undefined }).success).toBe(false);
    expect(
      newWidgetPlan.safeParse({
        ...proposal,
        execution: { plans: [], initialSource: { ...source, terms: ['部分'] } },
      }).success
    ).toBe(false);
  });
  it('accepts plain consent only, never mixed requests, questions or excerpts', () => {
    for (const value of [
      'ＯＫ！',
      'OK',
      '确认，开始开发',
      '行',
      '就这样',
      '好，开始吧',
      '确认并开始开发',
      '没问题',
    ]) {
      expect(acceptsPlan(value), value).toBe(true);
    }
    for (const value of [
      'OK，但改成每小时',
      '不OK',
      '还没确认',
      '开始吗？',
      'B',
      '「确认」',
      '先不要开发',
      '确认，等等',
      '',
    ]) {
      expect(acceptsPlan(value), value).toBe(false);
    }
  });
  dbTest(
    'binds drafts to one ordinary session, survives reopen and isolates live versions',
    async ({ db }) => {
      const users = new UsersRepository(db);
      const a = await users.create({ username: 'studio-owner', name: '甲', role: 'member' });
      const b = await users.create({ username: 'studio-other', name: '乙', role: 'member' });
      const owner = { tenantId: 'default', userId: a.user_id };
      const foreign = { ...owner, userId: b.user_id };
      const repo = new SessionRepository(db);
      const root = await folder();
      const service = new HomeWidgetService(db, root);
      const studio = new WidgetStudio(db, service, root);
      const sid = (
        await repo.create({
          created_by: a.user_id,
          agentic_tool: 'codex',
          custom_context: { homeWidgetId: sample.id },
        })
      ).session_id;
      expect(await studio.find(owner, { id: sample.id })).toMatchObject({ sid, archived: false });
      expect(await studio.find(foreign, { id: sample.id })).toBeNull();
      await expect(studio.read(foreign, sid)).rejects.toThrow();
      await expect(studio.stage(foreign, sid, { name: '错误' })).rejects.toThrow();
      const unbound = await repo.create({ created_by: a.user_id, agentic_tool: 'codex' });
      await expect(studio.read(owner, unbound.session_id)).rejects.toThrow();
      expect(await studio.inspect(owner, sid)).toMatchObject({ mode: 'create', widget: null });
      const search = await studio.inspect(owner, sid, {
        from: 'chats',
        role: 'user',
        days: 7,
      });
      expect(search).toMatchObject({ count: 0, estimateOnly: true, excerpt: '' });
      const plan = planQuestions({
        name: '月色',
        autoUpdate: true,
        style: '月相与亮度',
        source: '本机日期',
        initial: '当天',
        frequency: '每日',
        updateMode: '根据日期计算，无需同步',
        configuration: '点击星星切换标记',
      });
      const messages = new MessagesRepository(db);
      const issue = async (index: number, params: unknown, selected?: string, text = '') => {
        const id = generateId() as MessageID;
        return messages.create({
          message_id: id,
          session_id: sid,
          role: 'system',
          index,
          type: 'widget_request',
          content: '确认控件方案',
          content_preview: '确认控件方案',
          timestamp: new Date().toISOString(),
          metadata: {
            widget: {
              widget_id: id,
              widget_type: 'questions',
              schema_version: 1,
              params,
              requested_at: new Date().toISOString(),
              status: selected ? 'submitted' : 'pending',
              submitted_by: selected ? a.user_id : undefined,
              result_meta: selected
                ? { answers: { widget_plan: { selected: [selected], text } } }
                : undefined,
            },
          },
        });
      };
      const blocked = () =>
        expect(studio.stage(owner, sid, { name: '抢先开发' })).rejects.toThrow('确认');
      await blocked();
      await issue(0, { questions: plan.questions }, approvePlan);
      await blocked();
      await issue(1, plan, revisePlan, '增加亮度');
      await expect(studio.inspect(owner, sid)).resolves.toMatchObject({
        confirmation: { status: 'changes', changes: '增加亮度' },
      });
      await blocked();
      await issue(2, plan, approvePlan);
      await issue(3, plan);
      await blocked();
      expect((await studio.read(owner, sid)).revision).toBe('');
      const tasks = new TaskRepository(db);
      const propose = async (index: number, customPalette?: string) => {
        const id = generateId() as MessageID;
        await messages.create({
          message_id: id,
          session_id: sid,
          role: 'assistant',
          type: 'assistant',
          index,
          timestamp: new Date().toISOString(),
          content: '方案',
          content_preview: '方案',
          metadata: {
            widget_plan: {
              ...plan.widgetPlan,
              customPalette,
              ...(customPalette ? { execution: { plans: [] } } : {}),
            },
          },
        });
        return id;
      };
      const reply = async (
        index: number,
        id: string,
        text: string,
        uid = a.user_id,
        system = false
      ) => {
        const task = await tasks.create({
          created_by: uid,
          session_id: sid,
          full_prompt: text,
          metadata: {
            source: 'disco',
            queued_by_user_id: uid,
            system_authored: system,
            widget_plan_id: id,
          },
        });
        await messages.create({
          message_id: generateId() as MessageID,
          session_id: sid,
          task_id: task.task_id,
          role: 'user',
          type: 'user',
          index,
          timestamp: new Date().toISOString(),
          content: text,
          content_preview: text,
          metadata: { source: 'disco' },
        });
      };
      const firstPlan = await propose(4);
      await reply(5, firstPlan, 'OK，但改成每小时');
      await reply(6, firstPlan, 'OK');
      await blocked();
      expect(await studio.inspect(owner, sid)).toMatchObject({
        confirmation: { status: 'changes', changes: 'OK，但改成每小时' },
      });
      const revised = await propose(7);
      await reply(8, firstPlan, '好');
      await reply(9, revised, 'ok', b.user_id);
      await reply(10, revised, '确认', a.user_id, true);
      await blocked();
      expect(await studio.inspect(owner, sid)).toMatchObject({
        confirmation: { status: 'pending' },
      });
      await reply(11, revised, 'OK');
      await expect(service.saveStudio(owner, sid, '', 'x', {}, undefined)).rejects.toThrow(
        '方案已变更'
      );
      await expect(new WidgetStudio(db, service, root).inspect(owner, sid)).resolves.toMatchObject({
        confirmation: { status: 'confirmed', plan: plan.widgetPlan },
      });
      await expect(studio.inspect(owner, sid, { from: 'chats' })).resolves.not.toHaveProperty(
        'estimateOnly'
      );
      const paint = 'return `<button data-action="star" style="color:#b12c43">☆</button>`';
      await expect(studio.stage(owner, sid, { ui: paint })).rejects.toThrow('默认配色');
      expect((await studio.read(owner, sid)).revision).toBe('');
      const personalized = await propose(12, '星星用暗红色');
      await reply(13, personalized, '确认');
      await expect(studio.inspect(owner, sid, { from: 'chats' })).resolves.toMatchObject({
        estimateOnly: true,
      });
      await expect(studio.stage(owner, sid, { plans: sample.plans })).rejects.toThrow('确认表');
      const first = await studio.stage(owner, sid, {
        name: '微光 · 月色',
        ui: paint,
        render: 'return {props:{level:1}}',
      });
      const draft1 = await studio.read(owner, sid);
      const receipt = {
        revision: first.revision,
        width: 546,
        height: 240,
        mode: 'dark' as const,
        issue: 'ready' as const,
        controls: 1,
        timezone: 'Asia/Shanghai',
      };
      await expect(studio.report(foreign, sid, receipt)).rejects.toThrow();
      await studio.report(owner, sid, receipt);
      await studio.report(owner, sid, { ...receipt, issue: 'pending', controls: 0 });
      expect(await studio.inspect(owner, sid)).toMatchObject({ mode: 'edit', screen: receipt });
      expect(draft1.widget?.view?.props).toEqual({ level: 1 });
      expect((await service.load(owner)).widgets).toHaveLength(0);
      const { view: _, ...definition } = draft1.widget!;
      await expect(
        service.save(
          owner,
          draft.parse({
            ...home,
            widgets: [{ ...definition, plans: sample.plans }],
            imports: {},
            studio: { id: sample.id, sid, expected: first.revision, revision: first.revision },
          })
        )
      ).rejects.toThrow('确认表');
      const original = await service.save(
        owner,
        draft.parse({
          ...home,
          widgets: [definition],
          tiles: [{ id: 'today', width: 4 }],
          imports: {},
          studio: { id: sample.id, sid, expected: first.revision, revision: first.revision },
        })
      );
      expect(original.widgets[0].ui).toBe(draft1.widget?.ui);
      expect(original.tiles).toEqual([{ id: 'today', width: 4 }]);
      expect((await service.load(owner, true)).tiles.some((t) => t.id === sample.id)).toBe(false);
      // Poll while installation is suspended, after the journal is visible.
      // No reader may attempt a second write transaction to recover it.
      const files = WidgetFiles.prototype as unknown as {
        replace: (path: string, value: string | null) => Promise<void>;
      };
      const replace = files.replace;
      let started!: () => void, resume!: () => void;
      const publishing = new Promise<void>((resolve) => {
        started = resolve;
      });
      const barrier = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const install = vi.spyOn(files, 'replace').mockImplementationOnce(async function (
        this: WidgetFiles,
        path,
        value
      ) {
        started();
        await barrier;
        await replace.call(this, path, value);
      });
      const pending = studio.preview(owner, sid, { render: 'return {props:{level:2}}' });
      try {
        await publishing;
        const read = studio.read(owner, sid);
        const pendingRead = vi.fn();
        void read.then(pendingRead, pendingRead);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(pendingRead).not.toHaveBeenCalled();
        resume();
        expect((await read).revision).not.toBe(first.revision);
      } finally {
        resume();
        install.mockRestore();
      }
      await vi.waitFor(
        async () => {
          expect((await studio.read(owner, sid)).revision).not.toBe(first.revision);
        },
        { timeout: 5000 }
      );
      const next = { ...receipt, revision: (await studio.read(owner, sid)).revision };
      await studio.report(owner, sid, next);
      await studio.report(owner, sid, receipt);
      const second = await pending;
      expect(second.screen).toEqual(next);
      expect(await studio.inspect(owner, sid)).toMatchObject({ screen: next });
      await expect(
        service.save(
          owner,
          draft.parse({
            ...home,
            revision: original.revision,
            widgets: [definition],
            imports: {},
            studio: { id: sample.id, sid, expected: first.revision, revision: first.revision },
          })
        )
      ).rejects.toThrow();
      const reopened = new WidgetStudio(db, service, root);
      expect((await reopened.read(owner, sid)).previous).toBe(first.revision);
      expect((await reopened.read(owner, sid)).widget?.view?.props).toEqual({ level: 2 });
      expect((await reopened.read(owner, sid, first.revision)).widget?.view?.props).toEqual({
        level: 1,
      });
      expect((await reopened.read(owner, sid, undefined, second.revision)).widget).toBeUndefined();
      expect((await service.load(owner)).widgets[0].view?.props).toEqual({ level: 1 });
    }
  );
  dbTest(
    'aggregates only owner text by local day, isolates previews and refreshes a saved chart',
    async ({ db }) => {
      const users = new UsersRepository(db);
      const a = await users.create({ username: 'chart-owner', name: '甲', role: 'member' });
      const b = await users.create({ username: 'another-speaker', name: '乙', role: 'member' });
      const owner = { tenantId: 'default', userId: a.user_id };
      const sessionsRepo = new SessionRepository(db);
      const messagesRepo = new MessagesRepository(db);
      const main = await sessionsRepo.create({ created_by: a.user_id });
      const extra = await sessionsRepo.create({ created_by: a.user_id });
      const other = await sessionsRepo.create({ created_by: b.user_id });
      const hidden = await sessionsRepo.create({ created_by: a.user_id, archived: true });
      const scheduled = await sessionsRepo.create({ created_by: a.user_id, is_scheduled: true });
      let index = 0;
      const add = (args: Partial<Parameters<typeof messagesRepo.create>[0]>) =>
        messagesRepo.create({
          session_id: main.session_id,
          role: 'user',
          type: 'user',
          index: index++,
          content: 'private',
          content_preview: '',
          timestamp: '2025-01-01T16:00:00Z',
          ...args,
        });
      await add({ content: ' a\n你好 🐈 ', timestamp: '2025-01-01T15:59:59Z' });
      await add({
        content: [
          { type: 'text', text: '火 星' },
          { type: 'image', text: 'hidden' },
        ],
      });
      await add({ session_id: extra.session_id, content: 'test' });
      await add({ role: 'assistant', type: 'assistant' });
      const taskRepo = new TaskRepository(db);
      const generated = await taskRepo.create({
        created_by: a.user_id,
        session_id: main.session_id,
        metadata: { system_authored: true },
      });
      const foreign = await taskRepo.create({ created_by: b.user_id, session_id: main.session_id });
      await add({ task_id: generated.task_id });
      await add({ task_id: foreign.task_id });
      await add({ metadata: { system_authored: true } });
      await add({ metadata: { is_meta: true } });
      await add({ parent_tool_use_id: 'nested' });
      await add({ timestamp: '2024-12-31T15:59:59Z' });
      for (const session of [other, scheduled, hidden])
        await add({ session_id: session.session_id });
      const source = {
        kind: 'conversations' as const,
        days: 3,
        timezone: 'Asia/Shanghai',
        metric: 'characters' as const,
      };
      const scoped = createTenantScopedDatabaseProxy(db);
      const read = await runWithTenantDatabaseScope(scoped, 'default', (tx) =>
        conversationStats(tx, owner, [source], Date.parse('2025-01-03T00:00:00Z'))
      );
      expect(read(source)).toEqual({
        unit: '字',
        total: 10,
        points: [
          { label: '01/01', value: 4 },
          { label: '01/02', value: 6 },
          { label: '01/03', value: 0 },
        ],
      });
      expect(read({ ...source, metric: 'messages' }).total).toBe(3);
      expect(read({ ...source, metric: 'sessions' }).total).toBe(2);
      expect(read({ ...source, days: 1 }).total).toBe(0);
      const service = new HomeWidgetService(scoped, await folder());
      const card = {
        ...sample,
        plans: [],
        run: '',
        source,
        render: 'return {value:data.total,points:data.points,chart:"line"};',
      };
      const own = await taskRepo.create({ created_by: a.user_id, session_id: main.session_id });
      await add({ task_id: own.task_id, content: '甲乙', timestamp: new Date().toISOString() });
      await add({
        session_id: other.session_id,
        content: '甲乙丙',
        timestamp: new Date().toISOString(),
      });
      expect((await service.preview(owner, card)).value).toBe(2);
      expect((await service.preview({ ...owner, userId: b.user_id }, card)).value).toBe(3);
      await expect(service.preview(owner, card, { total: 999 })).rejects.toThrow('只读');
      const saved = await service.save(
        owner,
        draft.parse({
          ...home,
          widgets: [card],
          imports: {},
          tiles: [{ id: card.id, width: 8, height: 5 }],
        })
      );
      expect(saved.widgets[0].view?.value).toBe(2);
      await add({ content: 'hello', timestamp: new Date().toISOString() });
      const fresh = await service.load(owner);
      expect(fresh.widgets[0].view?.value).toBe(7);
      expect(fresh.tiles).toEqual([{ id: card.id, width: 8, height: 5 }]);
      expect(JSON.stringify(fresh)).not.toContain('hello');
      expect(fresh.datasets).toEqual([]);
    }
  );
  dbTest(
    'reads real owner content across active and archived sessions, refreshes and isolates documents',
    async ({ db }) => {
      const users = new UsersRepository(db);
      const a = await users.create({ username: 'personal-a', name: '甲', role: 'member' });
      const other = await users.create({ username: 'personal-b', name: '乙', role: 'member' });
      const owner = { tenantId: 'default', userId: a.user_id };
      const foreign = { ...owner, userId: other.user_id };
      const threads = new SessionRepository(db),
        repo = new MessagesRepository(db);
      const normal = await threads.create({ created_by: a.user_id, title: '本周记录' });
      const old = await threads.create({ created_by: a.user_id, archived: true, title: '归档' });
      const theirs = await threads.create({ created_by: other.user_id });
      let n = 0;
      const put = (
        session_id: typeof normal.session_id,
        content: string,
        role: 'user' | 'assistant' = 'user',
        meta = false
      ) =>
        repo.create({
          session_id,
          index: n++,
          content: [{ type: 'text', text: content }],
          role,
          type: role,
          content_preview: '',
          timestamp: new Date().toISOString(),
          metadata: { is_meta: meta },
        });
      await put(old.session_id, '跑步消耗了 320 千卡');
      await put(normal.session_id, '训练消耗了 460 kcal');
      await put(normal.session_id, '运动目标 900 千卡', 'assistant');
      await put(normal.session_id, '系统 555 千卡', 'user', true);
      await put(theirs.session_id, '别人的记录 196 千卡');
      const root = await folder();
      const service = new HomeWidgetService(createTenantScopedDatabaseProxy(db), root);
      const q = {
        kind: 'account' as const,
        from: 'chats' as const,
        timezone: 'Asia/Shanghai',
        days: 7,
      };
      const estimate = await service.inspect(owner, q, 60, true);
      expect(estimate).toMatchObject({ count: 3, estimateOnly: true, excerpt: '' });
      expect(estimate.modelEstimate?.sourceBytes).toBeGreaterThan(0);
      expect(JSON.stringify(estimate)).not.toContain('千卡');
      expect((await service.inspect(owner, { ...q, archived: true }, 60, true)).count).toBe(1);
      const all = await service.inspect(owner, q);
      expect(all.count).toBe(3);
      const budget = await service.inspect(owner, q, 10);
      expect(budget.modelEstimate?.scenarios[0].checksPerDay).toBe(144);
      const scenario = budget.modelEstimate!.scenarios[0];
      const bytes = budget.modelEstimate!.sourceBytes;
      expect(scenario).toEqual({
        intervalMinutes: 10,
        checksPerDay: 144,
        low: { dailyTokens: Math.ceil(bytes / 4) + 144 * 400 },
        high: { dailyTokens: Math.ceil(bytes / 2) + 144 * 2100 },
      });
      expect(JSON.stringify(budget.modelEstimate)).not.toMatch(
        /Cny|Usd|费用|价格|inputTokens|outputTokens/i
      );
      expect(await new ScheduleRepository(db).findAll()).toHaveLength(0);
      const excerpts = JSON.parse(all.excerpt).rows.map((row: { text: string }) => row.text);
      expect(excerpts.sort()).toEqual(
        ['训练消耗了 460 kcal', '跑步消耗了 320 千卡', '运动目标 900 千卡'].sort()
      );
      expect((await service.inspect(owner, { ...q, archived: true })).count).toBe(1);
      await expect(service.inspect(owner, { ...q, terms: ['%'] })).rejects.toThrow('关键词预筛');
      expect((await service.inspect(owner, { ...q, role: 'user', title: '本周' })).count).toBe(1);
      const spec = {
        ...sample,
        source: q,
        run: '',
        plans: [],
        render:
          "return {value:data.rows.filter(r=>r.role==='user').reduce((s,r)=>s+Number(r.text.match(/[0-9]+/)[0]),0)}",
      };
      expect(widget.safeParse({ ...spec, source: { ...q, userId: other.user_id } }).success).toBe(
        false
      );
      expect((await service.preview(owner, spec)).value).toBe(780);
      expect((await service.preview(foreign, spec)).value).toBe(196);
      const saved = await service.save(
        owner,
        draft.parse({ ...home, widgets: [spec], imports: {} })
      );
      expect(saved.widgets[0].view?.value).toBe(780);
      await put(normal.session_id, '游泳消耗 215 千卡');
      const refreshed = await service.load(owner);
      expect(refreshed.widgets[0].view?.value).toBe(995);
      expect(JSON.stringify(refreshed)).not.toContain('游泳');
      const folderA = join(root, 'user-' + a.user_id, 'standalone', normal.session_id);
      await mkdir(folderA, { recursive: true });
      await writeFile(join(folderA, '打卡.csv'), 'date,steps\n2026-12-01,4521');
      const query = { kind: 'account' as const, from: 'files' as const, timezone: 'UTC' };
      expect((await service.inspect(owner, query)).excerpt).toContain('打卡');
      const target = 'standalone/' + normal.session_id + '/打卡.csv';
      expect((await service.inspect(owner, { ...query, target })).excerpt).toContain('4521');
      await expect(service.inspect(foreign, { ...query, target })).rejects.toThrow();
      for (const path of [
        'standalone/../../user-other/data/1.json',
        'widgets/a/widget.json',
        'data/.env.json',
        'agents/u/.disco/secret.json',
      ])
        await expect(service.inspect(owner, { ...query, target: path })).rejects.toThrow();
      const ds = {
        kind: 'account' as const,
        from: 'datasets' as const,
        timezone: 'UTC',
        target: sample.dataset,
      };
      await service.save(foreign, home);
      expect((await service.inspect(foreign, ds)).excerpt).toContain('kcal');
      await expect(service.inspect(owner, ds)).rejects.toThrow();
    }
  );
  dbTest(
    'rejects stale owner and tenant headers on every HTTP action, including previews and assistant requests',
    async ({ db }) => {
      const root = await folder();
      const users = new UsersRepository(db);
      const creator = await users.create({
        username: 'widget-first',
        name: '测试甲',
        role: 'member',
      });
      const second = await users.create({
        username: 'widget-second',
        name: '测试乙',
        role: 'member',
      });
      const scoped = createTenantScopedDatabaseProxy(db);
      const app = express();
      app.use(express.json());
      registerHomeWidgets(
        app as never,
        scoped,
        (req, _res, next) => {
          const actor = req.headers.authorization;
          Object.assign(req, {
            feathers: {
              user: actor === 'second' ? second : creator,
              tenant: { tenant_id: 'default' },
              authentication:
                actor === 'executor'
                  ? { payload: { type: 'executor-session', purpose: 'executor-task' } }
                  : undefined,
            },
          });
          next();
        },
        new HomeWidgetService(scoped, root)
      );
      const server = createServer(app);
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('test server not ready');
        const request = (
          actor: string,
          owner: string,
          method = 'GET',
          suffix = '',
          tenant = 'default',
          payload: unknown = home
        ) =>
          fetch(`http://127.0.0.1:${address.port}/home-widgets${suffix}`, {
            method,
            headers: {
              Authorization: actor,
              'X-Disco-Widget-Owner': owner,
              'X-Disco-Widget-Tenant': tenant,
              'Content-Type': 'application/json',
            },
            body: method === 'GET' ? undefined : JSON.stringify(payload),
          });
        expect((await request('first', creator.user_id, 'PUT')).status).toBe(200);
        for (const [method, path] of [
          ['GET', ''],
          ['PUT', ''],
          ['GET', '/guide'],
          ['POST', '/guide/complete'],
          ['POST', '/assistant'],
          ['POST', '/preview'],
        ]) {
          expect((await request('second', creator.user_id, method, path)).status).toBe(409);
          expect((await request('first', creator.user_id, method, path, 'wrong')).status).toBe(409);
          expect((await request('executor', creator.user_id, method, path)).status).toBe(401);
        }
        const status = async (user = creator) =>
          (
            await request(user === creator ? 'first' : 'second', user.user_id, 'GET', '/guide')
          ).json();
        const complete = (version: string) =>
          request('first', creator.user_id, 'POST', '/guide/complete', 'default', { version });
        const initial = await status();
        expect(initial).toMatchObject({ completed: false, version: expect.any(String) });
        expect((await complete('old-guide')).status).toBe(400);
        expect(await status()).toEqual(initial);
        expect((await complete(initial.version)).status).toBe(200);
        expect(await status()).toEqual({ ...initial, completed: true });
        expect((await complete(initial.version)).status).toBe(200);
        expect(await status(second)).toEqual(initial);
        const retired = await request('second', second.user_id, 'POST', '/assistant');
        expect(retired.status).toBe(410);
        expect(await retired.json()).toMatchObject({
          message: expect.stringContaining('刷新主页'),
        });
        const other = await request('second', second.user_id);
        expect(other.headers.get('Cache-Control')).toContain('no-store');
        expect(await other.json()).toMatchObject({ widgets: [], datasets: [] });
        expect(
          await (
            await request('second', second.user_id, 'POST', '/preview', 'default', { card: sample })
          ).json()
        ).toMatchObject({ value: 0 });
        expect(
          (
            await request('second', second.user_id, 'PUT', '', 'default', {
              ...home,
              owner: creator.user_id,
            })
          ).status
        ).toBe(400);
        expect((await (await request('first', creator.user_id)).json()).widgets[0].view.value).toBe(
          20
        );
        await users.update(second.user_id, { role: 'viewer' });
        expect((await request('second', second.user_id, 'PUT')).status).toBe(403);
        expect(
          (
            await request('second', second.user_id, 'POST', '/guide/complete', 'default', {
              version: initial.version,
            })
          ).status
        ).toBe(200);
        expect(await status(second)).toEqual({ ...initial, completed: true });
      } finally {
        await new Promise<void>((done) => {
          server.close(() => done());
          server.closeAllConnections();
        });
      }
    }
  );
  dbTest(
    'prerenders only placed scenes with matching user and theme on cold starts',
    async ({ db }) => {
      const root = await folder();
      const users = new UsersRepository(db);
      const a = await users.create({ username: 'cold-one', name: '甲', role: 'member' });
      const b = await users.create({ username: 'cold-two', name: '乙', role: 'member' });
      const service = new HomeWidgetService(db, root);
      const owner = { userId: a.user_id, tenantId: 'default' };
      const display = { width: 1104, dark: true };
      const card = {
        ...sample,
        plans: [],
        run: '',
        render: 'return {props:{kcal:data.kcal}}',
        ui: `return \`<output>\${props.kcal}-\${width}-\${dark}</output>\``,
      };
      const hidden = { ...card, name: '未摆放', id: 'w-' + 'b'.repeat(32) };
      await service.save(owner, { ...home, widgets: [card, hidden] });
      const snapshot = await service.load(owner, true, display);
      expect(snapshot).toMatchObject({
        initialFrames: { [card.id]: '<output>20-512-true</output>' },
      });
      expect(snapshot).not.toHaveProperty('initialFrames.' + hidden.id);
      expect(await service.load(owner, true, { width: 340, dark: false })).toMatchObject({
        initialFrames: { [card.id]: '<output>20-306-false</output>' },
      });
      expect(await service.load(owner)).not.toHaveProperty('initialFrames');
      expect(await service.load({ ...owner, userId: b.user_id }, true, display)).not.toHaveProperty(
        'initialFrames'
      );
    }
  );
  it('retains counter output and reports unsupported tags before claiming a successful preview', async () => {
    const box = { width: 480, height: 200 };
    const counter = `return {html:\`<output>\${event==="inc"?1:0}</output><button data-action="inc">+1</button>\`}`;
    await expect(checkScene(counter, {}, box, true, 'inc')).resolves.toEqual({
      controls: ['inc'],
      html: '<output>1</output><button data-action="inc">+1</button>',
    });
    await expect(
      checkScene('return "<widget-result>42</widget-result>"', {}, box, false)
    ).rejects.toThrow('widget-result');
    await expect(checkScene('return "<iframe></iframe>"', {}, box, true)).rejects.toThrow(
      '独立 HTML'
    );
  });
  it('runs scripts without native handles and bounds untrusted execution', async () => {
    const source =
      'return {text:[typeof require,typeof process,typeof fetch,typeof window].join(",")}';
    expect((await renderCard({ ...sample, render: source }, {})).text).toBe(
      'undefined,undefined,undefined,undefined'
    );
    await expect(runAction({ ...sample, run: 'while(true){}' }, null, 'sync')).rejects.toThrow();
    expect(await runAction(sample, { kcal: 12 }, 'sync')).toEqual({ kcal: 13 });
    await expect(renderCard({ ...sample, run: 'let =' }, null)).rejects.toThrow();
    await expect(
      renderCard({ ...sample, render: 'return {html:"<script>"}' }, null)
    ).rejects.toThrow();
  });
  dbTest(
    'rejects truncated scheduled and trial inputs without replacing the last good data',
    async ({ db }) => {
      const dir = await folder();
      const user = await new UsersRepository(db).create({
        username: 'coverage-owner',
        role: 'member',
        name: '甲',
      });
      const owner = { tenantId: 'default', userId: user.user_id };
      const service = new HomeWidgetService(createTenantScopedDatabaseProxy(db), dir);
      const source = { kind: 'account' as const, from: 'files' as const, timezone: 'UTC' };
      const plan = { ...sample.plans[0], source, prompt: undefined };
      const card = { ...sample, plans: [plan], run: 'return {kcal:response.rows.length}' };
      const root = join(dir, 'user-' + user.user_id, 'data');
      await mkdir(root, { recursive: true });
      await Promise.all(
        Array.from({ length: 81 }, (_, i) => writeFile(join(root, i + '.csv'), 'test'))
      );
      expect((await service.inspect(owner, source)).partial).toBe(true);
      await expect(service.stageResult(owner, card, { key: plan.key })).rejects.toThrow('未能读完');
      await service.save(owner, draft.parse({ ...home, imports: {}, widgets: [card] }));
      const files = new WidgetFiles(owner, dir);
      const last = await files.data(card.dataset);
      const repo = new ScheduleRepository(db);
      const task = async () => (await repo.findAll({ created_by: user.user_id }))[0];
      expect(await service.execute(owner, await task(), Date.now(), true)).toBe(false);
      expect(await files.data(card.dataset)).toEqual(last);
      expect((await task()).agentic_tool_config.widget?.lastInput).toBeUndefined();
    }
  );

  dbTest(
    'rolls back a pending save and replays a partially installed commit exactly once',
    async ({ db }) => {
      const dir = await folder();
      const user = await new UsersRepository(db).create({
        username: 'commit-qa',
        role: 'member',
        name: '甲',
      });
      const owner = { tenantId: 'default', userId: user.user_id };
      const scoped = createTenantScopedDatabaseProxy(db);
      const service = new HomeWidgetService(scoped, dir);
      const state = new WidgetFiles(owner, dir);
      const jobs = () => new ScheduleRepository(db).findAll({ created_by: owner.userId });
      const marker = () =>
        new AppVariableRepository(db).getPlain('home-widget-commit-v1', state.ownerKey);
      await expect(
        runWithTenantDatabaseTransaction(scoped, owner.tenantId, async () => {
          await service.save(owner, home);
          expect(await state.index()).toBeNull();
          throw Error('interrupt before commit');
        })
      ).rejects.toThrow('interrupt before commit');
      expect(await state.index()).toBeNull();
      expect(await marker()).toBeNull();
      expect(await jobs()).toHaveLength(0);
      const writes = WidgetFiles.prototype as unknown as {
        replace: (path: string, value: string | null) => Promise<void>;
      };
      const real = writes.replace;
      let called = 0;
      let installed = '';
      const crash = vi.spyOn(writes, 'replace').mockImplementation(async function (
        this: WidgetFiles,
        path,
        value
      ) {
        if (++called === 2) throw Error('interrupted after rename');
        installed = path;
        return real.call(this, path, value);
      });
      try {
        await expect(service.save(owner, home)).rejects.toThrow('interrupted after rename');
      } finally {
        crash.mockRestore();
      }
      expect(await marker()).toBeTruthy();
      expect(await jobs()).toHaveLength(1);
      expect(await state.index()).toBeNull();
      const restarted = new HomeWidgetService(scoped, dir);
      const other = await new UsersRepository(db).create({
        username: 'commit-other',
        role: 'member',
        name: '乙',
      });
      const pending = await marker();
      expect((await restarted.load({ ...owner, userId: other.user_id })).widgets).toHaveLength(0);
      expect(await marker()).toBe(pending);
      const original = await readFile(installed);
      await writeFile(installed, 'external edit');
      await expect(restarted.load(owner)).rejects.toThrow('外部修改');
      expect(await readFile(installed, 'utf8')).toBe('external edit');
      expect(await marker()).toBe(pending);
      await writeFile(installed, original);
      const desktop = await restarted.load(owner);
      expect(desktop.widgets[0].view?.value).toBe(20);
      expect(await state.data(sample.dataset)).toEqual({ kcal: 20 });
      expect(await marker()).toBeNull();
      expect((await restarted.load(owner)).revision).toBe(desktop.revision);
      expect(await jobs()).toHaveLength(1);
    }
  );

  dbTest(
    'waits for an in-flight file publication before reading the same desktop',
    async ({ db }) => {
      const dir = await folder();
      const user = await new UsersRepository(db).create({
        username: 'read-while-saving',
        role: 'member',
        name: '甲',
      });
      const scoped = createTenantScopedDatabaseProxy(db);
      const owner = { tenantId: 'default', userId: user.user_id };
      const service = new HomeWidgetService(scoped, dir);
      const writes = WidgetFiles.prototype as unknown as {
        replace: (path: string, value: string | null) => Promise<void>;
      };
      const real = writes.replace;
      let notify!: () => void;
      let release!: () => void;
      const writing = new Promise<void>((resolve) => {
        notify = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const block = vi.spyOn(writes, 'replace').mockImplementationOnce(async function (
        this: WidgetFiles,
        path,
        value
      ) {
        await real.call(this, path, value);
        notify();
        await gate;
      });
      const save = service.save(owner, home);
      try {
        await Promise.race([
          writing,
          save.then(() => {
            throw Error('expected a file write');
          }),
        ]);
        const ready = vi.spyOn(service, 'ensureReady');
        const reading = service.load(owner);
        await Promise.resolve();
        expect(ready).not.toHaveBeenCalled();
        release();
        const [saved, loaded] = await Promise.all([save, reading]);
        expect(loaded.revision).toBe(saved.revision);
        expect(loaded.widgets[0].view?.value).toBe(20);
      } finally {
        release();
        block.mockRestore();
      }
    }
  );

  it('refuses linked directories and files under another user', async () => {
    const dir = await folder();
    const owner = { tenantId: 'default', userId: 'one' };
    const files = new WidgetFiles(owner, dir);
    await mkdir(join(dir, 'user-one'));
    await mkdir(join(dir, 'user-two'));
    await writeFile(join(dir, 'user-two', 'personal.json'), '{}');
    await mkdir(join(dir, 'user-one', 'widgets'));
    await link(
      join(dir, 'user-two', 'personal.json'),
      join(dir, 'user-one', 'widgets', 'desktop.json')
    );
    await expect(files.index()).rejects.toThrow('路径');
    await symlink(join(dir, 'user-two'), join(dir, 'user-one', 'data'), 'junction');
    await expect(files.data('personal')).rejects.toThrow('路径');
    await expect(files.putData('personal', { value: 'a' })).rejects.toThrow('路径');
    expect(await readFile(join(dir, 'user-two', 'personal.json'), 'utf8')).toBe('{}');
  });
  dbTest(
    'persists chat changes only on save, preserving previous values and rejecting stale writes',
    async ({ db }) => {
      const dir = await folder();
      const user = await new UsersRepository(db).create({
        username: 'widget-entries',
        name: '临时',
        role: 'member',
      });
      const owner = { tenantId: 'default', userId: user.user_id };
      const service = new HomeWidgetService(createTenantScopedDatabaseProxy(db), dir);
      const files = new WidgetFiles(owner, dir);
      const first = await service.save(owner, home);
      const edit = await service.editData(owner, sample, 'return {kcal:data.kcal+15};');
      const next = await service.editData(owner, sample, 'return {kcal:data.kcal+2};', edit);
      expect(await files.data(sample.dataset)).toEqual({ kcal: 20 });
      expect(next.data).toEqual({ kcal: 37 });
      const draft = {
        ...home,
        revision: first.revision,
        imports: { [sample.dataset]: next.data },
        importBases: { [sample.dataset]: next.base },
      };
      const saved = await service.save(owner, draft);
      expect(saved.widgets[0].view?.value).toBe(37);
      expect(await files.data(sample.dataset)).toEqual({ kcal: 37 });
      await expect(service.save(owner, { ...draft, revision: saved.revision })).rejects.toThrow(
        '重新加载'
      );
      await expect(service.editData(owner, sample, 'return {kcal:99};', edit)).rejects.toThrow(
        '重新加载'
      );
      expect(await files.data(sample.dataset)).toEqual({ kcal: 37 });
    }
  );
  it('rejects forged targets through normal schedule writes', async () => {
    const validate = validateScheduleConfig();
    await expect(
      validate({
        method: 'create',
        data: { timezone_mode: 'utc', agentic_tool_config: { widget: { id: sample.id } } },
      } as never)
    ).rejects.toThrow('主页');
    const params = { schedule: { agentic_tool_config: { widget: { hidden: true } } } };
    for (const data of [
      { enabled: true },
      { agentic_tool_config: { agentic_tool: 'codex' } },
      { prompt: 'switch' },
    ]) {
      await expect(validate({ method: 'patch', params, data } as never)).rejects.toThrow();
    }
  });
  dbTest(
    'detects changes behind the cursor, rolls back racing results and only sends new messages on append',
    async ({ db }) => {
      const user = await new UsersRepository(db).create({
        username: 'revision-trial',
        role: 'member',
        name: '甲',
      });
      const owner = { tenantId: 'default', userId: user.user_id };
      const scoped = createTenantScopedDatabaseProxy(db);
      const thread = await new SessionRepository(db).create({ created_by: owner.userId });
      const normal = thread.session_id;
      const now = Date.now();
      const row = (i: number, content: string, offset: number) => ({
        session_id: normal,
        message_id: 'bbbbbbbb-abcd-4123-9123-' + i.toString().padStart(12, '0'),
        created_at: new Date(now + offset),
        timestamp: new Date(now + offset),
        index: i,
        role: 'user' as const,
        type: 'user' as const,
        data: { content },
      });
      const first = row(0, 'a', -2000);
      await insert(db, messageRows)
        .values([first, row(1, 'b', -1000)])
        .run();
      const predicate = eq(messageRows.message_id, first.message_id);
      const replace = async (text: string) =>
        update(db, messageRows)
          .set({ data: { content: text } })
          .where(predicate)
          .run();
      const versions = () =>
        runWithTenantDatabaseScope(scoped, owner.tenantId, (tx) =>
          sessionVersions(tx, owner, [normal])
        );
      const original = await versions();
      const input = {
        owner,
        db: scoped,
        source: { kind: 'account' as const, from: 'chats' as const, timezone: 'UTC' },
        now,
        signature: 'test',
        data: '',
        apply: async (prior: unknown, batch?: { initial: boolean; rows: unknown[] }) =>
          (batch?.initial ? '' : String(prior)) +
          batch?.rows.map((r) => (r as { text: string }).text).join(''),
      };
      const a = await scanChats(input);
      expect(a.result).toBe('ab');
      expect(a.progress.stamp).toMatch(/^[0-9a-f]{64}$/);
      const resume = (scan: typeof a) => ({ ...input, data: scan.result, saved: scan.progress });
      await replace('a');
      expect(await versions()).toEqual(original);
      const cached = await scanChats(resume(a));
      expect(cached).toMatchObject({ batches: 0, processed: 0, reset: false, result: 'ab' });
      const legacy = { ...a.progress, stamp: undefined };
      expect(await scanChats({ ...resume(a), saved: legacy })).toEqual(cached);
      await expect(
        runWithTenantDatabaseTransaction(scoped, owner.tenantId, async (tx) => {
          await update(tx, messageRows)
            .set({ data: { content: 'rollback' } })
            .where(predicate)
            .run();
          expect(await sessionVersions(tx, owner, [normal])).not.toEqual(original);
          throw new Error('rollback');
        })
      ).rejects.toThrow('rollback');
      expect(await versions()).toEqual(original);
      await replace('A');
      expect(await versions()).not.toEqual(original);
      const analyze = vi.fn(async () => ({ count: 1 }));
      await expect(scanChats({ ...resume(a), analyze })).rejects.toThrow('重新整理');
      expect(analyze).not.toHaveBeenCalled();
      const b = await scanChats(resume(a));
      expect(b).toMatchObject({ result: 'Ab', reset: true });
      await insert(db, messageRows)
        .values(row(2, 'c', -500))
        .run();
      const c = await scanChats(resume(b));
      expect(c).toMatchObject({ result: 'Abc', reset: false, processed: 1 });
      await deleteFrom(db, messageRows).where(predicate).run();
      const d = await scanChats(resume(c));
      expect(d).toMatchObject({ result: 'bc', reset: true });
      await insert(db, messageRows).values(first).run();
      await expect(
        scanChats({
          ...resume(d),
          apply: async () => {
            await replace('z');
            return 'stale';
          },
        })
      ).rejects.toThrow('扫描期间');
      const last = await scanChats(resume(d));
      expect(last.result).toBe('zbc');
      expect(last.result).toBe((await scanChats(input)).result);
      // A change in the second metadata page must not be skipped by either consumer.
      for (let i = 3; i < 1043; i += 40)
        await insert(db, messageRows)
          .values(Array.from({ length: 40 }, (_, j) => row(i + j, 'x', -10)))
          .run();
      const extended = await scanChats(resume(last));
      expect(extended.result).toBe('zbc' + 'x'.repeat(1040));
      const replay = await scanChats(resume(extended));
      expect(replay).toEqual(
        await scanChats({ ...resume(extended), saved: { ...extended.progress, stamp: undefined } })
      );
      expect(replay.processed).toBe(0);
      const largeVersion = await versions();
      await update(db, messageRows)
        .set({ data: { content: 'y' } })
        .where(eq(messageRows.message_id, row(1042, '', 0).message_id))
        .run();
      expect(await versions()).not.toEqual(largeVersion);
      await expect(scanChats({ ...resume(extended), analyze })).rejects.toThrow('重新整理');
      expect(analyze).not.toHaveBeenCalled();
      await update(db, sessions)
        .set({ archived: true })
        .where(eq(sessions.session_id, normal))
        .run();
      const filtered = { ...input, source: { ...input.source, archived: true } };
      const archived = await scanChats(filtered);
      await update(db, sessions)
        .set({ archived: false })
        .where(eq(sessions.session_id, normal))
        .run();
      expect(await scanChats({ ...resume(archived), source: filtered.source })).toMatchObject({
        result: '',
        reset: true,
      });
    }
  );
  dbTest(
    'invalidates the fast check for clock boundaries, task attribution and session moves',
    async ({ db }) => {
      const users = new UsersRepository(db);
      const user = await users.create({ username: 'change-owner', role: 'member', name: '甲' });
      const other = await users.create({ username: 'change-other', role: 'member', name: '乙' });
      const owner = { tenantId: 'default', userId: user.user_id };
      const scoped = createTenantScopedDatabaseProxy(db);
      const repo = new SessionRepository(db);
      const a = await repo.create({ created_by: owner.userId });
      const b = await repo.create({ created_by: other.user_id });
      const task = await new TaskRepository(db).create({
        created_by: owner.userId,
        session_id: a.session_id,
      });
      const now = Date.parse('2026-01-01T12:00:00Z');
      const source = { kind: 'account' as const, from: 'chats' as const, timezone: 'UTC', days: 1 };
      const input = {
        owner,
        db: scoped,
        source,
        now,
        signature: 'clock',
        data: '',
        apply: async (prior: unknown, batch?: { initial: boolean; rows: unknown[] }) =>
          (batch?.initial ? '' : String(prior)) +
          batch?.rows.map((r) => (r as { text: string }).text).join(''),
      };
      const first = await scanChats(input);
      const next = (scan: typeof first, at = now) =>
        scanChats({ ...input, data: scan.result, saved: scan.progress, now: at });
      const base = {
        session_id: a.session_id,
        index: 0,
        role: 'user' as const,
        type: 'user' as const,
        created_at: new Date(now),
        timestamp: new Date(now),
      };
      const id = 'bbbbbbbb-abcd-4123-9123-000000000001';
      await insert(db, messageRows)
        .values([
          {
            ...base,
            message_id: id,
            task_id: task.task_id,
            timestamp: new Date(now + 100),
            data: { content: 'A' },
          },
          {
            ...base,
            message_id: 'bbbbbbbb-abcd-4123-9123-000000000002',
            index: 1,
            created_at: new Date(now + 200),
            data: { content: 'B' },
          },
        ])
        .run();
      const early = await next(first);
      expect(early.progress.stamp).toBeUndefined();
      expect(early.result).toBe('');
      const mid = await next(early, now + 100);
      expect(mid.result).toBe('A');
      expect(mid.progress.stamp).toBeUndefined();
      const both = await next(mid, now + 200);
      expect(both.progress.stamp).toBeTruthy();
      expect(both.result).toBe('AB');
      expect((await next(both, now + 300)).processed).toBe(0);
      const where = eq(taskRows.task_id, task.task_id);
      await update(db, taskRows).set({ created_by: other.user_id }).where(where).run();
      const hidden = await next(both, now + 300);
      expect(hidden).toMatchObject({ result: 'B', reset: true });
      await update(db, taskRows).set({ created_by: owner.userId }).where(where).run();
      const restored = await next(hidden, now + 300);
      expect(restored.result).toBe('AB');
      await update(db, taskRows)
        .set({ data: { metadata: { system_authored: true } } })
        .where(where)
        .run();
      const automated = await next(restored, now + 300);
      expect(automated.result).toBe('B');
      await update(db, messageRows)
        .set({ session_id: b.session_id })
        .where(eq(messageRows.index, 1))
        .run();
      const moved = await next(automated, now + 300);
      expect(moved.result).toBe('');
      const forOther = await scanChats({
        ...input,
        owner: { ...owner, userId: other.user_id },
        now: now + 300,
      });
      expect(forOther.result).toBe('B');
      expect((await next(both, now + 86400000)).result).toBe('');
    }
  );
  dbTest(
    'folds all pages and commits per-plan progress only after every batch succeeds',
    async ({ db }) => {
      const dir = await folder();
      const user = await new UsersRepository(db).create({
        username: 'scan-owner',
        role: 'member',
        name: '甲',
      });
      const owner = { tenantId: 'default', userId: user.user_id };
      const scoped = createTenantScopedDatabaseProxy(db);
      const threads = new SessionRepository(db);
      const normal = await threads.create({ created_by: user.user_id });
      const old = await threads.create({ created_by: user.user_id, archived: true });
      const ignored = await threads.create({ created_by: user.user_id, is_scheduled: true });
      const created = new Date(Date.now() - 50000);
      const row = (i: number, content: string, stamp = created, at = created) => ({
        session_id: i % 2 ? normal.session_id : old.session_id,
        message_id: 'aaaaaaaa-abcd-4123-9123-' + i.toString().padStart(12, '0'),
        created_at: stamp,
        timestamp: at,
        index: i,
        role: 'user' as const,
        type: 'user' as const,
        data: { content },
      });
      const add = (rows: ReturnType<typeof row>[]) => insert(db, messageRows).values(rows).run();
      for (let i = 1; i <= 600; i += 60)
        await add(
          Array.from({ length: 60 }, (_, j) => row(i + j, '内容' + (i + j) + '日'.repeat(200)))
        );
      await add([{ ...row(601, '定时的会话'), session_id: ignored.session_id }]);
      const source = {
        kind: 'account' as const,
        from: 'chats' as const,
        timezone: 'Asia/Shanghai',
      };
      const plan = { ...sample.plans[0], source, prompt: '累计消息数' };
      const card = { ...sample, plans: [plan], run: 'return {kcal: JSON.parse(reply).count*2}' };
      const seen: string[] = [];
      let fail = true;
      const model = vi.fn(async (...args: unknown[]) => {
        const input = args[3] as {
          previous: { count: number } | null;
          source: { rows: { id: string }[] };
        };
        (args[4] as (u: unknown) => void)({ model: 'demo', inputTokens: 10, outputTokens: 2 });
        if (input.previous && fail) return '{"partial":true}';
        seen.push(...input.source.rows.map((row) => row.id));
        return JSON.stringify({ count: (input.previous?.count ?? 0) + input.source.rows.length });
      });
      const service = new HomeWidgetService(scoped, dir, model);
      const details = await service.inspect(owner, source);
      expect(details).toMatchObject({ count: 600, partial: false, sampled: true });
      expect(details.modelEstimate!.sourceBytes).toBeGreaterThan(224 * 1024);
      const save = async (w: typeof sample) =>
        service.save(
          owner,
          draft.parse({
            ...home,
            revision: (await service.load(owner)).revision,
            imports: {},
            widgets: [w],
          })
        );
      await expect(
        save({ ...card, plans: [{ ...plan, source: { ...source, terms: ['私设'] } }] })
      ).rejects.toThrow('关键词预筛');
      await save(card);
      const schedules = new ScheduleRepository(db);
      const task = async () => (await schedules.findAll({ created_by: user.user_id }))[0];
      let t = Date.now();
      const tick = async () =>
        new HomeWidgetService(scoped, dir, model).execute(owner, await task(), ++t, true);
      const data = () => new WidgetFiles(owner, dir).data(card.dataset);
      expect(await tick()).toBe(false);
      expect(await data()).toBeNull();
      expect((await task()).agentic_tool_config.widget?.lastInput).toBeUndefined();
      fail = false;
      seen.length = 0;
      model.mockClear();
      expect(await tick()).toBe(true);
      expect(new Set(seen).size).toBe(600);
      expect(seen).toHaveLength(600);
      expect(await data()).toEqual({ kcal: 1200 });
      expect((await task()).agentic_tool_config.widget?.runs[0].usage?.inputTokens).toBe(
        10 * model.mock.calls.length
      );
      expect(JSON.stringify(await task())).not.toContain('内容');
      expect(JSON.stringify(await service.load(owner))).not.toContain('内容');
      await save({ ...card, name: '改名', plans: [{ ...plan, cron: '*/5 * * * *' }] });
      model.mockClear();
      expect(await tick()).toBe(true);
      expect(model).not.toHaveBeenCalled();
      // Lower UUID in the same millisecond and a newly imported older message.
      await add([row(0, '没有命中任何词'), row(602, '补录', new Date(), new Date('2020-03-01'))]);
      expect(await tick()).toBe(true);
      expect(model).toHaveBeenCalledTimes(1);
      expect(model.mock.calls[0][3]).toMatchObject({
        previous: { count: 600 },
        source: { initial: false, rows: [{ text: '没有命中任何词' }, { text: '补录' }] },
      });
      expect(await data()).toEqual({ kcal: 1204 });
      await update(db, messageRows)
        .set({ data: { content: '更正' } })
        .where(eq(messageRows.message_id, row(1, '').message_id))
        .run();
      expect(await tick()).toBe(false);
      const pending = (await service.load(owner)).widgets[0];
      expect(pending.view).toBeUndefined();
      expect(pending.rebuild?.count).toBe(602);
      expect(await tick()).toBe(false);
      expect(model).toHaveBeenCalledTimes(1);
      await expect(service.confirmRebuild(owner, card.id, plan.key, 'stale')).rejects.toThrow();
      const confirm = () =>
        service.confirmRebuild(owner, card.id, plan.key, pending.rebuild!.token);
      await confirm();
      await expect(confirm()).rejects.toThrow();
      expect((await task()).agentic_tool_config.widget?.lastInput).toBeUndefined();
      expect(await tick()).toBe(true);
      expect(model.mock.calls[1][3]).toMatchObject({ previous: null, source: { initial: true } });
      expect(await data()).toEqual({ kcal: 1204 });
      model.mockClear();
      const count = {
        ...card,
        run: 'return {kcal:(response.initial?0:data.kcal)+response.rows.length}',
        plans: [{ ...plan, prompt: undefined }],
      };
      expect((await service.stageResult(owner, count, { key: plan.key })).data).toEqual({
        kcal: 602,
      });
      await save(count);
      expect(await tick()).toBe(true);
      expect(await data()).toEqual({ kcal: 602 });
      await add([row(603, '多一条', new Date())]);
      expect(await tick()).toBe(true);
      expect(await data()).toEqual({ kcal: 603 });
      expect(model).not.toHaveBeenCalled();
    },
    30000
  );
  dbTest(
    'serializes two due widgets for one user, then skips both when unchanged',
    async ({ db }) => {
      const dir = await folder();
      const user = await new UsersRepository(db).create({
        username: 'twoscans',
        role: 'member',
        name: '甲',
      });
      const owner = { tenantId: 'default', userId: user.user_id };
      const scoped = createTenantScopedDatabaseProxy(db);
      const sender = await new SessionRepository(db).create({ created_by: user.user_id });
      await new MessagesRepository(db).create({
        session_id: sender.session_id,
        index: 0,
        role: 'user',
        type: 'user',
        content: '完成了',
        timestamp: new Date().toISOString(),
        content_preview: '',
      });
      const plan = {
        ...sample.plans[0],
        source: { kind: 'account' as const, from: 'chats' as const, timezone: 'UTC' },
        prompt: '分析',
      };
      const first = { ...sample, plans: [plan], run: '' };
      const second = { ...first, id: 'w-' + 'b'.repeat(32), name: '另一张', dataset: '另一组' };
      let active = 0;
      let peak = 0;
      const model = vi.fn(async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 120));
        active--;
        return '{"kcal":7}';
      });
      const service = new HomeWidgetService(scoped, dir, model);
      await service.save(
        owner,
        draft.parse({
          ...home,
          imports: {},
          widgets: [first, second],
          tiles: [...home.tiles, { id: second.id, width: 6 }],
        })
      );
      const repo = new ScheduleRepository(db);
      const jobs = await repo.findAll({ created_by: user.user_id });
      const tick = () =>
        Promise.all(
          jobs.map((s) =>
            new HomeWidgetService(scoped, dir, model).execute(owner, s, Date.now(), true)
          )
        );
      expect(await tick()).toEqual([true, true]);
      expect(peak).toBe(1);
      expect(await tick()).toEqual([true, true]);
      expect(model).toHaveBeenCalledTimes(2);
    }
  );
  dbTest(
    'uses local day boundaries and folds oversize Unicode messages without losing their tail',
    async ({ db }) => {
      const user = await new UsersRepository(db).create({
        username: 'scan-time',
        role: 'member',
        name: '乙',
      });
      const owner = { tenantId: 'default', userId: user.user_id };
      const session = await new SessionRepository(db).create({ created_by: user.user_id });
      const day = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
      const now = Date.parse(day + 'T15:59:59Z');
      const payload = '甲😀'.repeat(40000) + '结尾';
      await new MessagesRepository(db).create({
        session_id: session.session_id,
        index: 0,
        role: 'user',
        type: 'user',
        content: payload,
        timestamp: new Date(now).toISOString(),
        content_preview: '',
      });
      const input = {
        db: createTenantScopedDatabaseProxy(db),
        owner,
        now,
        source: {
          kind: 'account' as const,
          from: 'chats' as const,
          timezone: 'Asia/Shanghai',
          days: 1,
        },
        signature: 'daily',
        data: null,
        apply: async (prior: unknown, batch?: { initial: boolean; rows: unknown[] }) =>
          (batch?.initial ? '' : String(prior)) +
          batch?.rows.map((r) => (r as { text: string }).text).join(''),
      };
      const a = await scanChats(input);
      expect(a.processed).toBe(1);
      expect(a.batches).toBeGreaterThan(1);
      expect(a.result === payload).toBe(true);
      const next = await scanChats({
        ...input,
        saved: a.progress,
        data: a.result,
        now: now + 2000,
      });
      expect(next.result).toBe('');
      expect(next.processed).toBe(0);
      expect(next.reset).toBe(true);
      expect(
        (await scanChats({ ...input, saved: next.progress, data: next.result, now: now + 4000 }))
          .batches
      ).toBe(0);
    }
  );
  dbTest(
    'runs owner queries on the registered cadence with or without a model and preserves good results',
    async ({ db }) => {
      const dir = await folder();
      const users = new UsersRepository(db);
      const a = await users.create({ username: 'ownerjob', role: 'member', name: '甲' });
      const other = await users.create({ username: 'anotherjob', role: 'member', name: '乙' });
      const owner = { tenantId: 'default', userId: a.user_id };
      const personal = new SessionRepository(db);
      const sender = await personal.create({ created_by: a.user_id });
      const foreign = await personal.create({ created_by: other.user_id });
      const messages = new MessagesRepository(db);
      const put = (session_id: typeof sender.session_id, index: number, content: string) =>
        messages.create({
          session_id,
          index,
          content: [{ type: 'text', text: content }],
          role: 'user',
          type: 'user',
          content_preview: '',
          timestamp: new Date().toISOString(),
        });
      await put(sender.session_id, 0, '已锻炼');
      await put(foreign.session_id, 0, '无权读取');
      const model = vi.fn(async (...args: unknown[]) => {
        (args[4] as (u: unknown) => void)({
          model: 'demo',
          inputTokens: 100,
          outputTokens: 8,
          costUsd: 0.01,
        });
        return '{"kcal":72,"_summary":"已排除重复记录"}';
      });
      const agent = vi.fn(async () => '{"kcal":95}');
      const service = new HomeWidgetService(
        createTenantScopedDatabaseProxy(db),
        dir,
        model,
        undefined,
        undefined,
        agent
      );
      const repo = new ScheduleRepository(db);
      const source = {
        kind: 'account' as const,
        from: 'chats' as const,
        days: 1,
        timezone: 'Asia/Shanghai',
        role: 'user' as const,
      };
      const plan = { ...sample.plans[0], cron: '*/10 * * * *', source };
      const card = { ...sample, plans: [plan], run: 'return {kcal:response.rows.length}' };
      const save = async (w: typeof sample) =>
        service.save(
          owner,
          draft.parse({
            ...home,
            revision: (await service.load(owner)).revision,
            imports: {},
            widgets: [w],
          })
        );
      const task = async () => {
        const rows = await repo.findAll({ created_by: a.user_id });
        expect(rows).toHaveLength(1);
        return rows[0];
      };
      expect((await service.stageResult(owner, card, { key: plan.key })).data).toEqual({ kcal: 1 });
      expect(await repo.findAll({ created_by: a.user_id })).toHaveLength(0);
      await save(card);
      const first = await task();
      expect(first).toMatchObject({
        cron_expression: plan.cron,
        agentic_tool_config: { widget: { widgetName: sample.name, id: sample.id } },
      });
      let at = Date.now();
      const tick = async () => {
        await repo.update(first.schedule_id, { next_run_at: Date.now() - 1 });
        return service.execute(owner, await task(), ++at);
      };
      await put(sender.session_id, 1, '已完成');
      expect(await tick()).toBe(true);
      expect(model).not.toHaveBeenCalled();
      const value = async () => (await service.load(owner)).widgets[0].view?.value;
      expect(await value()).toBe(2);
      const analyzed = {
        ...sample,
        run: 'return JSON.parse(reply)',
        plans: [{ ...plan, prompt: '分析' }],
      };
      expect(
        (await service.stageResult(owner, analyzed, { key: plan.key, reply: '{"kcal":65}' })).data
      ).toEqual({ kcal: 65 });
      expect(await value()).toBe(2);
      await save(analyzed);
      expect(await tick()).toBe(true);
      expect(await value()).toBe(72);
      expect((await task()).agentic_tool_config.widget?.runs[0]).toMatchObject({
        summary: '已排除重复记录',
        output: '{"kcal":72}',
        usage: { inputTokens: 100, outputTokens: 8, costUsd: 0.01 },
      });
      expect(JSON.stringify(model.mock.calls[0][3])).toContain('已锻炼');
      expect(JSON.stringify(model.mock.calls[0][3])).not.toContain('无权读取');
      expect(await tick()).toBe(true);
      expect(model).toHaveBeenCalledTimes(1);
      expect((await task()).agentic_tool_config.widget?.runs[0].state).toBe('skipped');
      await put(sender.session_id, 2, '新训练');
      model.mockResolvedValueOnce('错误格式');
      expect(await tick()).toBe(false);
      expect(model).toHaveBeenCalledTimes(2);
      // An unsuccessful batch must not move the last successful cursor.
      const changed = JSON.stringify(model.mock.calls[1][3]);
      expect(changed).toContain('新训练');
      expect(changed).not.toContain('已锻炼');
      expect(model.mock.calls[1][3]).toMatchObject({
        previous: { kcal: 72 },
        source: { initial: false },
      });
      expect(changed).not.toContain('无权读取');
      expect(await value()).toBe(72);
      expect(await tick()).toBe(true);
      expect(model.mock.calls[2][3]).toEqual(model.mock.calls[1][3]);
      expect(await tick()).toBe(true);
      expect(model).toHaveBeenCalledTimes(3);
      const general = {
        ...sample,
        run: '',
        plans: [{ ...sample.plans[0], agent: true, prompt: '分析文件' }],
      };
      await save(general);
      expect(await tick()).toBe(true);
      expect(agent).toHaveBeenCalledTimes(1);
      expect(await value()).toBe(95);
      await repo.update(first.schedule_id, {
        agentic_tool_config: {
          ...first.agentic_tool_config,
          widget: {
            ...(await task()).agentic_tool_config.widget!,
            runs: Array.from({ length: 20 }, (_, i) => ({ at: 100 - i, state: 'done' as const })),
          },
        },
      });
      expect(await tick()).toBe(true);
      const last = await task();
      expect(last.retention).toBe(10);
      expect(last.agentic_tool_config.widget?.runs).toHaveLength(10);
      expect(last.agentic_tool_config.widget?.runs[9].at).toBe(92);
      expect((await task()).schedule_id).toBe(first.schedule_id);
      expect(
        widget.safeParse({ ...card, plans: [{ ...plan, agent: true, prompt: 'ok' }] }).success
      ).toBe(false);
      expect(
        widget.safeParse({
          ...card,
          plans: [{ ...plan, source: { ...source, userId: other.user_id } }],
        }).success
      ).toBe(false);
    }
  );
  dbTest(
    'binds credentials to one action and endpoint, drops late responses before billing or writing',
    async ({ db }) => {
      vi.stubEnv('DISCO_MASTER_SECRET', 'test-key-for-disposable-credentials');
      try {
        const dir = await folder();
        const user = await new UsersRepository(db).create({
          username: 'late',
          name: '临时',
          role: 'member',
        });
        const owner = { userId: user.user_id, tenantId: 'default' };
        let resolveRequest!: (value: unknown) => void;
        let notify!: () => void;
        const fetching = new Promise<void>((done) => {
          notify = done;
        });
        const io = vi.fn(async () => {
          notify();
          return new Promise<unknown>((done) => {
            resolveRequest = done;
          });
        });
        const model = vi.fn(async () => 'should not run');
        const api = { url: 'https://sports.example.org/kcal', method: 'GET' as const };
        const plan = { ...sample.plans[0], request: api, prompt: '统计' };
        const definition = { ...sample, run: 'return response;', plans: [plan] };
        const service = new HomeWidgetService(createTenantScopedDatabaseProxy(db), dir, model, io);
        const repo = new ScheduleRepository(db);
        const token = 'sample-bearer-value';
        const saved = await service.save(owner, {
          ...home,
          widgets: [definition],
          credentials: { [sample.id + ':sync']: token },
        });
        expect(JSON.stringify(saved)).not.toContain(token);
        expect(
          await readFile(
            join(dir, 'user-' + owner.userId, 'widgets', sample.name, 'widget.json'),
            'utf8'
          )
        ).not.toContain(token);
        const [task] = await repo.findAll({ created_by: user.user_id });
        const at = Date.now();
        const running = service.execute(owner, task, at, true);
        await fetching;
        expect(io).toHaveBeenCalledWith(api, token);
        const updated = await service.save(owner, {
          ...home,
          revision: saved.revision,
          imports: { 个人运动: { kcal: 88 } },
          widgets: [
            {
              ...definition,
              plans: [{ ...plan, request: { ...api, url: 'https://other.example.org/endpoint' } }],
            },
          ],
        });
        expect(updated.widgets[0].authorized).toEqual([]);
        resolveRequest({ kcal: 999 });
        expect(await running).toBe(false);
        expect(model).not.toHaveBeenCalled();
        expect((await service.load(owner)).widgets[0].view?.value).toBe(88);
        expect(
          (await repo.findById(task.schedule_id))?.agentic_tool_config.widget?.runs[0]?.state
        ).toBe('failed');
        const wrongTenant = new WidgetFiles({ ...owner, tenantId: 'another' }, dir);
        await expect(wrongTenant.index()).rejects.toThrow('路径');
        await expect(wrongTenant.data(sample.dataset)).rejects.toThrow();
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );
  dbTest('dispatches a real scheduler tick without starting a conversation', async ({ db }) => {
    const dir = await folder();
    const user = await new UsersRepository(db).create({
      username: 'ticker',
      name: '本地测试',
      role: 'member',
    });
    const scoped = createTenantScopedDatabaseProxy(db);
    const owner = { tenantId: 'default', userId: user.user_id };
    const service = new HomeWidgetService(scoped, dir);
    await service.save(owner, {
      ...home,
      widgets: [{ ...sample, plans: [{ ...sample.plans[0], cron: '* * * * *' }] }],
    });
    const repo = new ScheduleRepository(db);
    const [plan] = await repo.findAll({ created_by: user.user_id });
    const app = { get: () => ({ instanceId: 'test', bootId: 'one' }), service: vi.fn() };
    const scheduler = new SchedulerService(scoped, app as never, {
      tenantId: 'default',
      worktreesRoot: () => dir,
    });
    await runWithTenantContext('default', async () => {
      await service.execute(owner, plan, Date.now(), true);
      expect((await service.load(owner)).widgets[0].view?.value).toBe(21);
      await repo.update(plan.schedule_id, {
        last_run_at: Date.now() - 120000,
        next_run_at: Date.now() - 1000,
      });
      await (scheduler as unknown as { tick: () => Promise<unknown> }).tick();
    });
    await vi.waitFor(
      async () =>
        expect(
          (await repo.findById(plan.schedule_id))?.agentic_tool_config.widget?.runs
        ).toHaveLength(2),
      { timeout: 4000 }
    );
    await vi.waitFor(
      async () => expect((await service.load(owner)).widgets[0].view?.value).toBe(22),
      { timeout: 4000 }
    );
    expect(await select(db).from(sessions).all()).toEqual([]);
    expect(app.service).not.toHaveBeenCalled();
  });
  dbTest(
    'keeps home plan controls in sync with schedule edits and checks stale drafts',
    async ({ db }) => {
      const dir = await folder();
      const user = await new UsersRepository(db).create({
        username: 'planner',
        name: '计划测试',
        role: 'member',
      });
      const scoped = createTenantScopedDatabaseProxy(db);
      const service = new HomeWidgetService(scoped, dir);
      const repo = new ScheduleRepository(db);
      const owner = { tenantId: 'default', userId: user.user_id };
      const first = await service.save(owner, home);
      const [row] = await repo.findAll({ created_by: user.user_id });
      const save = (current: typeof first, plans = sample.plans) =>
        service.save(owner, {
          ...home,
          imports: {},
          revision: current.revision,
          scheduleRevision: current.scheduleRevision,
          widgets: [{ ...sample, plans }],
        });
      await repo.update(row.schedule_id, { enabled: false, cron_expression: '0 18 * * *' });
      await expect(save(first)).rejects.toThrow('重新加载');
      const loaded = await service.load(owner);
      expect(loaded.widgets[0].plans[0]).toMatchObject({ paused: true, cron: '0 18 * * *' });
      const updated = await save(loaded, [{ ...sample.plans[0], cron: '0 21 * * *' }]);
      expect(await repo.findById(row.schedule_id)).toMatchObject({
        enabled: true,
        cron_expression: '0 21 * * *',
      });
      const paused = await save(updated, [{ ...sample.plans[0], paused: true }]);
      expect((await repo.findById(row.schedule_id))?.enabled).toBe(false);
      await save(paused, []);
      expect(await repo.findAll({ created_by: user.user_id })).toHaveLength(0);
    }
  );
  dbTest(
    'accounts sharing a tenant and dataset never share content, plans, or receipts',
    async ({ db }) => {
      const dir = await folder();
      const repo = new ScheduleRepository(db);
      const users = new UsersRepository(db);
      const a = await users.create({ username: 'one', name: '一', role: 'member' });
      const b = await users.create({ username: 'two', name: '二', role: 'member' });
      const scoped = createTenantScopedDatabaseProxy(db);
      const service = new HomeWidgetService(scoped, dir);
      const first = { tenantId: 'default', userId: a.user_id },
        other = { ...first, userId: b.user_id };
      const saved = await service.save(first, home);
      expect((await service.load(other)).widgets).toHaveLength(0);
      expect(await service.preview(other, sample)).toMatchObject({ value: 0 });
      expect(await service.preview(first, sample)).toMatchObject({ value: 20 });
      expect(
        (await service.save(other, { ...home, imports: { 个人运动: { kcal: 3 } } })).widgets[0].view
          ?.value
      ).toBe(3);
      await expect(service.save(first, home)).rejects.toThrow('重新加载');
      const list = () => repo.findAll({ created_by: a.user_id });
      const [plan] = await list();
      const schedules = new SchedulesService(scoped);
      const find = (extra = {}) =>
        runWithTenantDatabaseScope(scoped, first.tenantId, () =>
          schedules.find({ provider: 'rest', user: a, ...extra } as ScheduleParams)
        );
      expect(await find()).toMatchObject({ total: 1, data: [{ schedule_id: plan.schedule_id }] });
      expect(await find({ user: { ...a, _isServiceAccount: true } })).toMatchObject({
        total: 0,
        data: [],
      });
      expect(
        await find({
          authentication: { payload: { type: 'executor-session', purpose: 'executor-task' } },
        })
      ).toMatchObject({ total: 0, data: [] });
      await expect(service.execute(other, plan, Date.now(), true)).rejects.toThrow();
      const at = Date.now();
      expect(await service.execute(first, plan, at, true)).toBe(true);
      expect(await service.execute(first, plan, at, true)).toBe(false);
      expect((await service.load(first)).widgets[0].view?.value).toBe(21);
      expect((await service.load(other)).widgets[0].view?.value).toBe(3);
      const path = join(dir, 'user-' + a.user_id);
      for (const file of ['widget.json', 'ui/render.js', 'scripts/run.js'])
        expect(await readFile(join(path, 'widgets', sample.name, file), 'utf8')).toBeTruthy();
      const apply = async (revision: string, tiles = home.tiles, widgets = home.widgets) =>
        service.save(first, { ...home, revision, imports: {}, tiles, widgets });
      const hidden = await apply(saved.revision, []);
      expect((await list())[0].enabled).toBe(false);
      const restored = await apply(hidden.revision);
      expect((await list())[0].enabled).toBe(true);
      await repo.update(plan.schedule_id, { enabled: false });
      const back = await apply((await apply(restored.revision, [])).revision);
      expect((await list())[0].enabled).toBe(false);
      await repo.delete(plan.schedule_id);
      // Repair a missing registration from the still-active definition.
      const kept = await apply(back.revision);
      expect(await list()).toHaveLength(1);
      const noCards = await apply(kept.revision, [], []);
      expect(noCards.tiles).toEqual([]);
      expect(await list()).toHaveLength(0);
      expect(await service.preview(first, sample)).toMatchObject({ value: 21 });
      await expect(readFile(join(path, 'widgets', sample.name, 'widget.json'))).rejects.toThrow();
      const usage = {
        scope: openVikingAccountId(first),
        model: 'gpt-6.1-sol',
        attempt: 'a'.repeat(64),
        completedAt: new Date().toISOString(),
        inputTokens: 7,
        outputTokens: 3,
      };
      await recordModelUsage(scoped, first, usage, 'wg:');
      await expect(recordModelUsage(scoped, other, usage, 'wg:')).rejects.toThrow();
      const rows = await runWithTenantDatabaseScope(scoped, first.tenantId, (tx) =>
        select(tx).from(taskUsageLedger).all()
      );
      expect(rows).toMatchObject([{ user_id: a.user_id, total_tokens: 10 }]);
    }
  );
});
