import {
  type AgentLearningPlan,
  type AgentLearningStatus,
  readDiscoAgentLearningStatus,
} from '@disco/core/agent-runtime';
import { type DiscoConfig, resolveMultiTenancyConfig } from '@disco/core/config';
import {
  AgentRepository,
  AppVariableRepository,
  assertTenantWritable,
  getCurrentTenantId,
  MessagesRepository,
  runWithTenantContext,
  runWithTenantDatabaseScope,
  SessionRepository,
  TaskRepository,
  type TenantScopeAwareDatabase,
  type TenantScopedDatabase,
} from '@disco/core/db';
import { extractTitlePromptText } from '@disco/core/sessions';
import { type Session, type Task, TaskStatus, type UserID } from '@disco/core/types';
import { recordBackgroundUsage } from '../knowledge/usage.js';
import { runExecutorCommand } from '../utils/spawn-executor.js';
import { deferWithTenantContext } from '../utils/tenant-db-scope.js';
import { captureLearning, commitLearning } from './agent-capabilities.js';
import { backgroundSchedules } from './background-schedules.js';
import { resolveCodexCredentialRoute } from './codex-auth-shared.js';

const RETRY_DELAY_MS = 60 * 60_000;

export function reviewNeeded(
  prompt: string,
  signalled: boolean,
  status: AgentLearningStatus,
  taskId: string
): 'supplement' | 'editorial' | undefined {
  if (status.reviews.some((review) => review.taskId === taskId)) return;
  if (
    /(只读|read[- ]only|不要.{0,12}(记录|保存|记住)|别.{0,8}(记录|保存|记住)|暂停学习|不(?:要|用)复盘|do not (remember|save|record|learn))/iu.test(
      prompt
    )
  )
    return;
  if (
    signalled ||
    /(?:请|帮我|你要|务必|一定要|^)(?:记住|记下|牢记|忘掉|忘记|撤回(?:我的|这条|之前的)?(?:偏好|约定)|更新(?:你的|我的)?(?:人设|职责|记忆|偏好))|(?:以后|今后|从现在起|往后).{0,24}(?:一律|默认|都要|都用|都按|别再|不要再|不再|每次|只用)|每(?:次|当).{1,40}(?:之后|后|时).{0,12}(?:都|自动|请|要|记得)|\b(?:please remember|remember that|from now on|forget my)\b/iu.test(
      prompt
    )
  )
    return 'supplement';
  if (
    status.organizationDue &&
    status.reviews.some(
      (review) =>
        review.deferredFingerprint === status.fingerprint &&
        Date.now() - Date.parse(review.completedAt) < RETRY_DELAY_MS
    )
  )
    return;
  return status.organizationDue ? 'editorial' : undefined;
}

const namespace = 'agent-learning-queue';
type Pending = {
  agent: string;
  session: string;
  owner: string;
  order: string;
  after: number;
  attempts: number;
  failedStage?: string;
};
const workers = new WeakMap<object, AgentLearningWorker>();

export function registerAgentLearning(
  app: object,
  db: TenantScopeAwareDatabase,
  config: DiscoConfig
) {
  const worker = new AgentLearningWorker(db, config);
  workers.set(app, worker);
  backgroundSchedules(app).register(
    'agent-learning',
    '智能体记忆整理',
    5_000,
    () => worker.drain(),
    1000
  );
}

function eligible(task: Task, session: Session) {
  return (
    task.status === TaskStatus.COMPLETED &&
    !task.termination_request &&
    task.session_id === session.session_id &&
    !!task.created_by &&
    task.created_by === session.created_by &&
    !!session.agent_id &&
    !session.archived &&
    session.fork_origin !== 'btw' &&
    !session.is_scheduled &&
    !task.metadata?.is_disco_callback &&
    !task.metadata?.system_authored &&
    !!task.full_prompt?.trim()
  );
}

// Only schedule a post-commit handoff. Never attach a model, cancellation
// controller, tool call, or cleanup promise to the interactive turn.
export function enqueueAgentLearning(app: object, task: Task, session: Session, params: unknown) {
  const worker = workers.get(app);
  if (!worker || !eligible(task, session)) return;
  deferWithTenantContext(
    params,
    async () => {
      const tenant = getCurrentTenantId();
      if (tenant) await worker.enqueue(tenant, task, session);
    },
    () => console.warn('[agent-learning] 后台任务登记失败')
  );
}

export class AgentLearningWorker {
  private readonly tenants = new Set<string>();
  constructor(
    private db: TenantScopeAwareDatabase,
    private config: DiscoConfig
  ) {
    const tenancy = resolveMultiTenancyConfig(config);
    if (tenancy.mode === 'static') this.tenants.add(tenancy.static_tenant_id);
  }

  async enqueue(tenant: string, task: Task, session: Session) {
    if (!eligible(task, session) || !session.agent_id) return;
    const item: Pending = {
      agent: session.agent_id,
      session: task.session_id,
      owner: task.created_by,
      order: task.completed_at ?? task.created_at,
      after: 0,
      attempts: 0,
    };
    this.tenants.add(tenant);
    await runWithTenantDatabaseScope(this.db, tenant, async (db) => {
      await assertTenantWritable(db, tenant);
      await new AppVariableRepository(db).setIfAbsent({
        namespace,
        key: task.task_id,
        value: JSON.stringify(item),
      });
    });
  }

