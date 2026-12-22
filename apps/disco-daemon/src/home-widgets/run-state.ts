import type { ScheduleRepository } from '@disco/core/db';
import type { HomeWidget, HomeWidgetRun, KnowledgeOwner, Schedule } from '@disco/core/types';
import { getNextRunTime, resolveScheduleTz } from '@disco/core/utils/cron';
import { redact } from './account-data.js';
import type { WidgetFiles } from './files.js';
import { approvedAction, planSignature, WIDGET_RUN_LIMIT } from './plans.js';
import { checkSize, digest, WidgetError } from './schema.js';

const conflict = () => new WidgetError('控件已发生变化，请重试', 409);

// All three transitions run inside the owner's short transaction. API calls,
// rendering and inference stay in the service, outside the lock.
export async function admitRun(
  files: WidgetFiles,
  repo: ScheduleRepository,
  owner: KnowledgeOwner,
  id: Schedule['schedule_id'],
  at: number,
  startedAt: number,
  manual: boolean
) {
  await repo.lockForRunAdmission(id);
  const row = await repo.findById(id);
  const t = row?.agentic_tool_config.widget;
  if (!t || !row || row.created_by !== owner.userId || !row.enabled || t.hidden)
    throw new WidgetError('计划已停用', 409);
  const tz = resolveScheduleTz(row.timezone_mode, row.timezone);
  const next = getNextRunTime(row.cron_expression, new Date(), tz);
  if (!manual && (row.next_run_at ?? 0) > Date.now()) return null;
  if (
    t.rebuild ||
    (row.last_run_at ?? 0) >= at ||
    t.runs.some((r) => r.state === 'running' && Date.now() - (r.startedAt ?? r.at) < 300000)
  ) {
    if (!manual) await repo.update(id, { next_run_at: next });
    return null;
  }
  const idx = await files.index();
  const ref = idx?.cards.find((c) => c.id === t.id);
  if (!ref || !idx?.tiles.some((tile) => tile.id === t.id)) throw conflict();
  const card = await files.card(ref);
  const plan = approvedAction(row, card);
  const data = await files.data(card.dataset);
  checkSize(data);
  const run: HomeWidgetRun = { at, startedAt, state: 'running' };
  await repo.update(id, {
    last_run_at: at,
    next_run_at: next,
    agentic_tool_config: {
      ...row.agentic_tool_config,
      widget: {
        ...t,
        runs: [
          run,
          ...t.runs.map((r) =>
            r.state === 'running' ? { ...r, state: 'failed' as const, message: '上次运行中断' } : r
          ),
        ].slice(0, WIDGET_RUN_LIMIT),
      },
    },
  });
  return {
    owner,
    at,
    startedAt,
    id,
    card,
    plan,
    data,
    row,
    lastInput: t.lastInput,
    progress:
      plan.source?.from === 'chats'
        ? await files.readProgress(card.id, plan.key, t.lastInput)
        : undefined,
    shared: idx.cards,
    revision: idx.revision,
  };
}

type Ticket = NonNullable<Awaited<ReturnType<typeof admitRun>>>;

export async function renewRun(files: WidgetFiles, repo: ScheduleRepository, ticket: Ticket) {
  const { owner, id, at, card, data } = ticket;
  await repo.lockForRunAdmission(id);
  const fresh = await repo.findById(id);
  if (
    !fresh ||
    fresh.created_by !== owner.userId ||
    fresh.last_run_at !== at ||
    fresh.agentic_tool_config.widget?.runs[0]?.state !== 'running'
  )
    throw conflict();
  approvedAction(fresh, card);
  // Renew the lease between batches without advancing the scan cursor.
  const config = fresh.agentic_tool_config;
  const widget = config.widget!;
  const [running, ...previous] = widget.runs;
  if (Date.now() - (running.startedAt ?? running.at) >= 30_000)
    await repo.update(id, {
      agentic_tool_config: {
        ...config,
        widget: { ...widget, runs: [{ ...running, startedAt: Date.now() }, ...previous] },
      },
    });
  if (widget.rebuild || widget.lastInput !== ticket.lastInput) throw conflict();
  if (digest(await files.data(card.dataset)) !== digest(data)) throw conflict();
}

type Outcome = {
  report: HomeWidgetRun;
  failure: string;
  views: Map<string, HomeWidget['view']>;
  result: unknown;
  progress: unknown;
  inputHash?: string;
  rebuild?: NonNullable<Schedule['agentic_tool_config']['widget']>['rebuild'];
};

export async function finishRun(
  files: WidgetFiles,
  repo: ScheduleRepository,
  ticket: Ticket,
  outcome: Outcome
) {
  const { owner, id, at, startedAt, card, plan, data } = ticket;
  const { report, views, result, progress, inputHash } = outcome;
  let { failure, rebuild } = outcome;
  await repo.lockForRunAdmission(id);
  const row = await repo.findById(id);
  const t = row?.agentic_tool_config.widget;
  if (
    !row ||
    !t ||
    row.created_by !== owner.userId ||
    row.last_run_at !== at ||
    t.runs[0]?.state !== 'running'
  )
    return false;
  const idx = await files.index();
  const ref = idx?.cards.find((r) => r.id === card.id);
  if (
    !row.enabled ||
    !ref ||
    t.hidden ||
    t.digest !== planSignature(card) ||
    t.lastInput !== ticket.lastInput ||
    t.rebuild ||
    !idx?.tiles.some((tile) => tile.id === card.id) ||
    digest(await files.data(card.dataset)) !== digest(data)
  ) {
    rebuild = undefined;
    failure = '配置或数据已更新，本次结果已丢弃';
  } else {
    const current = await files.card(ref);
    approvedAction(row, current);
    if (!failure) {
      await files.putData(card.dataset, result);
      if (progress) files.putProgress(card.id, plan.key, progress);
      for (const sibling of idx.cards) {
        if (sibling.id === current.id || !views.has(sibling.id)) continue;
        const saved = await files.card(sibling);
        if (
          idx.revision === ticket.revision &&
          saved.dataset === card.dataset &&
          ticket.shared.some((old) => old.id === saved.id && old.name === saved.name)
        )
          await files.putCard({ ...saved, view: views.get(saved.id) }, true);
      }
    }
    await files.putCard(
      {
        ...current,
        view: failure ? current.view : views.get(current.id),
        error: failure || undefined,
      },
      true
    );
  }
  report.durationMs = Math.max(0, Date.now() - startedAt);
  if (failure) {
    report.state = rebuild ? 'skipped' : 'failed';
    report.message = redact(failure).slice(0, 256);
    delete report.output;
    delete report.summary;
  }
  await repo.update(id, {
    agentic_tool_config: {
      ...row.agentic_tool_config,
      widget: {
        ...t,
        ...(rebuild && { rebuild }),
        ...(inputHash && !failure ? { lastInput: inputHash } : {}),
        runs: [report, ...t.runs.slice(1, WIDGET_RUN_LIMIT)],
      },
    },
  });
  return !failure;
}
