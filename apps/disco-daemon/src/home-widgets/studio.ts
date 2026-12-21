import {
  and,
  desc,
  eq,
  isNull,
  jsonExtract,
  runWithTenantDatabaseScope,
  select,
  sessions,
  type TenantScopeAwareDatabase,
} from '@disco/core/db';
import type { HomeWidgetStudio, KnowledgeOwner } from '@disco/core/types';
import { z } from 'zod';
import { latestWidgetPlan } from './confirmation.js';
import { checkExecution, existingExecution, permitsQuery } from './execution.js';
import { WidgetFiles } from './files.js';
import { checkWidgetPalette } from './palette.js';
import { checkScene } from './runtime.js';
import {
  accountSource,
  definition,
  digest,
  segment,
  timezone,
  WidgetError,
  widget,
  widgetId,
} from './schema.js';
import { checkOwner, type HomeWidgetService } from './service.js';

export const studioSession = z.string().regex(/^[a-f0-9-]{12,40}$/);
export const ref = z.string().regex(/^[a-f0-9]{64}$/);
export const studioBox = z.object({
  width: z.number().int().min(100).max(4096),
  height: z.number().int().min(80).max(4096),
});
const headSchema = z.object({
  confirmedPlanId: z.string().optional(),
  id: widgetId,
  previous: ref.optional(),
  widget,
  edit: z.object({ data: z.unknown(), base: ref }).optional(),
  authorize: z.string().max(32).optional(),
});
export const studioInput = z
  .object({
    name: segment.optional(),
    render: definition.shape.render.optional(),
    ui: definition.shape.ui.nullable().optional(),
    source: definition.shape.source.nullable().optional(),
    run: definition.shape.run.optional(),
    plans: definition.shape.plans.optional(),
    trial: z
      .object({ key: z.string(), reply: z.string().min(1).max(24000).optional() })
      .strict()
      .optional(),
    dataChange: z.string().min(1).max(24000).optional(),
    authorize: z.string().max(32).optional(),
  })
  .strict();
export const presentation = studioBox.extend({
  timezone,
  mode: z.enum(['light', 'dark']),
  revision: z.union([z.literal(''), ref]),
  issue: z.enum(['ready', 'overflow', 'blank', 'error', 'pending']),
  controls: z.number().int().min(0).max(512),
});
type Owner = KnowledgeOwner;
const diagnostics = new Map<string, z.infer<typeof presentation>>();
const key = (owner: Owner, sid: string) => digest([owner.tenantId, owner.userId, sid]);