  // The scheduler serializes drain calls. Preserve per-agent order across retries;
  // another agent can progress even while the first is waiting for backoff.
  async drain() {
    for (const tenant of this.tenants)
      await runWithTenantContext(tenant, async () => {
        const scope = <T>(work: (db: TenantScopedDatabase) => Promise<T>) =>
          runWithTenantDatabaseScope(this.db, tenant, work);
        const rows = await scope((db) => new AppVariableRepository(db).findByNamespace(namespace));
        const tasks = rows.map((row) => ({
          id: row.key,
          item: JSON.parse(row.value_text!) as Pending,
        }));
        tasks.sort((a, b) => a.item.order.localeCompare(b.item.order) || a.id.localeCompare(b.id));
        const blocked = new Set<string>();
        for (const { id, item } of tasks) {
          if (item.after > Date.now() || blocked.has(item.agent)) {
            blocked.add(item.agent);
            continue;
          }
          let retry = 0;
          let stage = '读取';
          const checkpoint = (phase: string) => {
            stage = phase;
          };
          try {
            if ((await this.review(tenant, id, item, scope, checkpoint)) === 'changed') {
              stage = '版本变化';
              retry = 5000;
            }
          } catch {
            retry = Math.min(RETRY_DELAY_MS, 60_000 * 2 ** item.attempts);
            console.warn('[agent-learning] 后台记忆整理未完成，稍后重试', id, stage);
          }
          if (retry) blocked.add(item.agent);
          await scope(async (db) => {
            await assertTenantWritable(db, tenant);
            const store = new AppVariableRepository(db);
            if (!retry) return store.delete(namespace, id);
            await store.set({
              namespace,
              key: id,
              value: JSON.stringify({
                ...item,
                attempts: item.attempts + 1,
                failedStage: stage,
                after: Date.now() + retry,
              }),
            });
          });
        }
      });
  }

  private async review(
    tenant: string,
    id: string,
    item: Pending,
    scope: <T>(work: (db: TenantScopedDatabase) => Promise<T>) => Promise<T>,
    checkpoint: (phase: string) => void
  ) {
    const load = async (db: TenantScopedDatabase) => {
      await assertTenantWritable(db, tenant);
      const task = await new TaskRepository(db).findById(id);
      const session = await new SessionRepository(db).findById(item.session);
      if (
        !task ||
        !session ||
        !eligible(task, session) ||
        session.agent_id !== item.agent ||
        task.created_by !== item.owner
      )
        return;
      const agent = await new AgentRepository(db).findOwnedById(item.agent, item.owner);
      if (!agent || agent.archived || agent.state !== 'ready') return;
      return { task, agent };
    };
    const context = await scope(async (db) => {
      const source = await load(db);
      if (!source) return;
      const { task, agent } = source;
      const prompt = extractTitlePromptText(task.full_prompt).trim();
      if (!prompt) return;
      const signal = await new MessagesRepository(db).hasMemorySignal(
        task.task_id,
        task.session_id
      );
      const status = readDiscoAgentLearningStatus(agent.workspace_path);
      const mode = reviewNeeded(prompt, signal, status, id);
      if (mode) {
        const { snapshot } = captureLearning(agent, id);
        return { mode, snapshot, prompt, path: agent.workspace_path };
      }
    });
    if (!context) return;
    checkpoint('授权');
    const route = await resolveCodexCredentialRoute(item.owner as UserID, scope, this.config);
    if (!route.ok) throw new Error('Review credentials unavailable');
    const { mode, snapshot, prompt } = context;
    checkpoint(mode === 'supplement' ? '增量整理' : '全量复盘');
    const result = await runExecutorCommand(
      {
        command: 'codex.review-memory',
        params: { snapshot, ...(mode === 'supplement' ? { prompt } : {}) },
      },
      {
        delegatedHomeKey: route.delegatedHomeKey,
        templateVariables: {
          unix_user: route.delegatedHomeKey ?? undefined,
          user_id: route.userId,
          session_id: item.session,
        },
        ...(route.codexHome
          ? { env: { ...(process.env as Record<string, string>), CODEX_HOME: route.codexHome } }
          : {}),
        timeoutMs: 15 * 60_000,
        sensitiveOutput: true,
        logPrefix: '[AgentLearning]',
      }
    );
    const data = result.data as
      | { plan?: AgentLearningPlan; usage?: Record<string, unknown>[] }
      | undefined;
    const owner = { tenantId: tenant, userId: item.owner };
    for (const usage of data?.usage ?? []) {
      checkpoint('用量记录');
      await recordBackgroundUsage(this.db, owner, usage);
    }
    checkpoint(mode === 'supplement' ? '增量结果校验' : '全量结果校验');
    const plan = data?.plan;
    if (!result.success || !plan || plan.fingerprint !== snapshot.fingerprint)
      throw new Error('Review unavailable');
    checkpoint('写回');
    return scope(async (db) => {
      const current = await load(db);
      if (
        !current ||
        current.agent.workspace_path !== context.path ||
        extractTitlePromptText(current.task.full_prompt).trim() !== prompt
      )
        return;
      return commitLearning(
        current.agent,
        { id, session: item.session, prompt },
        plan,
        mode === 'editorial'
      );
    });
  }
}
