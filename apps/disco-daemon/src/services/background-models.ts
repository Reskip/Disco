import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  AppVariableRepository,
  runWithTenantDatabaseScope,
  type TenantScopeAwareDatabase,
} from '@disco/core/db';
import { BadRequest, Forbidden } from '@disco/core/feathers';
import { backgroundModels, defaultModelPlan } from '@disco/core/models';
import type {
  AuthenticatedParams,
  BackgroundModelJob,
  BackgroundModelNotice,
  BackgroundModelPlan,
  CodexModelCatalog,
  TenantID,
} from '@disco/core/types';
import { z } from 'zod';

const modelId = z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/);
const stateSchema = z.object({
  revision: z.string(),
  models: z.array(modelId),
  failed: z.array(modelId),
  pending: z.boolean(),
  previous: z.string().optional(),
});
type State = z.infer<typeof stateSchema>;
const reportSchema = z.object({
  type: z.literal('background_model'),
  job: z.string(),
  revision: z.string(),
  failed: z.array(modelId).min(1),
});
const namespace = 'background-models';
function known(value: unknown): value is BackgroundModelJob {
  return typeof value === 'string' && Object.hasOwn(backgroundModels, value);
}

export class ModelRoutes {
  private states = new Map<BackgroundModelJob, State>();
  private writing = Promise.resolve();
  constructor(
    private db: TenantScopeAwareDatabase,
    private tenant: TenantID
  ) {}
  async load() {
    const rows = await runWithTenantDatabaseScope(this.db, this.tenant, (tx) =>
      new AppVariableRepository(tx).findByNamespace(namespace)
    );
    for (const row of rows)
      if (known(row.key))
        this.states.set(row.key, stateSchema.parse(JSON.parse(row.value_text ?? '')));
  }
  plan(job: BackgroundModelJob): BackgroundModelPlan {
    const state = this.states.get(job);
    return state ? { models: state.models, revision: state.revision } : defaultModelPlan(job);
  }
  // Serialize worker reports and admin choices. A late report from an earlier
  // executor must not roll back a newer setting.
  private update(job: BackgroundModelJob, change: (state: State) => State | undefined) {
    const write = this.writing.then(async () => {
      const state = change(
        this.states.get(job) ?? { ...defaultModelPlan(job), pending: false, failed: [] }
      );
      if (!state) return;
      await runWithTenantDatabaseScope(this.db, this.tenant, (tx) =>
        new AppVariableRepository(tx).set({ namespace, key: job, value: JSON.stringify(state) })
      );
      this.states.set(job, state);
    });
    this.writing = write.catch(() => {});
    return write;
  }
  async report(value: unknown, allowed: readonly BackgroundModelJob[]) {
    const parsed = reportSchema.safeParse(value);
    if (!parsed.success) return;
    const { job, revision, failed } = parsed.data;
    if (!known(job) || !allowed.includes(job)) return;
    await this.update(job, (current) => {
      // A single worker can lose two providers before a new snapshot arrives.
      if (current.revision !== revision && current.previous !== revision) return;
      const offset = failed.indexOf(current.models[0]);
      if (
        offset < 0 ||
        (offset > 0 &&
          failed.slice(0, offset).some((id, i) => current.failed.at(i - offset) !== id))
      )
        return;
      const rejected = failed.slice(offset);
      if (!rejected.every((id, i) => current.models[i] === id)) return;
      const models = current.models.slice(rejected.length);
      console.warn('[background-models]', job, rejected, '=>', models[0] ?? 'unavailable');
      return {
        revision: randomUUID(),
        previous: revision,
        models,
        failed: [...current.failed, ...rejected],
        pending: true,
      };
    });
  }
  private async options(
    job: BackgroundModelJob,
    state: State,
    getCatalog: () => Promise<CodexModelCatalog>
  ) {
    const catalog = await getCatalog().catch(() => undefined);
    const { effort } = backgroundModels[job];
    return catalog?.source === 'dynamic'
      ? catalog.models
          .filter(
            (m) =>
              !m.hidden &&
              modelId.safeParse(m.id).success &&
              !state.failed.includes(m.id) &&
              (!m.supportedReasoningEfforts?.length || m.supportedReasoningEfforts.includes(effort))
          )
          .map((m) => m.id)
      : [];
  }
  async notices(getCatalog: () => Promise<CodexModelCatalog>): Promise<BackgroundModelNotice[]> {
    const notices: BackgroundModelNotice[] = [];
    let found: Promise<CodexModelCatalog> | undefined;
    for (const [job, state] of this.states) {
      if (!state.pending) continue;
      const { label, effort } = backgroundModels[job];
      const options = await this.options(job, state, () => (found ??= getCatalog()));
      notices.push({
        job,
        label,
        effort,
        revision: state.revision,
        failed: state.failed,
        active: state.models[0] ?? null,
        options,
      });
    }
    return notices;
  }
  async choose(job: unknown, data: unknown, getCatalog: () => Promise<CodexModelCatalog>) {
    const input = z.object({ revision: z.string(), model: modelId }).strict().safeParse(data);
    if (!known(job) || !input.success) throw new BadRequest('请选择可用模型');
    const { model, revision } = input.data;
    const state = this.states.get(job);
    if (!state?.pending || state.revision !== revision) return { saved: false };
    if (model !== state.models[0] && !(await this.options(job, state, getCatalog)).includes(model))
      throw new BadRequest('所选模型不可用或不支持当前思考深度');
    let saved = false;
    await this.update(job, (current) => {
      if (current.revision !== revision) return;
      saved = true;
      return {
        failed: current.failed,
        models: [model, ...current.models.filter((m) => m !== model)],
        revision: randomUUID(),
        pending: false,
      };
    });
    return { saved };
  }
}

// Only the daemon makes settings changes. Child processes receive a snapshot and
// can report rejected prefixes on their own pipe, never choose a replacement.
let shared: ModelRoutes | undefined;
export async function configureModelRoutes(db: TenantScopeAwareDatabase, tenant?: TenantID) {
  shared = undefined;
  if (tenant) {
    const routes = new ModelRoutes(db, tenant);
    await routes.load();
    shared = routes;
  }
}
export function modelPlan(job: BackgroundModelJob) {
  return shared?.plan(job) ?? defaultModelPlan(job);
}
export function modelEnvironment(...jobs: BackgroundModelJob[]) {
  return {
    DISCO_BACKGROUND_MODELS: JSON.stringify(
      Object.fromEntries(jobs.map((job) => [job, modelPlan(job)]))
    ),
  };
}
export function receiveModelReport(value: unknown, ...allowed: BackgroundModelJob[]) {
  void shared
    ?.report(value, allowed)
    .catch(() => console.warn('[background-models] 模型切换结果未能保存'));
}
export function watchModelReports(child: ChildProcess, ...allowed: BackgroundModelJob[]) {
  child.on('message', (value) => receiveModelReport(value, ...allowed));
}

export function backgroundModelsService(
  catalog: (params: AuthenticatedParams) => Promise<CodexModelCatalog>
) {
  function admin(params: AuthenticatedParams) {
    if (params.user?.role !== 'superadmin' || params.user._isServiceAccount)
      throw new Forbidden('仅超级管理员可管理后台模型');
    return () => catalog(params);
  }
  return {
    async find(params: AuthenticatedParams) {
      const read = admin(params);
      return shared?.notices(read) ?? [];
    },
    patch(job: unknown, data: unknown, params: AuthenticatedParams) {
      const read = admin(params);
      if (!shared) throw new Forbidden('未启用共享后台模型');
      return shared.choose(job, data, read);
    },
  };
}