export class WidgetStudio {
  constructor(
    private db: TenantScopeAwareDatabase,
    private home: HomeWidgetService,
    private base?: string
  ) {}
  async find(owner: Owner, filter: { sid?: string; id?: string }) {
    return runWithTenantDatabaseScope(this.db, owner.tenantId, async (tx) => {
      await checkOwner(tx, owner, true);
      const marker = jsonExtract(tx, sessions.data, 'custom_context.homeWidgetId');
      const rows = await select(tx, {
        sid: sessions.session_id,
        archived: sessions.archived,
        id: marker,
      })
        .from(sessions)
        .where(
          and(
            'tenant_id' in sessions ? eq(sessions.tenant_id, owner.tenantId) : undefined,
            eq(sessions.created_by, owner.userId),
            isNull(sessions.agent_id),
            eq(sessions.agentic_tool, 'codex'),
            filter.sid
              ? eq(sessions.session_id, studioSession.parse(filter.sid))
              : eq(marker, widgetId.parse(filter.id))
          )
        )
        .orderBy(desc(sessions.created_at))
        .limit(1)
        .all();
      const found = rows[0];
      if (!found || !widgetId.safeParse(found.id).success) {
        if (filter.sid) throw new WidgetError('找不到这个控件的编辑会话', 404);
        return null;
      }
      return { sid: found.sid, id: String(found.id), archived: !!found.archived };
    });
  }
  private async link(owner: Owner, sid: string) {
    const link = await this.find(owner, { sid });
    if (!link || link.archived) throw new WidgetError('请先恢复控件的编辑会话', 409);
    await this.home.ensureReady(owner);
    return link;
  }
  async report(owner: Owner, sid: string, info: z.infer<typeof presentation>) {
    await this.link(owner, sid);
    const head = await new WidgetFiles(owner, this.base).readStudio(sid);
    if (info.revision !== (head?.revision ?? '')) return;
    const scope = key(owner, sid);
    const last = diagnostics.get(scope);
    // An in-flight loading receipt must not overwrite the completed measurement.
    if (
      info.issue === 'pending' &&
      last?.revision === info.revision &&
      last.mode === info.mode &&
      last.width === info.width &&
      last.height === info.height &&
      last.issue !== 'pending'
    )
      return;
    diagnostics.delete(scope);
    if (diagnostics.size >= 256) diagnostics.delete(diagnostics.keys().next().value!);
    diagnostics.set(scope, info);
  }
  async read(
    owner: Owner,
    sid: string,
    version?: string,
    since?: string
  ): Promise<HomeWidgetStudio> {
    const { id } = await this.link(owner, sid);
    const files = new WidgetFiles(owner, this.base);
    const head = await files.readStudio(sid);
    const revision = version ? ref.parse(version) : head ? ref.parse(head.revision) : '';
    const display = diagnostics.get(key(owner, sid));
    const box = { width: display?.width ?? 546, height: display?.height ?? 240 };
    const base = { id, revision, box };
    if (since === revision) return base;
    if (revision) {
      const stored = await files.readStudio(sid, revision);
      if (!stored || digest(stored) !== revision) throw new WidgetError('控件版本不可用', 404);
      const saved = headSchema.parse(stored);
      // Once published, reflect renames, plan edits and live data without replaying a draft import.
      if (!version && head?.published === revision) {
        const item = (await files.index())?.cards.find((c) => c.id === id);
        if (item) {
          const { tokens, owner: _, ...published } = await files.card(item);
          const view = await this.home.preview(owner, published);
          return {
            ...base,
            previous: saved.previous,
            widget: { ...published, authorized: Object.keys(tokens), view },
          };
        }
      }
      if (saved.id !== id || saved.widget.id !== id) throw new WidgetError('控件与会话不匹配', 409);
      if (saved.edit && digest(await files.data(saved.widget.dataset)) === digest(saved.edit.data))
        saved.edit = undefined;
      const view = await this.home.preview(owner, saved.widget, saved.edit?.data);
      return { ...base, ...saved, widget: { ...saved.widget, view } };
    }
    const idx = await files.index();
    const item = idx?.cards.find((c) => c.id === id);
    if (!item) return base;
    const { tokens, owner: _, ...card } = await files.card(item);
    return {
      ...base,
      widget: {
        ...card,
        authorized: Object.keys(tokens),
        view: await this.home.preview(owner, card),
      },
    };
  }
  // Called only after resolving the owner and session via link/read.
  private async confirmation(owner: Owner, sid: string) {
    const saved = await runWithTenantDatabaseScope(this.db, owner.tenantId, (tx) =>
      latestWidgetPlan(tx, sid)
    );
    if (!saved) return null;
    const { submittedBy, ...card } = saved;
    if (card.status === 'confirmed' && submittedBy !== owner.userId) {
      throw new WidgetError('请由控件创建者确认方案', 403);
    }
    return card;
  }
  async inspect(owner: Owner, sid: string, query?: unknown, version?: string) {
    const { id } = await this.link(owner, sid);
    if (query) {
      const zone = diagnostics.get(key(owner, sid))?.timezone ?? 'Asia/Shanghai';
      const { intervalMinutes, ...selector } = query as Record<string, unknown>;
      const interval = z.number().int().min(1).max(1440).optional().parse(intervalMinutes);
      const source = accountSource.parse({ kind: 'account', timezone: zone, ...selector });
      let estimateOnly = false;
      if (source.from === 'chats') {
        const latest = await this.confirmation(owner, sid);
        if (latest) {
          estimateOnly =
            latest.status !== 'confirmed' ||
            (!!latest.plan.execution && !permitsQuery(latest.plan.execution, source));
        } else {
          const files = new WidgetFiles(owner, this.base);
          const item = (await files.index())?.cards.find((c) => c.id === id);
          estimateOnly = !item || !permitsQuery(existingExecution(await files.card(item)), source);
        }
      }
      return { source, ...(await this.home.inspect(owner, source, interval, estimateOnly)) };
    }
    const snapshot = await this.read(owner, sid, version);
    const current = snapshot.widget;
    const context = current ? await this.home.dataContext(owner, current, snapshot.edit) : {};
    const screen = diagnostics.get(key(owner, sid));
    return {
      id,
      mode: current ? 'edit' : 'create',
      confirmation: await this.confirmation(owner, sid),
      revision: snapshot.revision,
      previous: snapshot.previous,
      publishedRevision: (await new WidgetFiles(owner, this.base).readStudio(sid))?.published,
      homeRefreshSeconds: 60,
      box: snapshot.box,
      timezone: screen?.timezone ?? 'Asia/Shanghai',
      screen: screen?.revision === snapshot.revision ? screen : undefined,
      ...context,
      widget: current
        ? {
            name: current.name,
            source: current.source,
            render: current.render,
            ui: current.ui,
            plans: current.plans,
            run: current.run,
            earlierDiscussion: current.messages.length ? current.messages : undefined,
          }
        : null,
    };
  }
  // The editor reads the draft independently. Give it a bounded opportunity to
  // render, without holding a database transaction or modifying the live card.
  async preview(owner: Owner, sid: string, input: z.infer<typeof studioInput>) {
    const draft = await this.stage(owner, sid, input);
    const scope = key(owner, sid);
    for (let i = 0; i < 24; i++) {
      const screen = diagnostics.get(scope);
      if (screen?.revision === draft.revision && screen.issue !== 'pending') {
        return {
          ...draft,
          screen,
          preview:
            screen.issue === 'ready'
              ? '浏览器已显示本版草稿，尚未发布。'
              : '本版草稿已保存，但显示异常。请修复后再次预览。',
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return { ...draft, screen: { revision: draft.revision, issue: 'pending' as const } };
  }
  async stage(owner: Owner, sid: string, input: z.infer<typeof studioInput>) {
    const current = await this.read(owner, sid);
    const prev = current.widget;
    const latest = await this.confirmation(owner, sid);
    if ((!prev || latest) && latest?.status !== 'confirmed') {
      throw new WidgetError(
        latest?.status === 'pending'
          ? '请等用户在聊天里确认最新方案。'
          : '请先用 disco_widget_confirm 提交完整方案表，用户确认后才能开发。尚未生成草稿。',
        409
      );
    }
    const { id, box } = current;
    const zone = diagnostics.get(key(owner, sid))?.timezone ?? 'Asia/Shanghai';
    const source =
      input.source === undefined
        ? prev?.source
        : input.source
          ? { ...input.source, timezone: input.source.timezone || zone }
          : undefined;
    const card = widget.parse({
      id,
      name: input.name ?? prev?.name ?? '自定义显示',
      dataset: prev?.dataset ?? '个人数据-' + id.slice(2, 12),
      messages: prev?.messages ?? [],
      source,
      render:
        input.render ??
        (input.ui && !prev?.ui && !prev?.source ? 'return {props:{}}' : prev?.render) ??
        'return {props:{}}',
      ui: input.ui === null ? undefined : (input.ui ?? prev?.ui),
      run: input.run ?? prev?.run ?? '',
      plans: input.plans ?? prev?.plans ?? [],
    });
    if (latest?.plan.execution) checkExecution(latest.plan.execution, card);
    else if (!latest && prev) checkExecution(existingExecution(prev), card);
    if (input.trial && (input.dataChange || source))
      throw new WidgetError('试算使用计划中的来源，不可同时设置顶层 source 或 dataChange');
    if (source && (input.dataChange || input.authorize || card.run || card.plans.length))
      throw new WidgetError(
        '即时读取与计划更新不能混用。定时更新请将查询放入 plans[].source，顶层 source 设为 null'
      );
    if (input.authorize && !card.plans.some((p) => p.key === input.authorize && p.request))
      throw new WidgetError('请先指定授权计划和接口');
    const edit = source
      ? undefined
      : input.trial
        ? await this.home.stageResult(owner, card, input.trial, current.edit)
        : input.dataChange
          ? await this.home.editData(owner, card, input.dataChange, current.edit)
          : current.edit;
    const view = await this.home.preview(owner, card, edit?.data);
    let controls: string[] = [];
    if (card.ui) {
      for (const size of [box, { width: 330, height: box.height }]) {
        const scene = await checkScene(
          card.ui,
          view.props,
          { width: size.width - 34, height: size.height - 30 },
          size === box
        );
        // Legacy and data-only edits must not invalidate an existing scene.
        if (card.ui !== prev?.ui && !latest?.plan.customPalette) checkWidgetPalette(scene.html);
        if (size === box) controls = scene.controls;
      }
    } else if (view.text && /(?:^|\n).*(?:[ \t]{2,}|\t).*\n.*(?:[ \t]{2,}|\t)/u.test(view.text)) {
      throw new WidgetError('文字列不能按空格对齐。请使用 ui 的网格或 SVG 排版。');
    }
    const data = headSchema.parse({
      confirmedPlanId: latest?.plan.execution ? latest.id : undefined,
      id,
      previous: current.revision || undefined,
      widget: card,
      edit,
      authorize: input.authorize,
    });
    const revision = digest(data);
    await this.home.saveStudio(owner, sid, current.revision, revision, data, latest?.id);
    return {
      revision,
      box,
      controls,
      trial: input.trial
        ? { key: input.trial.key, updateAndRenderChecked: true, scheduledRun: false }
        : undefined,
      bindings: {
        source: card.source?.kind,
        plans: card.plans.map((p) => ({
          key: p.key,
          cron: p.cron,
          mode: p.agent
            ? 'session'
            : p.source
              ? p.prompt
                ? 'analysis'
                : 'local'
              : p.request
                ? 'api'
                : p.prompt
                  ? 'model'
                  : 'local',
        })),
        published: false,
      },
      preview:
        '草稿已保存，尚未发布。浏览器还没有确认显示，请通过 disco_widget_current 核对本版 screen。',
      summary: card.ui
        ? undefined
        : {
            value: view.value,
            unit: view.unit,
            points: view.points?.length,
            text: view.text?.slice(0, 100),
          },
    };
  }
}
