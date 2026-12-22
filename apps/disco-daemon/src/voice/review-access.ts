import {
  eq,
  runWithTenantDatabaseScope,
  select,
  type TenantScopeAwareDatabase,
  users,
} from '@disco/core/db';
import type { KnowledgeOwner, VoiceReviewRequest } from '@disco/core/types';
import { ownsVoice, VoiceHttpError, type VoiceRuntime, workerError } from './runtime.js';

/** This archive is one explicitly configured household in its owning tenant. */
export class VoiceReviewAccess {
  constructor(
    private readonly worker: VoiceRuntime,
    private readonly db: TenantScopeAwareDatabase
  ) {}

  context(owner: KnowledgeOwner) {
    const config = this.worker.config;
    if (!ownsVoice(config, owner.tenantId, owner.userId))
      throw new VoiceHttpError(404, '语音档案未开放');
    const required = config?.reviewApproverUserIds;
    if (
      required?.length !== 2 ||
      new Set(required).size !== 2 ||
      required.some(
        (id) => !/^[A-Za-z0-9_-]{1,128}$/.test(id) || !config?.allowedUserIds.includes(id)
      )
    )
      throw new VoiceHttpError(503, '回看审批尚未配置');
    return { tenantId: owner.tenantId, actorUserId: owner.userId, requiredUserIds: [...required] };
  }

  async names(owner: KnowledgeOwner): Promise<Map<string, string>> {
    const context = this.context(owner);
    const result = new Map<string, string>();
    await runWithTenantDatabaseScope(this.db, owner.tenantId, async (db) => {
      for (const userId of context.requiredUserIds) {
        const user = await select(db, { id: users.user_id, username: users.username })
          .from(users)
          .where(eq(users.user_id, userId))
          .one();
        if (!user) throw new VoiceHttpError(503, '回看审批账号不可用');
        result.set(user.id, user.username.toUpperCase());
      }
    });
    return result;
  }

  async project(
    value: unknown,
    owner: KnowledgeOwner,
    knownNames?: Map<string, string>
  ): Promise<VoiceReviewRequest> {
    const names = knownNames ?? (await this.names(owner));
    const item = value as VoiceReviewRequest;
    if (
      !item ||
      typeof item.id !== 'string' ||
      item.scope !== 'entry' ||
      !Array.isArray(item.decisions) ||
      item.decisions.length !== 2 ||
      item.decisions.some(
        (decision) =>
          !names.has(decision.userId) ||
          (decision.approved !== null && typeof decision.approved !== 'boolean')
      ) ||
      !['pending', 'approved', 'rejected', 'revoked'].includes(item.status)
    )
      throw new VoiceHttpError(502, '回看审批结果无效');
    return {
      id: item.id,
      scope: 'entry',
      requestedBy: item.requestedBy,
      createdAt: item.createdAt,
      status: item.status,
      myDecision: item.myDecision,
      canApprove: names.has(owner.userId),
      decisions: item.decisions.map((decision) => ({
        userId: decision.userId,
        name: names.get(decision.userId)!,
        approved: decision.approved,
      })),
    };
  }

  async check(owner: KnowledgeOwner) {
    const body = this.context(owner);
    // A deleted approver must fail closed even when an old grant exists.
    await this.names(owner);
    const result = (await this.worker.json('/v1/review-access/check', {
      method: 'POST',
      body: JSON.stringify(body),
    })) as { approved?: unknown };
    if (typeof result?.approved !== 'boolean') throw new VoiceHttpError(502, '回看审批结果无效');
    return { approved: result.approved };
  }

  async require(owner: KnowledgeOwner) {
    if (!(await this.check(owner)).approved)
      throw workerError(403);
  }

  async list(owner: KnowledgeOwner) {
    const names = await this.names(owner);
    const result = (await this.worker.json('/v1/review-access/list', {
      method: 'POST',
      body: JSON.stringify(this.context(owner)),
    })) as { items?: unknown[] };
    if (!Array.isArray(result?.items)) throw new VoiceHttpError(502, '回看审批结果无效');
    return {
      items: await Promise.all(result.items.map((item) => this.project(item, owner, names))),
    };
  }

  async request(owner: KnowledgeOwner) {
    return this.project(
      await this.worker.json('/v1/review-access/requests', {
        method: 'POST',
        body: JSON.stringify(this.context(owner)),
      }),
      owner
    );
  }

  async decide(owner: KnowledgeOwner, requestId: string, approved: boolean) {
    const context = this.context(owner);
    if (!context.requiredUserIds.includes(owner.userId))
      throw new VoiceHttpError(403, '只有双方账号可以审批');
    return this.project(
      await this.worker.json(`/v1/review-access/${requestId}/decision`, {
        method: 'POST',
        body: JSON.stringify({ approved, ...context }),
      }),
      owner
    );
  }
}
