import type { ScheduleRepository } from '@disco/core/db';
import type {
  HomeDesktop,
  HomeWidgetPlan,
  HomeWidgetTarget,
  Schedule,
  UUID,
} from '@disco/core/types';
import { getNextRunTime } from '@disco/core/utils/cron';
import type { SavedCard } from './files.js';
import { type Draft, digest, signature, WidgetError } from './schema.js';

type Plans = Pick<
  ScheduleRepository,
  'findAll' | 'update' | 'delete' | 'create' | 'lockForRunAdmission' | 'findById'
>;
export const WIDGET_RUN_LIMIT = 10;
export const targetKey = (id: string, key: string) => id + ':' + key;
// A change of name, appearance, placement, or cadence does not change what
// was read. An edited reducer, scope or analysis contract requires a fresh pass.
export function chatSignature(card: SavedCard, action: HomeWidgetPlan) {
  if (action.source?.from !== 'chats') return;
  return digest([card.id, card.dataset, card.run, action.key, action.source, action.prompt]);
}
export const planSignature = (card: SavedCard) => digest([signature(card), card.tokens]);

function scheduleVersion(actions: Map<string, Schedule>) {
  return digest(
    [...actions.keys()].sort().map((key) => {
      const row = actions.get(key)!;
      return [
        key,
        row.schedule_id,
        row.enabled,
        row.cron_expression,
        row.timezone_mode,
        row.timezone,
        row.agentic_tool_config.widget?.hidden,
      ];
    })
  );
}

// Widget definitions own their schedule rows. The revision ignores
// automatic run timestamps so a background refresh cannot invalidate the layout.
export async function withSchedules(
  repo: Plans,
  owner: string,
  desktop: HomeDesktop
): Promise<HomeDesktop> {
  const actions = new Map<string, Schedule>();
  if (desktop.widgets.some((w) => w.plans.length)) {
    for (const row of await repo.findAll({ created_by: owner as UUID })) {
      const target = row.agentic_tool_config.widget;
      if (row.created_by === owner && target) actions.set(targetKey(target.id, target.action), row);
    }
  }
  const scheduleRevision = scheduleVersion(actions);
  return {
    ...desktop,
    scheduleRevision,
    widgets: desktop.widgets
      .map((card) => {
        for (const p of card.plans) {
          const row = actions.get(targetKey(card.id, p.key));
          const rebuild = row?.agentic_tool_config.widget?.rebuild;
          if (row?.enabled && rebuild)
            return { ...card, view: undefined, rebuild: { ...rebuild, action: p.key } };
        }
        return card;
      })
      .map((card) => ({
        ...card,
        plans: card.plans.flatMap((p) => {
          const row = actions.get(targetKey(card.id, p.key));
          if (!row) return [p];
          const paused = !row.enabled && !row.agentic_tool_config.widget?.pausedByRemoval;
          return [{ ...p, cron: row.cron_expression, paused: paused || undefined }];
        }),
      })),
  };
}

export async function reconcilePlans(
  repo: Plans,
  owner: string,
  before: SavedCard[],
  after: SavedCard[],
  draft: Draft,
  confirmedTimezone?: string
) {
  const list = await repo.findAll({ created_by: owner as UUID });
  const existing = new Map<string, Schedule>();
  for (const row of list) {
    if (!row.agentic_tool_config.widget || row.created_by !== owner) continue;
    await repo.lockForRunAdmission(row.schedule_id);
    const fresh = await repo.findById(row.schedule_id);
    const t = fresh?.agentic_tool_config.widget;
    if (fresh && t && fresh.created_by === owner) existing.set(targetKey(t.id, t.action), fresh);
  }
  // Compare after locking the actual rows so a concurrent pause cannot get lost.
  if (draft.scheduleRevision && scheduleVersion(existing) !== draft.scheduleRevision)
    throw new WidgetError('计划已在其他地方修改，重新加载后再试', 409);
  for (const card of after) {
    const prev = before.find((w) => w.id === card.id);
    const hidden = !draft.tiles.some((t) => t.id === card.id);
    for (const p of card.plans) {
      const key = targetKey(card.id, p.key);
      const old = existing.get(key);
      existing.delete(key);
      const oldAction = prev?.plans.find((a) => a.key === p.key);
      const last = old?.agentic_tool_config.widget;
      const zone = card.id === draft.studio?.id ? confirmedTimezone : undefined;
      const changed =
        !old ||
        (!!zone && zone !== (old.timezone_mode === 'utc' ? 'UTC' : old.timezone)) ||
        (draft.scheduleRevision ? old.cron_expression !== p.cron : oldAction?.cron !== p.cron);
      const timezone = changed
        ? (zone ?? draft.timezone)
        : old.timezone_mode === 'utc'
          ? 'UTC'
          : (old.timezone ?? draft.timezone);
      const cron = changed ? p.cron : old.cron_expression;
      const enabledBefore =
        draft.scheduleRevision || p.paused !== oldAction?.paused
          ? !p.paused
          : old
            ? old.enabled || !!last?.pausedByRemoval
            : !p.paused;
      const enabled = !hidden && enabledBefore;
      const target: HomeWidgetTarget = {
        id: card.id,
        action: p.key,
        widgetName: card.name,
        hidden,
        pausedByRemoval: hidden && enabledBefore,
        digest: planSignature(card),
        runs: last?.runs.slice(0, WIDGET_RUN_LIMIT) ?? [],
        ...(last?.lastInput &&
        (last.digest === planSignature(card) ||
          (p.source?.from === 'chats' &&
            prev &&
            oldAction &&
            chatSignature(prev, oldAction) === chatSignature(card, p)))
          ? { lastInput: last.lastInput, ...(last.rebuild && { rebuild: last.rebuild }) }
          : {}),
      };
      const patch: Partial<Schedule> = {
        name: card.name + ' · ' + p.name,
        enabled,
        retention: WIDGET_RUN_LIMIT,
        cron_expression: cron,
        timezone_mode: 'local',
        timezone,
        agentic_tool_config: { agentic_tool: 'codex', widget: target },
        ...(changed || old?.enabled !== enabled
          ? { next_run_at: getNextRunTime(cron, new Date(), timezone) }
          : {}),
      };
      if (old) {
        if (
          changed ||
          old.retention !== WIDGET_RUN_LIMIT ||
          old.name !== patch.name ||
          digest(last) !== digest(target) ||
          old.enabled !== enabled
        )
          await repo.update(old.schedule_id, patch);
      } else {
        await repo.create({
          ...patch,
          created_by: owner as UUID,
          prompt: '控件动作',
          agent_id: null,
          allow_concurrent_runs: false,
        });
      }
    }
  }
  for (const row of existing.values()) await repo.delete(row.schedule_id);
}

export function approvedAction(row: Schedule, card: SavedCard): HomeWidgetPlan {
  const target = row.agentic_tool_config.widget;
  const action = card.plans.find((p) => p.key === target?.action);
  if (
    !target ||
    target.id !== card.id ||
    target.hidden ||
    !row.enabled ||
    !action ||
    target.digest !== planSignature(card)
  ) {
    throw new WidgetError('控件已停用或配置已变更', 409);
  }
  return action;
}
