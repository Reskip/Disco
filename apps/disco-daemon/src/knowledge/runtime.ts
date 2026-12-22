import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { resolveDiscoUserWorkspaceDirectory } from '@disco/core';
import {
  type DiscoConfig,
  expandHomePath,
  getDataHome,
  getDiscoHome,
  resolveDataHomeFromConfig,
  resolveMultiTenancyConfig,
  resolveTenantDataRootFromConfig,
  resolveTenantsBaseFolderFromConfig,
  userWorkspacesDirectory,
} from '@disco/core/config';
import {
  and,
  asc,
  assertTenantWritable,
  eq,
  gt,
  MessagesRepository,
  runWithTenantDatabaseScope,
  ScheduleRepository,
  type SessionRow,
  select,
  sessions,
  sessionVersions,
  type TenantScopeAwareDatabase,
  UploadRepository,
  users,
} from '@disco/core/db';
import type {
  KnowledgeEntry,
  KnowledgeEntryDetail,
  KnowledgeLibraryStatus,
  KnowledgeOwner,
  KnowledgePassage,
  KnowledgeSource,
  KnowledgeSummaryBatch,
  KnowledgeSummaryProgress,
  Message,
  Schedule,
  ScheduleID,
  SessionID,
  TenantID,
  Upload,
  UserID,
  UUID,
} from '@disco/core/types';
import { isSessionExecuting } from '@disco/core/types';
import type { BackgroundSchedules } from '../services/background-schedules.js';
import { getUploadStagingStore } from '../utils/upload-staging.js';
import { archiveEvidence } from './archive-evidence.js';
import { due, transcript } from './conversation-delta.js';
import { extractKnowledgeDocument } from './documents.js';
import {
  type ArticlePlan,
  caseRequest,
  conceptCatalog,
  editionVersion,
  losesArticleFeatures,
  prepareArticle,
} from './editorial.js';
import { checkingBatch, evaluateBatch, finishedBatch, type StoredBatch } from './hourly-batch.js';
import { KnowledgeLibrary } from './library.js';
import {
  OpenVikingClient,
  OpenVikingError,
  type OpenVikingIdentity,
  type OpenVikingOptions,
  provisionOpenVikingOwner,
} from './openviking.js';
import { canSummarize, organization, retryDate } from './organization.js';
import { photoCase, photoMaterial } from './photo-illustration.js';
import {
  fuseSearchRanks,
  isExactLookup,
  KnowledgeKeywordIndex,
  type KnowledgeMatch,
  knowledgeSearchEvidence,
  searchableBody,
  searchExcerpt,
  technicalAnchors,
  verifiedSemanticPosition,
} from './search.js';
import {
  ASSISTANT_ONLY_REASON,
  compareHostRolloutSource,
  conversationText,
  discoConversationSource,
  type HostAttachmentReference,
  type HostAttachmentResolution,
  type HostRolloutSource,
  hostArchiveDisplayTitle,
  hostAttachmentProvenance,
  hostRolloutFiles,
  hostRolloutIdentity,
  isAssistantOnlyCodex,
  needsHostTitleRepair,
  readHostRollout,
  resolveHostAttachment,
} from './sources.js';
import { exportHostSqliteThread, hostSqliteThreads } from './sources-sqlite-worker-client.js';
import { publishEvidence, publishNote } from './summary-publication.js';
import {
  inSummaryBatch,
  queuedProgress,
  requestedGenerations,
  type SourceTurn,
  sourceQueue,
} from './summary-queue.js';
import { drainUsage } from './usage.js';
import { readEvidenceArchive, readEvidenceMap } from './verified-uploads.js';

export interface KnowledgeRuntimeConfig {
  enabled?: boolean;
  /** Limit automatic archival to conversations. Explicit library imports remain available. */
  conversationsOnly?: boolean;
  libraryRoot?: string;
  host?: {
    tenantId: string;
    userId: string;
    codexHome: string;
    token: string;
    attachmentRoots?: string[];
    /** Relocated output folders. Only targets within the original session workspace qualify. */
    figureJunctions?: string[];
  };
  openviking?: {
    baseUrl: string;
    identities: OpenVikingIdentity[];
    provisioningKey?: string;
    summary?: OpenVikingOptions['summary'];
  };
  documents?: { pythonExecutable?: string; scriptPath?: string };
}
export interface KnowledgeSearchResult {
  results: Array<{
    entry: KnowledgeEntry;
    excerpt: string;
    score?: number;
    match?: KnowledgeMatch;
  }>;
  engine: 'openviking' | 'local';
}

export function knowledgeConfigPath(dataHome?: string): string {
  return resolve(
    process.env.DISCO_KNOWLEDGE_CONFIG ||
      join(dataHome ?? getDataHome(), 'knowledge', 'runtime.json')
  );
}

/** Operator configuration is outside the published source and never returned to browsers. */
export async function readKnowledgeConfig(): Promise<KnowledgeRuntimeConfig> {
  try {
    const value = JSON.parse(
      (await readFile(knowledgeConfigPath(), 'utf8')).replace(/^\uFEFF/, '')
    );
    if (!value || typeof value !== 'object') throw new Error('知识库配置无效');
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error('无法读取知识库运行配置');
  }
}

const ownerKey = (owner: KnowledgeOwner) => JSON.stringify([owner.tenantId, owner.userId]);

/** One local worker. All database work re-enters a short trusted tenant scope. */
export class KnowledgeRuntime {
  readonly library: KnowledgeLibrary;
  async reportPreview(owner: KnowledgeOwner, id: string, key: string, large: boolean) {
    const hit = /^report-(upl_[a-f0-9-]{36})-([a-f0-9]{64})$/u.exec(key);
    if (!hit) return;
    const detail = await this.library.get(owner, id);
    if (
      !detail ||
      detail.entry.historical ||
      detail.entry.humanEdited ||
      detail.entry.source !== 'disco' ||
      detail.entry.kind !== 'conversation' ||
      !detail.markdown.includes(hit[1])
    )
      return;
    // A valid hash must have been persisted by the archive reader for this owner and exact source revision.
    const linked = (await this.library.snapshot(owner)).some(
      (e) =>
        !e.historical &&
        !e.needsReview &&
        e.edition?.kind === 'article' &&
        e.sourceReferences?.some((r) => r.id === id && r.contentHash === detail.contentHash) &&
        e.edition.paragraphs.some(
          (p) =>
            p.image?.id === id &&
            p.image.attachmentId === key &&
            p.citations.some((c) => c.id === id)
        )
    );
    if (!linked) return;
    return readEvidenceMap(this.db, owner, detail.entry.sourceId, hit[1], hit[2], large);
  }
  private readonly keywordIndex = new KnowledgeKeywordIndex();
  readonly engine?: OpenVikingClient;
  private managed = false;
  private readonly plans = new Map<string, Schedule>();
  private readonly loadingPlans = new Map<string, Promise<Schedule>>();
  private readonly directoryDue = new Map<string, number>();
  private archiveReady = new Set<string>();
  private recoveredSummaryOwners = new Set<string>();
  private activeIndex = new Map<string, string>();
  private activeSummary = new Map<string, string>();
  private activeSource = new Map<string, string>();
  private activeArticle = new Map<string, string>();
  private lastSummaryRun = new Map<string, string>();
  private activeSummaryProgress = new Map<string, KnowledgeSummaryProgress>();
  private keywordWarmups = new Map<string, Promise<void>>();
  private keywordWarmedAt = new Map<string, number>();
  private stopped = true;
  private archiveAbort = new AbortController();
  private states = new Map<string, NonNullable<KnowledgeLibraryStatus['sync']>>();
  private engineStates = new Map<string, NonNullable<KnowledgeLibraryStatus['engine']>>();
  private engineProbes = new Map<string, Promise<void>>();
  private engineCheckedAt = new Map<string, number>();
  private checkpoints = new Map<string, string>();
  private hostAttachmentCheckpoints = new Map<string, number>();
  private transcriptCheckpoints = new Map<string, { signature: string; scannedAt: number }>();
  private knownOwners = new Map<string, KnowledgeOwner>();
  private lastSummaryAt = 0;
  private editorialTurn = new Set<string>();
  private lastSourceTurn = new Map<string, SourceTurn>();
  private summaryOwnerCursor = 0;
  private readonly batchRecords = new Map<string, StoredBatch>();
  private readonly batchViews = new Map<string, KnowledgeSummaryBatch>();
  private readonly batchWait = new Map<string, 'indexing' | 'retry'>();
  private readonly checkingOwners = new Map<string, Promise<void>>();
  private readonly conversationRequests = new Set<string>();
  private readonly requestedOwners = new Set<string>();
  private readonly activeManual = new Set<string>();
  private workerBusy = false;
  private dispatchingOwner?: string;
  private provisioning = new Map<string, Promise<OpenVikingIdentity | undefined>>();
  private configurationWrite: Promise<void> = Promise.resolve();
  private purged = new Set<string>();
  private sourceFailures = new Map<string, Set<string>>();

  readonly paths: ReturnType<typeof knowledgePaths>;
  constructor(
    readonly settings: KnowledgeRuntimeConfig,
    private readonly db: TenantScopeAwareDatabase,
    private readonly config: DiscoConfig
  ) {
    this.paths = knowledgePaths(config);
    this.library = new KnowledgeLibrary(
      resolve(settings.libraryRoot || join(this.paths.dataHome, 'knowledge', 'library')),
      {
        previewQueue: (owner, entries, articles) => this.previewQueue(owner, entries, articles),
        ownerRoot: (owner) =>
          join(
            resolveDiscoUserWorkspaceDirectory(this.paths.worktrees(owner.tenantId), owner.userId),
            '.disco',
            'knowledge',
            'library'
          ),
      }
    );
    if (settings.openviking) {
      this.engine = new OpenVikingClient({
        baseUrl: settings.openviking.baseUrl,
        indexRoot: settings.conversationsOnly ? 'conversations-v2' : 'entries',
        summary: settings.openviking.summary,
        resolveIdentity: (owner) => this.resolveIndexIdentity(owner),
      });
    }
  }

  private async resolveIndexIdentity(
    owner: KnowledgeOwner
  ): Promise<OpenVikingIdentity | undefined> {
    const config = this.settings.openviking;
    if (!config) return undefined;
    const found = config.identities.find(
      (identity) => ownerKey(identity.owner) === ownerKey(owner)
    );
    if (found) return found;
    if (!config.provisioningKey) return undefined;
    const key = ownerKey(owner);
    const inflight = this.provisioning.get(key);
    if (inflight) return inflight;
    const work = (async () => {
      const identity = await provisionOpenVikingOwner(
        config.baseUrl,
        config.provisioningKey!,
        owner
      );
      config.identities.push(identity);
      this.configurationWrite = this.configurationWrite
        .catch(() => undefined)
        .then(async () => {
          const path = this.paths.configPath;
          await mkdir(dirname(path), { recursive: true });
          const temporary = `${path}.partial`;
          await writeFile(temporary, JSON.stringify(this.settings, null, 2), { mode: 0o600 });
          await rename(temporary, path);
        });
      await this.configurationWrite;
      return identity;
    })();
    this.provisioning.set(key, work);
    try {
      return await work;
    } finally {
      this.provisioning.delete(key);
    }
  }

  observe(owner: KnowledgeOwner): void {
    this.knownOwners.set(ownerKey(owner), owner);
    this.warmKeywords(owner);
    this.probeEngine(owner);
  }

  private recordEngineState(
    owner: KnowledgeOwner,
    state: NonNullable<KnowledgeLibraryStatus['engine']>
  ): void {
    const key = ownerKey(owner);
    this.engineStates.set(key, state);
    this.engineCheckedAt.set(key, Date.now());
  }

  private probeEngine(owner: KnowledgeOwner): void {
    const key = ownerKey(owner);
    if (
      this.stopped ||
      !this.engine?.probe ||
      this.engineProbes.has(key) ||
      Date.now() - (this.engineCheckedAt.get(key) ?? 0) < 60_000
    )
      return;
    const observed = this.engineStates.get(key);
    this.engineCheckedAt.set(key, Date.now());
    const work = Promise.resolve()
      .then(() => {
        if (!this.stopped) return this.engine!.probe(owner);
      })
      .then(() => {
        // A search/index operation can finish while health is in flight. Its newer
        // success/failure is more informative than this earlier connectivity check.
        if (!this.stopped && this.engineStates.get(key) === observed)
          this.recordEngineState(owner, { status: 'ready' });
      })
      .catch(() => {
        if (!this.stopped && this.engineStates.get(key) === observed)
          this.recordEngineState(owner, {
            status: 'unavailable',
            message: '语义索引暂不可用，本地文字检索可用',
          });
      })
      .finally(() => this.engineProbes.delete(key));
    this.engineProbes.set(key, work);
  }

  private warmKeywords(owner: KnowledgeOwner): void {
    const key = ownerKey(owner);
    if (
      this.stopped ||
      this.keywordWarmups.has(key) ||
      Date.now() - (this.keywordWarmedAt.get(key) ?? 0) < 30_000
    )
      return;
    const work = (async () => {
      const entries = (await this.library.snapshot(owner)).filter(
        (entry) => !entry.historical && !entry.needsReview
      );
      await this.keywordIndex.warm(
        key,
        entries,
        new Set(entries.map((entry) => entry.id)),
        (id) => this.library.get(owner, id),
        () => !this.stopped
      );
      this.keywordWarmedAt.set(key, Date.now());
    })()
      .catch(() => undefined)
      .finally(() => this.keywordWarmups.delete(key));
    this.keywordWarmups.set(key, work);
  }

  private readonly usageWrites = new Map<string, Promise<void>>();
  private flushUsage(owner: KnowledgeOwner) {
    const config = this.settings.openviking?.summary?.configPath;
    if (!config) return;
    const key = ownerKey(owner);
    const work = (this.usageWrites.get(key) ?? Promise.resolve())
      .then(() => drainUsage(this.db, owner, config))
      .catch(() => console.warn('[knowledge] 用量写入待重试'));
    this.usageWrites.set(key, work);
    return work;
  }

  private get paused() {
    const config = this.settings.openviking?.summary?.configPath;
    return !!config && existsSync(join(dirname(config), 'wiki-summary.paused'));
  }

  private async sessionRow(owner: KnowledgeOwner, id: string) {
    return runWithTenantDatabaseScope(this.db, owner.tenantId, (db) =>
      select(db)
        .from(sessions)
        .where(and(eq(sessions.session_id, id), eq(sessions.created_by, owner.userId)))
        .one()
    ) as Promise<SessionRow | undefined>;
  }

  // A new turn can arrive between the hourly snapshot and a model call.
  // Recheck the live transcript both before spending and before committing.
  private async currentConversation(owner: KnowledgeOwner, entry: KnowledgeEntry) {
    if (
      entry.source !== 'disco' ||
      !entry.sourceUrl ||
      entry.humanEdited ||
      !this.transcriptCheckpoints.has(`${ownerKey(owner)}:${entry.sourceId}`)
    )
      return this.library.get(owner, entry.id);
    const session = await this.sessionRow(owner, entry.sourceId);
    if (!session) {
      await this.library.unlinkSession(owner, entry.id);
      return null;
    }
    return this.syncConversation(owner, session);
  }

  private async syncConversation(owner: KnowledgeOwner, session: SessionRow) {
    const messages: Message[] = [];
    for (let skip = 0; ; skip += 100) {
      const result = await runWithTenantDatabaseScope(this.db, owner.tenantId, (db) =>
        new MessagesRepository(db).findPage({
          sessionId: session.session_id as SessionID,
          ownerSessionUserId: owner.userId as UserID,
          limit: 100,
          skip,
          sort: { index: 1 },
        })
      );
      messages.push(...(result.data as Message[]));
      if (!result.data.length || skip + result.data.length >= result.total) break;
    }
    return this.library.upsertSource(
      owner,
      discoConversationSource({
        id: session.session_id,
        title: session.data.title || session.data.description || '未命名会话',
        updatedAt: new Date(session.updated_at ?? session.created_at).toISOString(),
        messages,
        activity: {
          archived:
            session.archived && (!session.archived_reason || session.archived_reason === 'manual'),
          busy: isSessionExecuting(session),
        },
      })
    );
  }

  async passage(
    owner: KnowledgeOwner,
    id: string,
    version: string,
    start: number,
    end: number,
    cursor?: number
  ): Promise<KnowledgePassage | undefined> {
    if (
      !/^kb_[0-9a-f]{64}$/.test(id) ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end <= start
    )
      return;
    const source = await this.library.get(owner, id);
    if (
      source?.entry.kind !== 'conversation' ||
      source.entry.historical ||
      source.contentHash !== version ||
      end > source.markdown.length
    )
      return;
    const { entry, markdown } = source;
    const turns = transcript(markdown);
    const visible = turns.filter((t) => t.key);
    const hit = visible.find((t) => t.end > start && t.body < end);
    if (!hit) return;
    const focus = visible.indexOf(hit);
    const initial = Math.max(0, focus - 3);
    const from = cursor ?? initial;
    if (!Number.isSafeInteger(from) || from < 0 || from >= visible.length) return;
    const until = from < initial ? Math.min(initial, from + 7) : from + 7;
    const slice = visible.slice(from, until);
    const result: KnowledgePassage = {
      mode: entry.source === 'codex' ? 'codex' : 'snapshot',
      title: entry.title,
      earlier: from ? Math.max(0, from - 7) : undefined,
      later: until < visible.length ? until : undefined,
      messages: slice.map((turn) => ({
        role: turn.role,
        at: turn.at,
        text: markdown.slice(turn.body, turn.end),
        highlight:
          start < turn.end && end > turn.body
            ? [Math.max(start - turn.body, 0), Math.min(end, turn.end) - turn.body]
            : undefined,
      })),
    };
    if (entry.source === 'disco' && entry.sourceUrl && !entry.humanEdited) {
      const session = await this.sessionRow(owner, entry.sourceId);
      if (!session) return result;
      const page = await runWithTenantDatabaseScope(this.db, owner.tenantId, (db) =>
        new MessagesRepository(db).findPage({
          sessionId: session.session_id as SessionID,
          ownerSessionUserId: owner.userId as UserID,
          limit: 1,
          skip: turns.indexOf(hit),
          sort: { index: 1 },
        })
      );
      const msg = page.data[0] as Message | undefined;
      if (
        msg &&
        msg.role === hit.role &&
        msg.timestamp === hit.at &&
        conversationText(msg.content).trim() === markdown.slice(hit.body, hit.end)
      ) {
        result.mode = session.archived ? 'archive' : 'session';
        result.sessionId = session.session_id;
        result.messageId = msg.message_id;
      }
    }
    return result;
  }

  async requestConversation(owner: KnowledgeOwner, id: string) {
    await this.assertWritable(owner);
    const session = await this.sessionRow(owner, id);
    if (!session) return 'unavailable';
    if (isSessionExecuting(session)) return 'busy';
    const source = await this.syncConversation(owner, session);
    if (!source) return 'unavailable';
    const result = await this.library.requestConversation(owner, source.entry.id);
    if (result === 'queued') {
      this.conversationRequests.add(ownerKey(owner));
      await this.checkBatch(owner);
    }
    return result;
  }

  async assertWritable(owner: KnowledgeOwner): Promise<void> {
    await runWithTenantDatabaseScope(this.db, owner.tenantId, async (db) => {
      const user = await select(db, { id: users.user_id })
        .from(users)
        .where(eq(users.user_id, owner.userId))
        .one();
      if (!user) throw new Error('知识库用户不存在');
      await assertTenantWritable(db, owner.tenantId);
    });
  }

  async status(
    owner: KnowledgeOwner,
    snapshot?: KnowledgeLibraryStatus
  ): Promise<KnowledgeLibraryStatus> {
    this.observe(owner);
    const sync = this.states.get(ownerKey(owner)) || {
      state: 'idle' as const,
      message: '等待后台同步',
    };
    const failures = this.sourceFailures.get(ownerKey(owner))?.size ?? 0;
    const status = snapshot ?? (await this.library.status(owner));
    if (status.processing) {
      const key = ownerKey(owner);
      status.processing.index.active = this.activeIndex.get(key);
      const { summary } = status.processing;
      summary.active = this.activeSummary.get(key);
      summary.activeArticleTitle = this.activeArticle.get(key);
      summary.lastRunAt = this.lastSummaryRun.get(key);
      summary.progress = this.activeSummaryProgress.get(key);
      const batch = this.batchViews.get(key);
      if (
        batch &&
        !this.paused &&
        !this.pausedFor(key) &&
        !this.stopped &&
        this.engine &&
        !this.activeManual.has(key)
      ) {
        summary.batch = { ...batch };
        if (batch.state === 'running' && summary.active && batch.pending > 0) {
          summary.batch.processing = 1;
          summary.batch.pending--;
          summary.batch.current = shortLabel(summary.activeArticleTitle ?? summary.active);
          summary.batch.next = summary.batch.pending ? summary.queue?.[0]?.title : undefined;
        }
      }
      if (this.activeSummary.has(key)) summary.state = 'running';
      else if (
        this.stopped ||
        this.paused ||
        this.pausedFor(key) ||
        !this.engine ||
        !this.settings.openviking?.summary
      )
        summary.state = 'paused';
      else if (!this.archiveReady.has(key)) summary.state = 'archiving';
      else if (batch && batch.state !== 'running') summary.state = 'idle';
      else if (batch && this.batchWait.has(key)) summary.state = this.batchWait.get(key);
      else if (!summary.pending && !batch) summary.state = summary.failed ? 'retry' : 'idle';
      else if (summary.pending > 0 && summary.pending === summary.sources?.waitingForIndex)
        summary.state = 'indexing';
      else {
        summary.state = 'queued';
        // Expose only the shared worker's availability, never another owner's activity.
        summary.queueReason = this.activeSummary.size
          ? 'busy'
          : Date.now() - this.lastSummaryAt < 60_000
            ? 'interval'
            : 'scheduled';
      }
      if (batch && !this.activeManual.has(key)) {
        const next = summary.batch?.next;
        summary.queue = next
          ? [summary.queue?.find((q) => q.title === next) ?? { action: 'analyze', title: next }]
          : [];
      }
      summary.message = this.archiveReady.has(key)
        ? '已建立索引的资料会分批整理，失败项单独重试'
        : '首次归档尚未完成，自动整理将在归档完成后开始';
    }
    return {
      ...status,
      sync: failures
        ? { ...sync, message: `${sync.message}；${failures} 项暂无法读取，将自动重试` }
        : sync,
      engine: this.engineStates.get(ownerKey(owner)) || {
        status: this.engine ? 'unavailable' : 'disabled',
        message: this.engine
          ? '语义索引正在连接，本地文字检索可用'
          : '本地文字检索可用，语义索引尚未配置',
      },
    };
  }

  async search(
    owner: KnowledgeOwner,
    input: {
      query: string;
      source?: KnowledgeSource;
      entryIds?: string[];
      limit?: number;
    }
  ): Promise<KnowledgeSearchResult> {
    this.observe(owner);
    const limit = Math.max(1, Math.min(20, input.limit ?? 8));
    if (!input.query.trim() || (input.entryIds && input.entryIds.length === 0))
      return { results: [], engine: 'local' };
    const allEntries = (await this.library.snapshot(owner)).filter(
      (entry) => !entry.historical && !entry.needsReview
    );
    const selected = input.entryIds ? new Set(input.entryIds) : undefined;
    const entries = allEntries.filter(
      (entry) =>
        (selected ? selected.has(entry.id) : entry.edition?.kind !== 'case') &&
        (!input.source || entry.source === input.source)
    );
    if (!entries.length) return { results: [], engine: 'local' };
    const allowed = new Set(entries.map((entry) => entry.id));
    const exact = isExactLookup(input.query) || technicalAnchors(input.query).length > 0;
    const keywordWork = this.keywordIndex.search(
      ownerKey(owner),
      entries,
      new Set(allEntries.map((entry) => entry.id)),
      input.query,
      (id) => this.library.get(owner, id),
      40
    );
    const semanticWork = (async () => {
      if (!this.engine || exact) return [];
      try {
        const hits = await this.engine.search(owner, {
          query: input.query,
          limit: 40,
          // Apply source and explicit ID scopes before vector retrieval, so
          // out-of-scope chunks cannot crowd out all relevant candidates.
          documentIds:
            selected || input.source || entries.length !== allEntries.length
              ? [...allowed]
              : undefined,
        });
        this.recordEngineState(owner, { status: 'ready' });
        return hits.filter((hit) => allowed.has(hit.id));
      } catch {
        this.recordEngineState(owner, {
          status: 'unavailable',
          message: '语义检索暂不可用，已使用本地文字检索',
        });
        return [];
      }
    })();
    const [semantic, keyword] = await Promise.all([semanticWork, keywordWork]);
    const semanticById = new Map(semantic.map((hit) => [hit.id, hit]));
    const keywordIds = new Set(keyword.map((hit) => hit.id));
    const candidates = new Map<string, KnowledgeSearchResult['results'][number]>();
    const validSemantic = new Set<string>();
    const validKeyword = new Set<string>();
    const keywordWeights = new Map<string, number>();
    for (const id of new Set([...semanticById.keys(), ...keywordIds])) {
      const detail = await this.library.get(owner, id);
      if (
        !detail ||
        detail.entry.historical ||
        detail.entry.needsReview ||
        (input.source && detail.entry.source !== input.source)
      )
        continue;
      const evidence = knowledgeSearchEvidence(detail, input.query);
      if (!evidence.technical) continue;
      const hit = semanticById.get(id);
      let position = hit ? verifiedSemanticPosition(detail.markdown, hit.excerpt) : undefined;
      if (
        position !== undefined &&
        !searchableBody(detail)
          .slice(position, position + hit!.excerpt.length)
          .trim()
      )
        position = undefined;
      const lexical = keywordIds.has(id) && evidence.matched > 0;
      // An unparsed image/archive has only filename metadata; it cannot provide
      // semantic evidence about its actual contents.
      if (detail.entry.kind === 'document' && detail.entry.parseStatus !== 'parsed' && !lexical)
        continue;
      // Stale or fabricated provider text never becomes a quoted source. A
      // changed human note can still be returned by current keyword evidence.
      if (position === undefined && !lexical) continue;
      if (position !== undefined) validSemantic.add(id);
      if (lexical) {
        validKeyword.add(id);
        keywordWeights.set(id, evidence.keywordWeight);
      }
      const match = detail.entry;
      candidates.set(id, {
        entry: match.edition?.wikiHtml
          ? {
              ...match,
              edition: { ...match.edition, wikiHtml: undefined, wikiCitations: undefined },
            }
          : match,
        ...searchExcerpt(
          detail,
          input.query,
          position !== undefined ? (lexical ? 'hybrid' : 'semantic') : 'keyword',
          position !== undefined ? { position, length: hit!.excerpt.length } : undefined
        ),
      });
    }
    const results = fuseSearchRanks(
      semantic.map((hit) => hit.id).filter((id) => validSemantic.has(id)),
      keyword.map((hit) => hit.id).filter((id) => validKeyword.has(id)),
      keywordWeights
    )
      .slice(0, limit)
      .map(({ id, score }) => ({ ...candidates.get(id)!, score }));
    return { results, engine: validSemantic.size ? 'openviking' : 'local' };
  }

  async remove(owner: KnowledgeOwner, id: string): Promise<boolean> {
    const removed = await this.library.remove(owner, id);
    if (removed) {
      await this.purgeDeleted(owner);
    }
    return removed;
  }

  private async purgeDeleted(owner: KnowledgeOwner): Promise<void> {
    const { deleted, entries } = await this.library.inventory(owner);
    let changed = false;
    for (const entry of entries) {
      if (entry.derivedFrom && deleted.has(entry.derivedFrom.entryId) && !entry.humanEdited) {
        if (await this.library.remove(owner, entry.id, { derivedOnly: true })) {
          deleted.add(entry.id);
          changed = true;
        }
      }
    }
    if (!this.engine) return;
    for (const id of deleted) {
      const key = `${ownerKey(owner)}:${id}`;
      if (this.purged.has(key)) continue;
      try {
        await this.engine.delete(owner, id);
        this.purged.add(key);
      } catch {
        return;
      }
    }
    for (const entry of changed ? await this.library.snapshot(owner) : entries) {
      const key = `obsolete:${ownerKey(owner)}:${entry.id}`;
      if (!entry.historical && !entry.needsReview) {
        this.purged.delete(key);
        continue;
      }
      if (this.purged.has(key)) continue;
      try {
        // A new source version can reuse this article's stable id.
        if (entry.edition) await this.engine.evictIndex(owner, entry.id);
        else await this.engine.delete(owner, entry.id);
        this.purged.add(key);
      } catch {
        return;
      }
    }
  }

  start(jobs?: BackgroundSchedules): void {
    if (!this.stopped || this.settings.enabled === false) return;
    this.stopped = false;
    this.archiveAbort = new AbortController();
    // Without a scheduler this is a manually driven runtime (e.g. a single-pass import).
    this.managed = !!jobs;
    if (!jobs) return;
    jobs.register(
      'archive',
      '知识库会话同步',
      30_000,
      () => this.runOnce(false),
      3000,
      () => this.stop()
    );
    if (!this.engine) return;
    jobs.register('index', '知识库索引队列', 3000, () => this.runIndexOnce(), 4000);
    if (this.settings.openviking?.summary)
      jobs.register('summary', '知识库整理队列', 15_000, () => this.runSummaryOnce(), 8000);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.archiveAbort.abort();
    const [cancel] = await Promise.allSettled([
      this.engine?.cancelPending?.(),
      ...this.keywordWarmups.values(),
      ...this.engineProbes.values(),
    ]);
    this.keywordIndex.clear();
    this.keywordWarmedAt.clear();
    if (cancel.status === 'rejected') throw cancel.reason;
  }

  // The first authenticated visit and the background archive pass may race.
  // Registration is cheap. Admission still waits for the owner's archive to be ready.
  async ensureSchedule(owner: KnowledgeOwner): Promise<void> {
    const key = ownerKey(owner);
    if (
      !this.managed ||
      this.stopped ||
      !this.settings.openviking?.summary ||
      !this.engine ||
      this.plans.has(key)
    )
      return;
    await this.assertWritable(owner);
    if (this.stopped) return;
    await this.planFor(owner);
    this.knownOwners.set(key, owner);
  }

  private async planFor(owner: KnowledgeOwner) {
    const key = ownerKey(owner);
    const inflight = this.loadingPlans.get(key);
    if (inflight) return inflight;
    const pending = this.loadPlan(owner);
    this.loadingPlans.set(key, pending);
    try {
      return await pending;
    } finally {
      this.loadingPlans.delete(key);
    }
  }

  private async loadPlan(owner: KnowledgeOwner) {
    const key = ownerKey(owner);
    const known = this.plans.get(key);
    const row = await runWithTenantDatabaseScope(this.db, owner.tenantId, async (db) => {
      const repo = new ScheduleRepository(db);
      const prior = known
        ? await repo.findById(known.schedule_id)
        : (await repo.findAll({ created_by: owner.userId as UUID })).find(
            (x) => x.agentic_tool_config.background === 'knowledge'
          );
      if (prior) {
        if (
          prior.created_by !== owner.userId ||
          prior.agentic_tool_config.background !== 'knowledge'
        )
          throw new Error('Invalid knowledge schedule');
        return prior;
      }
      // Respect the last completed check when adopting an existing library.
      const batch = await this.library.loadBatch(owner);
      const next = batch && batch.state !== 'running' ? Date.parse(batch.nextCheckAt) : NaN;
      return repo.create({
        created_by: owner.userId as UUID,
        name: '知识百科整理',
        prompt: '检查新增和变更的会话',
        cron_expression: '0 * * * *',
        timezone_mode: 'utc',
        enabled: true,
        next_run_at: Number.isFinite(next) ? next : Date.now(),
        agent_id: null,
        allow_concurrent_runs: false,
        agentic_tool_config: { agentic_tool: 'codex', background: 'knowledge' },
      });
    });
    this.plans.set(key, row);
    return row;
  }

  private async setCursor(
    owner: KnowledgeOwner,
    times: Pick<Schedule, 'next_run_at' | 'last_run_at'>
  ) {
    const key = ownerKey(owner);
    const row = this.plans.get(key);
    if (!row) return;
    this.plans.set(
      key,
      await runWithTenantDatabaseScope(this.db, owner.tenantId, (db) =>
        new ScheduleRepository(db).update(row.schedule_id, times)
      )
    );
  }

  // Only SchedulerService can admit a new unattended batch. Pollers can
  // continue a frozen one, and explicit requests do not need to wait an hour.
  async runScheduledCheck(owner: KnowledgeOwner, id: ScheduleID) {
    const key = ownerKey(owner);
    if (
      !this.managed ||
      this.stopped ||
      !this.settings.openviking?.summary ||
      !this.engine ||
      !this.plans.has(key) ||
      !this.archiveReady.has(key) ||
      this.states.get(key)?.state !== 'idle' ||
      this.checkingOwners.has(key)
    )
      return;
    await this.assertWritable(owner);
    const plan = await this.planFor(owner);
    const now = Date.now();
    if (plan.schedule_id !== id || !plan.enabled || (plan.next_run_at ?? 0) > now) return;
    if (this.paused) return;
    await this.checkBatch(owner, true, false, true);
    const batch = this.batchRecords.get(key);
    if (!batch) return;
    const next = batch.state === 'running' ? now + 3_600_000 : Date.parse(batch.nextCheckAt);
    await this.setCursor(owner, { last_run_at: now, next_run_at: next });
  }

  async runOnce(includeDerived = true): Promise<void> {
    const tenancy = resolveMultiTenancyConfig(this.config);
    if (tenancy.mode === 'static') {
      const owners = (await runWithTenantDatabaseScope(this.db, tenancy.static_tenant_id, (db) =>
        select(db, { id: users.user_id }).from(users).all()
      )) as Array<{ id: string }>;
      for (const owner of owners)
        this.observe({ tenantId: tenancy.static_tenant_id, userId: owner.id });
    }
    // Register all owners before doing potentially lengthy per-owner imports.
    // required_from_auth mode discovers owners only through authenticated requests.
    for (const owner of this.knownOwners.values()) {
      if (this.stopped) break;
      await this.ensureSchedule(owner).catch(() => {
        // Deleted or temporarily read-only owners are handled by the sync pass.
      });
    }
    for (const owner of this.knownOwners.values()) {
      if (this.stopped) break;
      const state: NonNullable<KnowledgeLibraryStatus['sync']> = {
        state: 'running',
        message: '正在同步会话与资料',
        processed: 0,
        intervalSeconds: 30,
        lastCompletedAt: this.states.get(ownerKey(owner))?.lastCompletedAt,
      };
      this.states.set(ownerKey(owner), state);
      this.sourceFailures.set(ownerKey(owner), new Set());
      try {
        const exists = await runWithTenantDatabaseScope(this.db, owner.tenantId, (db) =>
          select(db, { id: users.user_id }).from(users).where(eq(users.user_id, owner.userId)).one()
        );
        if (!exists) {
          const key = ownerKey(owner);
          this.knownOwners.delete(key);
          const config = this.settings.openviking;
          if (config)
            config.identities = config.identities.filter((entry) => ownerKey(entry.owner) !== key);
          this.plans.delete(key);
          this.batchRecords.delete(key);
          this.batchViews.delete(key);
          this.batchWait.delete(key);
          this.requestedOwners.delete(key);
          this.archiveReady.delete(key);
          this.directoryDue.delete(key);
          this.states.delete(key);
          continue;
        }
        await this.assertWritable(owner);
        if (
          !this.recoveredSummaryOwners.has(ownerKey(owner)) &&
          !this.activeSummary.has(ownerKey(owner))
        ) {
          await this.library.recoverSummaryProgress(owner);
          this.recoveredSummaryOwners.add(ownerKey(owner));
        }
        await this.library.reconcile(owner);
        const existing = new Map(
          (await this.library.snapshot(owner)).map((entry) => [
            `${entry.source}:${entry.sourceId}`,
            entry,
          ])
        );
        for (const entry of existing.values()) {
          if (this.stopped) break;
          if (
            entry.source !== 'codex' ||
            entry.kind !== 'conversation' ||
            entry.historical ||
            entry.humanEdited ||
            (entry.titleProjectionVersion ?? 0) >= 1 ||
            !needsHostTitleRepair(entry.title, entry.sourceId)
          )
            continue;
          const detail = await this.library.get(owner, entry.id);
          if (!detail) continue;
          const title = hostArchiveDisplayTitle(
            detail.markdown,
            entry.sourceId,
            detail.entry.title
          );
          if (
            await this.library.repairImportedTitle(
              owner,
              entry.id,
              detail.contentHash,
              detail.entry.title,
              title
            )
          ) {
            entry.title = title ?? entry.title;
            entry.titleProjectionVersion = 1;
          }
        }
        await this.importDisco(owner, existing, state);
        if (this.settings.host && ownerKey(this.settings.host) === ownerKey(owner)) {
          await this.importHost(owner, this.settings.host, existing, state);
        }
        this.archiveReady.add(ownerKey(owner));
        if (this.settings.openviking?.summary && this.engine && !this.stopped) {
          const key = ownerKey(owner);
          const all = [...existing.values()];
          if (
            this.settings.conversationsOnly &&
            !this.directoryDue.has(key) &&
            all.some((e) => e.edition?.kind === 'article') &&
            (await this.library.pendingTopics(owner, all))
          )
            this.directoryDue.set(key, Date.now());
          if (all.some((e) => e.conversation?.requested))
            this.conversationRequests.add(ownerKey(owner));
          if ([...existing.values()].some(isManualRequest))
            this.requestedOwners.add(ownerKey(owner));
          if (this.managed) await this.planFor(owner);
          await this.checkBatch(owner, true);
        }
        if (!this.stopped)
          this.states.set(ownerKey(owner), {
            state: 'idle',
            message: '会话与资料已同步',
            processed: state.processed,
            lastCompletedAt: new Date().toISOString(),
            intervalSeconds: 30,
            nextRunAt: new Date(Date.now() + 30_000).toISOString(),
          });
      } catch {
        this.states.set(ownerKey(owner), {
          state: 'error',
          message: '部分资料尚未同步，后台将继续重试',
          processed: state.processed,
        });
      }
    }
    if (includeDerived) {
      await this.runIndexOnce();
      await this.runSummaryOnce();
    }
  }

  async runIndexOnce(): Promise<void> {
    for (const owner of this.knownOwners.values()) {
      if (this.stopped) break;
      const state = this.states.get(ownerKey(owner));
      if (!state) continue;
      try {
        await this.assertWritable(owner);
        await this.purgeDeleted(owner);
        // Extraction runs independently of archive polling and model generation.
        const unparsed = (await this.library.snapshot(owner)).filter(
          (entry) =>
            entry.kind === 'document' &&
            !entry.historical &&
            entry.attachments?.some((file) => file.id) &&
            (!entry.parseStatus ||
              entry.parseStatus === 'pending' ||
              (entry.parseStatus === 'unsupported' &&
                ['.gpx', '.kml'].includes(
                  extname(entry.attachments.at(-1)?.name ?? '').toLowerCase()
                )) ||
              (entry.parseStatus === 'error' &&
                entry.parseRetryable !== false &&
                (!entry.parseRetryAt || Date.parse(entry.parseRetryAt) <= Date.now())))
        );
        for (const entry of unparsed.slice(0, 10)) {
          if (this.stopped) return;
          await extractKnowledgeDocument(
            this.library,
            owner,
            entry.id,
            this.settings.documents
          ).catch(() => undefined);
        }
        await this.indexOwner(owner).catch(() => undefined);
      } catch {}
    }
  }

  private async checkBatch(
    owner: KnowledgeOwner,
    justSynced = false,
    indexed = false,
    scheduled = false
  ): Promise<void> {
    const key = ownerKey(owner);
    if (!this.archiveReady.has(key) || this.stopped) return;
    const existing = this.checkingOwners.get(key);
    if (existing) return existing;
    const task = (async () => {
      let record = this.batchRecords.get(key);
      if (!record) {
        record = await this.library.loadBatch(owner);
        if (record) this.batchRecords.set(key, record);
      }
      if (
        this.managed &&
        !this.conversationRequests.has(key) &&
        !(record?.state === 'running' && record.manual)
      ) {
        if (!this.plans.get(key)?.enabled || this.paused) return;
        if (!scheduled && record?.state !== 'running') {
          if (record) this.batchViews.set(key, finishedBatch(record));
          return;
        }
      }
      if (record?.state === 'running' && this.batchViews.get(key)?.state === 'running') {
        if (this.activeSummary.has(key) || this.dispatchingOwner === key) return;
        if (!justSynced && !indexed && !this.conversationRequests.has(key)) return;
        const refreshed = await this.refreshBatch(owner, justSynced);
        // Close a stalled batch before admitting new work. The explicitly
        // deferred items retain their retry deadlines in the source receipts.
        if (
          (this.managed && !scheduled) ||
          record.manual ||
          !justSynced ||
          !this.batchWait.has(key) ||
          Date.now() - Date.parse(record.checkedAt) < 3_600_000 ||
          refreshed.view.state !== 'running'
        )
          return;
        const frozen = refreshed.view;
        const closed: StoredBatch = {
          state: 'completed',
          checkedAt: record.checkedAt,
          completedAt: new Date().toISOString(),
          total: frozen.total,
          skipped: frozen.total - frozen.completed,
          added: frozen.added,
          updated: frozen.updated,
          nextCheckAt: new Date().toISOString(),
        };
        await this.library.saveBatch(owner, closed);
        this.batchRecords.set(key, closed);
        record = closed;
      }
      const manual = this.conversationRequests.has(key);
      if (
        !manual &&
        record &&
        record.state !== 'running' &&
        Date.parse(record.nextCheckAt) > Date.now()
      ) {
        this.batchViews.set(key, finishedBatch(record));
        return;
      }
      // The model dispatcher must not declare an empty hour from a stale archive.
      if (
        !manual &&
        record &&
        record.state !== 'running' &&
        this.settings.openviking?.summary &&
        !justSynced
      )
        return;
      this.batchViews.set(key, checkingBatch(Date.now()));
      await this.refreshBatch(owner);
    })();
    this.checkingOwners.set(key, task);
    try {
      await task;
    } finally {
      this.checkingOwners.delete(key);
    }
  }

  private async refreshBatch(
    owner: KnowledgeOwner,
    localReceipts = false
  ): Promise<ReturnType<typeof evaluateBatch>> {
    const key = ownerKey(owner);
    const prior = this.batchRecords.get(key);
    const snapshot = await this.library.summarySnapshot(owner);
    const now = Date.now();
    const manual = snapshot.entries.some(
      (e) =>
        e.kind === 'conversation' && e.conversation?.requested && canSummarize(e) && due(e, now)
    );
    if (!manual) this.conversationRequests.delete(key);
    const result = evaluateBatch(
      snapshot,
      prior?.state === 'running' ? prior : undefined,
      now,
      manual && prior?.state !== 'running'
    );
    if (prior !== result.record) {
      await this.library.saveBatch(owner, result.record);
      this.batchRecords.set(key, result.record);
      if (prior?.state === 'running' && result.record.state !== 'running' && this.managed)
        await this.setCursor(owner, { next_run_at: Date.parse(result.record.nextCheckAt) });
    }
    this.batchWait.delete(key);
    const { view, waiting, ready } = result;
    if (view.state === 'running') {
      const ids = new Set(waiting.map((e) => e.id));
      const queue = this.sourceQueue(owner, snapshot.entries).eligible.filter((e) => ids.has(e.id));
      if (localReceipts && prior?.state === 'running' && this.activeSummary.size) {
        let handled = false;
        for (const entry of queue.slice(0, 4)) {
          if (this.stopped || entry.source !== 'codex' || entry.humanEdited) break;
          const source = await this.library.get(owner, entry.id);
          if (
            !source ||
            prior.inputs[entry.id] !== source.contentHash ||
            !isAssistantOnlyCodex(source.entry, source.markdown)
          )
            break;
          await this.archiveReceipt(owner, source);
          handled = true;
        }
        if (handled) return this.refreshBatch(owner);
      }
      const first = ready[0]?.cases[0]?.edition?.concept;
      const writeFirst = first && (this.shouldWrite(owner, snapshot.entries) || !queue.length);
      if (!queue.length && !first)
        this.batchWait.set(
          key,
          waiting.some((s) => s.indexStatus !== 'indexed') ? 'indexing' : 'retry'
        );
      view.next = shortLabel(
        (writeFirst ? first : queue[0]?.title) ??
          waiting[0]?.title ??
          result.articles[0]?.cases[0]?.edition?.concept
      );
    }
    this.batchViews.set(key, view);
    return result;
  }

  private pausedFor(key: string) {
    const batch = this.batchRecords.get(key);
    return (
      this.managed &&
      !this.plans.get(key)?.enabled &&
      !this.conversationRequests.has(key) &&
      !(batch?.state === 'running' && batch.manual)
    );
  }

  async runSummaryOnce(): Promise<void> {
    if (!this.engine || this.stopped || this.workerBusy || this.paused) return;
    this.workerBusy = true;
    try {
      await this.dispatchSummary();
    } finally {
      this.dispatchingOwner = undefined;
      this.workerBusy = false;
    }
  }

  private async dispatchSummary(): Promise<void> {
    const summaryOwners = [...this.knownOwners.values()];
    const candidates: Array<{ owner: KnowledgeOwner; index: number; requested: boolean }> = [];
    for (let offset = 0; offset < summaryOwners.length; offset++) {
      const index = (this.summaryOwnerCursor + offset) % summaryOwners.length;
      const owner = summaryOwners[index];
      if (this.stopped) break;
      if (!this.states.has(ownerKey(owner))) continue;
      try {
        const key = ownerKey(owner);
        await this.assertWritable(owner);
        await this.flushUsage(owner);
        if (this.pausedFor(key) && !this.requestedOwners.has(key)) continue;
        await this.checkBatch(owner);
        // No automatic scans between checks. Explicit synthesis is independent of the clock.
        if (
          (this.managed || this.settings.conversationsOnly) &&
          this.batchRecords.get(key)?.state !== 'running' &&
          (this.directoryDue.get(key) ?? Infinity) > Date.now() &&
          !this.requestedOwners.has(key)
        )
          continue;
        if (Date.now() - this.lastSummaryAt < 60_000) continue;
        const requests =
          this.settings.conversationsOnly && !this.requestedOwners.has(key)
            ? []
            : (await this.library.snapshot(owner)).filter(isManualRequest);
        if (!requests.length) this.requestedOwners.delete(key);
        const requested = requests.some(
          (entry) =>
            !entry.generation?.retryAt || Date.parse(entry.generation.retryAt) <= Date.now()
        );
        candidates.push({
          owner,
          index,
          requested: requested || this.conversationRequests.has(key),
        });
      } catch {
        // A temporarily unreadable owner's archive must not stall other queues.
      }
    }
    if (Date.now() - this.lastSummaryAt < 60_000) return;
    candidates.sort((a, b) => Number(b.requested) - Number(a.requested));
    for (const candidate of candidates) {
      if (this.stopped) break;
      const before = this.lastSummaryAt;
      for (let localBatch = 0; localBatch < 4 && !this.stopped; localBatch++) {
        const owner = candidate.owner,
          key = ownerKey(owner);
        this.dispatchingOwner = key;
        await this.checkingOwners.get(key);
        if (this.managed) {
          if (!this.plans.has(key) || !this.archiveReady.has(key)) break;
          await this.planFor(owner);
          if (this.pausedFor(key) && !this.requestedOwners.has(key)) break;
        }
        const result = await this.summarizeOwner(owner, this.batchRecords.get(key)).catch(
          () => undefined
        );
        if (!this.stopped && this.batchRecords.get(key)?.state === 'running') {
          try {
            await this.refreshBatch(owner);
          } catch {
            console.warn('[knowledge] batch progress will retry');
          }
        }
        if (result !== 'local') break;
        // Small local inventories need no model cooldown, but yield between owners.
        this.summaryOwnerCursor = (candidate.index + 1) % summaryOwners.length;
      }
      if (this.lastSummaryAt !== before) {
        this.summaryOwnerCursor = (candidate.index + 1) % summaryOwners.length;
        break;
      }
    }
  }

  private async importDisco(
    owner: KnowledgeOwner,
    existing: Map<string, KnowledgeEntry>,
    state: NonNullable<KnowledgeLibraryStatus['sync']>
  ): Promise<void> {
    const sessionsSeen = new Set<string>();
    let cursor = '';
    while (!this.stopped) {
      const page = (await runWithTenantDatabaseScope(this.db, owner.tenantId, (db) =>
        select(db)
          .from(sessions)
          .where(
            and(
              eq(sessions.created_by, owner.userId),
              ...(cursor ? [gt(sessions.session_id, cursor)] : [])
            )
          )
          .orderBy(asc(sessions.session_id))
          .limit(40)
          .all()
      )) as SessionRow[];
      if (!page.length) break;
      const versions = await runWithTenantDatabaseScope(this.db, owner.tenantId, (db) =>
        sessionVersions(
          db,
          owner,
          page.map((s) => s.session_id)
        )
      );
      for (const session of page) {
        if (this.stopped) return;
        cursor = session.session_id;
        sessionsSeen.add(cursor);
        try {
          const updatedAt = new Date(session.updated_at ?? session.created_at).toISOString();
          const checkpointKey = `${ownerKey(owner)}:${session.session_id}`;
          const signature = JSON.stringify([
            updatedAt,
            versions[session.session_id],
            session.data.title,
            session.data.description,
            session.archived,
            session.archived_reason,
            session.status,
          ]);
          const checkpoint = this.transcriptCheckpoints.get(checkpointKey);
          // Edits to any message invalidate the session. Keep periodic reconciliation
          // as a safety net for changes outside the transcript (e.g. restored files).
          if (checkpoint?.signature === signature && Date.now() - checkpoint.scannedAt < 600_000)
            continue;
          const saved = await this.syncConversation(owner, session);
          if (saved) existing.set(`disco:${session.session_id}`, saved.entry);
          this.transcriptCheckpoints.set(checkpointKey, { signature, scannedAt: Date.now() });
          state.processed = (state.processed ?? 0) + 1;
        } catch {
          this.sourceFailures.get(ownerKey(owner))?.add(`session:${session.session_id}`);
        }
      }
    }
    // A full successful scan can retire live chat links without discarding the independent archive.
    if (this.stopped) return;
    for (const item of existing.values()) {
      if (
        item.source === 'disco' &&
        item.kind === 'conversation' &&
        item.sourceUrl &&
        !sessionsSeen.has(item.sourceId)
      ) {
        await this.library.unlinkSession(owner, item.id);
        this.transcriptCheckpoints.delete(`${ownerKey(owner)}:${item.sourceId}`);
      }
    }
    if (this.settings.conversationsOnly) return;
    const uploads = await runWithTenantDatabaseScope(this.db, owner.tenantId, (db) =>
      new UploadRepository(db).listByUploader(owner.tenantId as TenantID, owner.userId as UserID)
    );
    for (const upload of uploads) {
      if (this.stopped) return;
      if (upload.status !== 'active') continue;
      const previous = existing.get(`disco:upload:${upload.ref}`);
      try {
        if (previous?.attachments?.some((attachment) => attachment.id)) {
          if (!previous.parentSourceId && upload.sessionId)
            await this.library.linkUpload(owner, previous.id, upload.sessionId);
          continue;
        }
        await this.importUpload(owner, upload);
        state.processed = (state.processed ?? 0) + 1;
      } catch {
        this.sourceFailures.get(ownerKey(owner))?.add(`upload:${upload.ref}`);
      }
    }
  }

  private async importUpload(owner: KnowledgeOwner, upload: Upload): Promise<void> {
    const name = upload.displayName || upload.originalName;
    const detail = await this.library.upsertSource(owner, {
      source: 'disco',
      sourceId: `upload:${upload.ref}`,
      parentSourceId: upload.sessionId ?? undefined,
      title: name,
      kind: 'document',
      sourceUpdatedAt: upload.createdAt,
      sourceUrl: `/uploads/${upload.ref}/content`,
      markdown: `# ${name}\n\n来源：Disco 附件，原文件保留在归档附件中。\n\n关联会话：${upload.sessionId}`,
      rawContent: `${JSON.stringify(upload)}\n`,
    });
    if (!detail) return;
    const stream = await getUploadStagingStore().read({
      tenantId: owner.tenantId as TenantID,
      createdBy: owner.userId as UserID,
      sessionId: upload.sessionId,
      agentId: upload.agentId,
      ref: upload.ref,
    });
    await this.library.putAttachment(owner, detail.entry.id, {
      name,
      stream: stream as AsyncIterable<Uint8Array>,
      mimeType: upload.mimeType,
      sourceUrl: `/uploads/${upload.ref}/content`,
    });
  }

  private async importHost(
    owner: KnowledgeOwner,
    host: NonNullable<KnowledgeRuntimeConfig['host']>,
    existing: Map<string, KnowledgeEntry>,
    state: NonNullable<KnowledgeLibraryStatus['sync']>
  ): Promise<void> {
    state.message = '正在归档宿主机 Codex 历史';
    const sqliteThreads = await hostSqliteThreads(host.codexHome, {
      signal: this.archiveAbort.signal,
    });
    const sqliteIds = new Set(sqliteThreads.map((thread) => thread.id));
    for (const thread of sqliteThreads) {
      if (this.stopped) return;
      const previous = existing.get(`codex:${thread.id}`);
      const checkpoint = `sqlite:${thread.id}`;
      if (
        thread.subagent &&
        previous?.sourceVersion?.signature === thread.signature &&
        !previous.sourceVersion.subagent
      ) {
        await this.library.markInternalThread(owner, previous.id, thread.signature);
      }
      if (
        previous?.sourceVersion?.signature === thread.signature &&
        (this.checkpoints.get(checkpoint) === thread.signature ||
          (await this.library.hasRawSource(owner, previous.id, previous.sourceVersion.sha256)))
      ) {
        if (!previous.conversation)
          await this.library.hydrateConversation(owner, previous.id, thread.signature, {
            archived: thread.archived,
            removed: !!thread.sourceRemoved,
            busy: !!thread.busy,
          });
        if (this.settings.conversationsOnly) {
          this.checkpoints.set(checkpoint, thread.signature);
          continue;
        }
        if (Date.now() - (this.hostAttachmentCheckpoints.get(checkpoint) ?? 0) >= 600_000) {
          const references = await this.library.hostReferences(owner, previous.id);
          const detail = references ? await this.library.get(owner, previous.id) : null;
          if (references && detail) {
            const source: HostRolloutSource = {
              ...previous,
              markdown: detail.markdown,
              sessionCwd: thread.cwd,
              sessionCwds: [thread.cwd],
            };
            const attachments = await this.resolveHostReferences(owner, host, source, references);
            await this.importHostAttachments(owner, source, detail, attachments, existing);
            this.hostAttachmentCheckpoints.set(checkpoint, Date.now());
            continue;
          }
        } else continue;
      }
      const stage = join(dirname(this.paths.configPath), 'staging');
      await mkdir(stage, { recursive: true });
      const archivePath = join(stage, `${randomUUID()}.jsonl`);
      try {
        const exported = await exportHostSqliteThread(host.codexHome, thread.id, archivePath, {
          signal: this.archiveAbort.signal,
        });
        if (!exported) continue;
        if (previous?.sourceVersion?.kind === 'codex-rollout')
          await this.library.preserveRawRevision(owner, previous.id);
        const detail = await this.archiveHostSource(
          owner,
          host,
          exported.source,
          exported.references,
          existing
        );
        if (detail) {
          const stream = createReadStream(exported.rawArchive.path);
          try {
            await this.library.putRawSource(owner, detail.entry.id, {
              stream,
              sha256: exported.rawArchive.sha256,
            });
          } finally {
            stream.destroy();
          }
          this.checkpoints.set(checkpoint, exported.source.sourceVersion!.signature!);
          this.hostAttachmentCheckpoints.set(checkpoint, Date.now());
          state.processed = (state.processed ?? 0) + 1;
        }
      } catch {
        this.sourceFailures.get(ownerKey(owner))?.add(`sqlite:${thread.id}`);
      } finally {
        await unlink(archivePath).catch(() => undefined);
      }
    }
    for (const entry of existing.values()) {
      if (entry.source !== 'codex' || !entry.sourceId.includes(':variant:') || entry.humanEdited)
        continue;
      await this.library.markHistorical(owner, entry.id);
    }
    for await (const path of hostRolloutFiles(host.codexHome)) {
      if (this.stopped) return;
      try {
        const info = await stat(path);
        const signature = `${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
        if (
          this.checkpoints.get(path) === signature &&
          (this.settings.conversationsOnly ||
            Date.now() - (this.hostAttachmentCheckpoints.get(path) ?? 0) < 600_000)
        )
          continue;
        const id = await hostRolloutIdentity(path);
        if (id && sqliteIds.has(id)) {
          const entry = existing.get(`codex:${id}`);
          if (entry && !this.checkpoints.has(`preserved:${path}`)) {
            const stream = createReadStream(path);
            try {
              await this.library.preserveExternalRawRevision(owner, entry.id, stream);
            } finally {
              stream.destroy();
            }
            this.checkpoints.set(`preserved:${path}`, signature);
          }
          continue;
        }
        const old = id ? existing.get(`codex:${id}`) : undefined;
        const source = await readHostRollout(path);
        if (!source) continue;
        const comparison = compareHostRolloutSource(source, old);
        if (comparison === 'older') {
          this.checkpoints.set(path, signature);
          this.hostAttachmentCheckpoints.set(path, Date.now());
          continue;
        }
        if (comparison === 'conflict') {
          source.sourceId = `${source.sourceId}:variant:${source.sourceVersion!.sha256}`;
          source.title = `${source.title}（保留的历史副本）`;
        }
        await this.archiveHostSource(
          owner,
          host,
          source,
          this.settings.conversationsOnly ? [] : hostAttachmentProvenance(source.rawContent ?? ''),
          existing
        );
        this.checkpoints.set(path, signature);
        this.hostAttachmentCheckpoints.set(path, Date.now());
        state.processed = (state.processed ?? 0) + 1;
      } catch {
        this.sourceFailures.get(ownerKey(owner))?.add(`host:${path}`);
      }
    }
  }

  private async archiveHostSource(
    owner: KnowledgeOwner,
    host: NonNullable<KnowledgeRuntimeConfig['host']>,
    source: HostRolloutSource,
    references: HostAttachmentReference[],
    existing: Map<string, KnowledgeEntry>
  ): Promise<KnowledgeEntryDetail | null> {
    if (this.settings.conversationsOnly) {
      const detail = await this.library.upsertSource(owner, source);
      if (detail) existing.set(`codex:${source.sourceId}`, detail.entry);
      return detail;
    }
    const attachments = await this.resolveHostReferences(owner, host, source, references);
    const unavailable = attachments.filter((attachment) => attachment.status !== 'available');
    if (unavailable.length)
      source.markdown += `\n\n## 附件归档说明\n\n${unavailable.map((item) => `- ${item.reference}：${item.reason}`).join('\n')}\n`;
    const detail = await this.library.upsertSource(owner, source);
    if (detail) {
      existing.set(`codex:${source.sourceId}`, detail.entry);
      await this.importHostAttachments(owner, source, detail, attachments, existing);
      await this.library.hostReferences(owner, detail.entry.id, references);
    }
    return detail;
  }

  private async resolveHostReferences(
    owner: KnowledgeOwner,
    host: NonNullable<KnowledgeRuntimeConfig['host']>,
    source: HostRolloutSource,
    references: HostAttachmentReference[]
  ): Promise<HostAttachmentResolution[]> {
    const roots = host.attachmentRoots ?? [join(host.codexHome, 'attachments')];
    const attachments: HostAttachmentResolution[] = [];
    for (const reference of references) {
      const cwd = await approvedTranscriptCwd(
        reference.cwd ?? source.sessionCwd,
        owner,
        host.codexHome,
        this.paths
      );
      const resolution = await resolveHostAttachment(reference, cwd ? [...roots, cwd] : roots, cwd);
      if (
        !attachments.some(
          (item) => item.reference === resolution.reference && item.cwd === resolution.cwd
        )
      )
        attachments.push(resolution);
    }
    return attachments;
  }

  private async importHostAttachments(
    owner: KnowledgeOwner,
    source: HostRolloutSource,
    detail: KnowledgeEntryDetail,
    attachments: HostAttachmentResolution[],
    existing: Map<string, KnowledgeEntry>
  ): Promise<void> {
    for (const attachment of attachments) {
      if (!attachment.path || attachment.status !== 'available') continue;
      const sourceId = `attachment:${source.sourceId}:${createHash('sha256').update(attachment.path).digest('hex')}`;
      const fileInfo = await stat(attachment.path);
      const sourceUpdatedAt = fileInfo.mtime.toISOString();
      const previous = existing.get(`codex:${sourceId}`);
      if (
        previous?.sourceUpdatedAt === sourceUpdatedAt &&
        previous.attachments?.some((file) => file.id && file.sizeBytes === fileInfo.size)
      ) {
        continue;
      }
      const document = await this.library.upsertSource(owner, {
        source: 'codex',
        sourceId,
        kind: 'document',
        title: basename(attachment.path),
        sourceUpdatedAt,
        sourceUrl: source.sourceUrl,
        markdown: `# ${basename(attachment.path)}\n\n来源：[${source.title}](/knowledge?entry=${detail.entry.id})。\n\n原件：${attachment.reference}`,
        rawContent: `${JSON.stringify({ ...attachment, sessionId: source.sourceId })}\n`,
      });
      if (!document) continue;
      await this.library.putAttachment(owner, document.entry.id, {
        name: basename(attachment.path),
        stream: createReadStream(attachment.path),
        sourceUrl: attachment.reference,
      });
      const current = await this.library.get(owner, document.entry.id);
      if (current) existing.set(`codex:${sourceId}`, current.entry);
    }
  }

  private async finishIndexAttempt(
    owner: KnowledgeOwner,
    id: string,
    contentHash: string,
    error?: string
  ): Promise<boolean> {
    const marked = await this.library.markIndexed(owner, id, contentHash, error);
    this.purged.delete(`obsolete:${ownerKey(owner)}:${id}`);
    if (!marked) {
      // A provider may commit content after deletion, even when embedding then
      // fails. Both outcomes must invalidate the earlier successful purge.
      this.purged.delete(`${ownerKey(owner)}:${id}`);
      if (!(await this.library.get(owner, id))) await this.purgeDeleted(owner);
    }
    return marked;
  }

  private async indexOwner(owner: KnowledgeOwner): Promise<void> {
    if (!this.engine) return;
    const entries = await this.library.snapshot(owner);
    const pending = entries
      .filter(
        (entry) =>
          !entry.historical &&
          !entry.needsReview &&
          entry.indexStatus !== 'indexed' &&
          (!entry.indexRetryAt || Date.parse(entry.indexRetryAt) <= Date.now())
      )
      .sort(
        (a, b) =>
          Number(b.kind === 'note') - Number(a.kind === 'note') ||
          Number(canSummarize(b)) - Number(canSummarize(a)) ||
          (a.indexAttempts ?? 0) - (b.indexAttempts ?? 0) ||
          a.sizeBytes - b.sizeBytes
      );
    for (const entry of pending.slice(0, 20)) {
      if (this.stopped) return;
      const detail = await this.library.get(owner, entry.id);
      if (!detail || detail.entry.needsReview) continue;
      this.activeIndex.set(ownerKey(owner), entry.title);
      try {
        await this.engine.index(owner, { id: entry.id, content: detail.markdown });
        if (!(await this.finishIndexAttempt(owner, entry.id, detail.contentHash))) continue;
        this.recordEngineState(owner, { status: 'ready' });
      } catch (error) {
        const message =
          error instanceof OpenVikingError ? error.message : '此资料索引失败，将自动重试';
        await this.finishIndexAttempt(owner, entry.id, detail.contentHash, message);
        if (
          error instanceof OpenVikingError &&
          ['UNAVAILABLE', 'UNAUTHORIZED', 'FORBIDDEN'].includes(error.code)
        )
          this.recordEngineState(owner, { status: 'unavailable', message });
        // One broken document must not starve the rest. A down service backs off the worker.
        if (error instanceof OpenVikingError && error.code === 'UNAVAILABLE') return;
      } finally {
        this.activeIndex.delete(ownerKey(owner));
      }
    }
    if (pending.length && this.batchWait.get(ownerKey(owner)) === 'indexing')
      await this.checkBatch(owner, false, true);
  }

  async organize(
    owner: KnowledgeOwner,
    input: { entryIds: string[]; title?: string; topic?: string; mode: 'manual' | 'automatic' }
  ): Promise<KnowledgeEntryDetail> {
    await this.assertWritable(owner);
    const entries: KnowledgeEntryDetail[] = [];
    for (const id of [...new Set(input.entryIds)]) {
      const detail = await this.library.get(owner, id);
      if (!detail) throw Object.assign(new Error('所选资料不存在或已删除'), { status: 404 });
      if (input.mode === 'automatic' && (detail.entry.historical || detail.entry.needsReview))
        throw Object.assign(new Error('请先核对已变动的来源'), { status: 409 });
      entries.push(detail);
    }
    if (!entries.length) throw Object.assign(new Error('请先选择要整理的资料'), { status: 400 });
    if (input.mode === 'automatic' && !this.engine)
      throw Object.assign(new Error('自动整理尚未配置，仍可人工整理'), { status: 503 });
    if (
      input.mode === 'automatic' &&
      entries.some(
        (item) =>
          item.entry.kind === 'document' &&
          (item.entry.attachments?.length || item.entry.parseStatus) &&
          item.entry.parseStatus !== 'parsed'
      )
    )
      throw Object.assign(
        new Error('部分资料尚无可读取正文，请等待解析或选择人工整理；图片和压缩包可保留为来源附件'),
        { status: 400 }
      );
    const title =
      input.title?.trim() ||
      (entries.length === 1 ? entries[0].entry.title : `${input.topic?.trim() || '专题'}整理`);
    const automatic = input.mode === 'automatic';
    const detail = await this.library.upsertSource(owner, {
      source: 'manual',
      sourceId: randomUUID(),
      kind: 'note',
      title,
      automated: automatic,
      expectedSources: entries.map((item) => ({
        id: item.entry.id,
        contentHash: item.contentHash,
      })),
      sourceReferences: entries.map((item) => ({
        id: item.entry.id,
        title: item.entry.title,
        contentHash: item.contentHash,
      })),
      organization: {
        topic: input.topic?.trim() || '未分类',
        level: 'knowledge',
        state: 'draft',
        sourceEntryIds: entries.map((item) => item.entry.id),
      },
      generation: automatic
        ? {
            state: 'queued',
            requestedTitle: input.title?.trim() || undefined,
            message: '已加入后台整理队列，可继续浏览资料',
          }
        : undefined,
      markdown: `# ${title}\n\n${automatic ? '> 已加入自动整理队列，完成后会显示草稿。现在手工编辑保存将接管这篇笔记。' : '## 结论与知识\n\n在这里归纳结论、适用条件和操作方法。\n\n## 待确认\n\n记录冲突或仍需核实的问题。'}\n\n## 来源\n\n${entries.map((item) => `- [${item.entry.title}](/knowledge?entry=${item.entry.id})`).join('\n')}\n`,
    });
    if (!detail) throw new Error('无法建立整理笔记');
    if (automatic) this.requestedOwners.add(ownerKey(owner));
    return (await this.library.get(owner, detail.entry.id))!;
  }

  private async archiveReceipt(owner: KnowledgeOwner, source: KnowledgeEntryDetail) {
    await this.library.markSummarized(owner, source.entry.id, source.contentHash, {
      disposition: 'archive_only',
      reason: ASSISTANT_ONLY_REASON,
      formatVersion: editionVersion,
    });
  }

  /** Compose behind explicit requests, alternating with new and historical sources. */
  private async writeArticle(owner: KnowledgeOwner, plan: ArticlePlan): Promise<undefined> {
    const key = ownerKey(owner);
    const id = this.library.entryId(owner, 'manual', plan.sourceId);
    this.editorialTurn.delete(key);
    try {
      const { linkedFigureHints } = await import('./linked-figures.js');
      const data = await prepareArticle(
        this.library,
        owner,
        plan,
        (source) => this.archiveReceipt(owner, source),
        (detail) => linkedFigureHints(this, owner, detail)
      );
      if (!data || this.stopped || !this.engine) return;
      this.lastSummaryAt = Date.now();
      this.activeSummary.set(key, '编写词条 · ' + data.job.concept);
      this.activeArticle.set(key, data.job.concept);
      this.lastSummaryRun.set(key, new Date(this.lastSummaryAt).toISOString());
      const result = await this.engine.summarizeContent(owner, {
        id,
        content: '',
        editorial: data.job,
        forceSynthesis: true,
        onUsage: () => {
          void this.flushUsage(owner);
        },
        onProgress: (p) => this.activeSummaryProgress.set(key, p),
      });
      if (this.stopped) return;
      if ('pending' in result) {
        const { operation, stageLevel } = result.progress;
        if (operation === 'review' || (operation === 'write' && (stageLevel ?? 0) > 1)) {
          await this.library.recordArticleResume(owner, plan.sourceId, {
            signature: plan.signature,
            step: operation === 'review' ? 'review' : 'revise',
          });
        }
        return;
      }
      await this.library.recordArticleResume(owner, plan.sourceId);
      if (
        result.editorial &&
        typeof result.editorial === 'object' &&
        'defer' in result.editorial &&
        result.editorial.defer === true
      ) {
        await this.library.deferArticle(owner, plan.sourceId, plan.signature);
        await this.library.recordArticleFailure(owner, plan.sourceId);
        return;
      }
      const input = data.compose(result.editorial);
      // A second worker or the owner may have replaced this draft while the model was running.
      // Read through the authenticated library so removed or changed sources cannot pin it.
      const current = await this.library.get(owner, id, true);
      if (this.stopped) return;
      if (current) {
        if (
          current.entry.historical ||
          current.entry.humanEdited ||
          current.entry.organization?.state === 'reviewed' ||
          current.entry.updatedAt !== plan.prior?.updatedAt
        )
          return;
        const entries = await this.library.snapshot(owner);
        if (this.stopped) return;
        if (!input.edition?.wikiHtml && losesArticleFeatures(current, input, entries)) {
          await this.library.deferArticle(owner, plan.sourceId, plan.signature);
          await this.library.recordArticleFailure(owner, plan.sourceId);
          return;
        }
        input.expectedSources?.push({
          id,
          contentHash: current.contentHash,
          updatedAt: current.entry.updatedAt,
        });
      }
      await this.library.upsertSource(owner, input);
      // Coalesce a burst of new chapters without starving a long backfill.
      if (this.settings.conversationsOnly && !this.directoryDue.has(key))
        this.directoryDue.set(key, Date.now() + 10 * 60_000);
      await this.library.recordArticleFailure(owner, plan.sourceId);
    } catch (error) {
      const delay = error instanceof OpenVikingError ? error.retryAfterMs : undefined;
      if (this.stopped && error instanceof OpenVikingError && error.code === 'CANCELLED') return;
      await this.library.recordArticleFailure(owner, plan.sourceId, {
        signature: plan.signature,
        message:
          error instanceof OpenVikingError && error.retryAfterMs !== undefined
            ? error.message
            : '词条未通过内容或引用校验，稍后自动重试。',
        retryAt: new Date(Date.now() + Math.max(delay ?? 0, 300_000)).toISOString(),
      });
      console.warn(
        '[knowledge] 词条生成未完成，将重试',
        error instanceof OpenVikingError ? error.code : 'ARTICLE_INVALID'
      );
    } finally {
      this.activeSummary.delete(key);
      this.activeArticle.delete(key);
      this.activeSummaryProgress.delete(key);
    }
    return undefined;
  }

  private sourceQueue(owner: KnowledgeOwner, entries: KnowledgeEntry[]) {
    return sourceQueue(
      entries,
      this.lastSourceTurn.get(ownerKey(owner)),
      !!this.settings.conversationsOnly
    );
  }

  private shouldWrite(owner: KnowledgeOwner, entries: KnowledgeEntry[]) {
    return (
      this.editorialTurn.has(ownerKey(owner)) ||
      !entries.some((e) => !e.historical && !e.needsReview && e.edition?.kind === 'article')
    );
  }

  /** Use the worker's ranking, excluding work currently in flight. */
  private previewQueue(
    owner: KnowledgeOwner,
    entries: KnowledgeEntry[],
    articles: Array<{ action: 'write' | 'revise' | 'review'; title: string }>
  ) {
    const key = ownerKey(owner);
    const batch = this.batchRecords.get(key);
    const { candidates, needsUpdate } = this.sourceQueue(owner, entries);
    const activeId = this.activeSource.get(key);
    const activeTitle = this.activeArticle.get(key);
    const sources = candidates
      .filter((e) => {
        if (e.id === activeId) return false;
        const hash =
          'contentHash' in e && typeof e.contentHash === 'string' ? e.contentHash : undefined;
        return inSummaryBatch(e, batch, hash) && (!hash || needsUpdate(e, hash));
      })
      .slice(0, 3)
      .map((e) => ({
        action: e.summaryProgress ? ('continue' as const) : ('analyze' as const),
        title: e.title,
      }));
    const drafts = articles.filter((a) => a.title !== activeTitle).slice(0, 3);
    const queue: NonNullable<
      NonNullable<KnowledgeLibraryStatus['processing']>['summary']['queue']
    > = requestedGenerations(entries, Date.now(), activeId)
      .slice(0, 3)
      .map((e) => ({ action: 'organize', title: e.title }));
    const writeFirst = this.shouldWrite(owner, entries);
    for (let i = 0; i < 3 && queue.length < 3; i++) {
      const pair = writeFirst ? [drafts[i], sources[i]] : [sources[i], drafts[i]];
      for (const job of pair) if (job && queue.length < 3) queue.push(job);
    }
    return queue.slice(0, 1).map((job) => ({
      ...job,
      title: job.title.replace(/\s+/gu, ' ').trim().slice(0, 100),
    }));
  }

  private async organizeDirectory(owner: KnowledgeOwner, entries: KnowledgeEntry[]) {
    const key = ownerKey(owner);
    if (!this.engine || this.stopped || this.paused) return;
    this.directoryDue.set(key, Date.now() + 30 * 60_000);
    const data = await this.library.pendingTopics(owner, entries);
    if (!data) {
      this.directoryDue.delete(key);
      return;
    }
    if (this.stopped || this.paused) return;
    this.lastSummaryAt = Date.now();
    const icons = data.job.kind === 'icons';
    this.activeSummary.set(key, icons ? '绘制知识目录图标' : '整理知识目录');
    this.lastSummaryRun.set(key, new Date(this.lastSummaryAt).toISOString());
    try {
      const result = await this.engine.summarizeContent(owner, {
        id: this.library.entryId(
          owner,
          'manual',
          icons ? 'directory-icons-v1' : 'reading-topics-v1'
        ),
        editorial: { ...data.job, pipeline: 'wiki-v3' },
        content: '',
        forceSynthesis: true,
        onUsage: () => {
          void this.flushUsage(owner);
        },
        onProgress: (p) => this.activeSummaryProgress.set(key, p),
      });
      if (this.stopped || this.paused || 'pending' in result) return;
      await this.assertWritable(owner);
      if (icons) {
        if (!(await this.library.applyIcons(owner, data.signature, result.editorial))) {
          this.directoryDue.set(key, Date.now() + 30 * 60_000);
          return;
        }
      } else {
        await this.library.applyTopics(owner, data.signature, result.editorial);
      }
      this.directoryDue.delete(key);
    } catch (error) {
      if (!this.stopped) {
        this.directoryDue.set(
          key,
          Date.now() +
            Math.max(30 * 60_000, error instanceof OpenVikingError ? (error.retryAfterMs ?? 0) : 0)
        );
        console.warn(
          icons
            ? '[knowledge] 目录图标未生成，稍后重试'
            : '[knowledge] 目录整理未完成，保留现有入口并稍后重试'
        );
      }
    } finally {
      this.activeSummary.delete(key);
      this.activeSummaryProgress.delete(key);
    }
  }

  private async summarizeOwner(
    owner: KnowledgeOwner,
    batch?: StoredBatch
  ): Promise<'local' | undefined> {
    if (!this.engine || this.stopped || Date.now() - this.lastSummaryAt < 60_000) return;
    await this.assertWritable(owner);
    const entries = await this.library.snapshot(owner);
    // Explicit requests work even during initial backfill and survive a process restart.
    const [requested] = requestedGenerations(entries, Date.now());
    let target = requested ? await this.library.get(owner, requested.id) : null;
    const inputs: KnowledgeEntryDetail[] = [];
    if (target) {
      for (const id of organization(target.entry).sourceEntryIds ?? []) {
        const source = await this.library.get(owner, id);
        if (!source || source.entry.needsReview || source.entry.historical) {
          await this.library.markGeneration(owner, target.entry.id, {
            ...target.entry.generation,
            state: 'failed',
            message: '所选资料中有来源已删除，无法完整整理；可编辑笔记或重新选择资料',
            retryAt: new Date(Date.now() + 86400_000).toISOString(),
          });
          return;
        }
        inputs.push(source);
      }
      if (!inputs.length) {
        await this.library.markGeneration(owner, target.entry.id, {
          state: 'failed',
          message: '原始资料已删除，无法继续自动整理',
          retryAt: new Date(Date.now() + 86400_000).toISOString(),
        });
        return;
      }
    } else {
      if (!this.archiveReady.has(ownerKey(owner)) || this.pausedFor(ownerKey(owner))) return;
      if (
        (this.directoryDue.get(ownerKey(owner)) ?? Infinity) <= Date.now() &&
        !this.conversationRequests.has(ownerKey(owner))
      ) {
        await this.organizeDirectory(owner, entries);
        return;
      }
      if ((this.managed || this.settings.conversationsOnly) && batch?.state !== 'running') return;
      const [plan] = (await this.library.articlePlans(owner, entries)).filter(
        (p) =>
          !batch ||
          (batch.state === 'running' &&
            p.cases.some(
              (c) =>
                c.derivedFrom &&
                batch.inputs[c.derivedFrom.entryId] ===
                  (c.sourceReferences?.find((ref) => ref.id === c.derivedFrom?.entryId)
                    ?.contentHash ?? c.derivedFrom.contentHash)
            ))
      );
      // When the directory is empty, finish an existing first draft before
      // starting another extraction, including after a worker restart.
      if (plan && this.shouldWrite(owner, entries)) return this.writeArticle(owner, plan);
      const { candidates, needsUpdate, resumed, preferRetry } = this.sourceQueue(owner, entries);
      for (const entry of candidates) {
        if (!inSummaryBatch(entry, batch)) continue;
        const source =
          entry.kind === 'conversation'
            ? await this.currentConversation(owner, entry)
            : await this.library.get(owner, entry.id);
        if (!source || !inSummaryBatch(entry, batch, source.contentHash)) continue;
        if (source.entry.kind === 'conversation' && !due(source.entry, Date.now())) continue;
        if (needsUpdate(source.entry, source.contentHash)) {
          if (isAssistantOnlyCodex(source.entry, source.markdown)) {
            await this.archiveReceipt(owner, source);
            return 'local';
          }
          inputs.push(source);
          this.lastSourceTurn.set(ownerKey(owner), {
            id: entry.id,
            resumed: resumed(entry),
            preferRetry: resumed(entry) ? !entry.summaryRetryAt : preferRetry,
          });
          break;
        }
      }
      if (!inputs.length) {
        if (plan) return this.writeArticle(owner, plan);
        return;
      }
      this.editorialTurn.add(ownerKey(owner));
    }
    const previousSummaryAt = this.lastSummaryAt;
    this.lastSummaryAt = Date.now();
    const attemptedAt = new Date().toISOString();
    let progressWrites = Promise.resolve();
    let progressSavedAt = 0;
    let progressSavedPhase: string | undefined;
    const recordProgress = (progress: KnowledgeSummaryProgress): void => {
      this.activeSummaryProgress.set(ownerKey(owner), progress);
      const phase = `${progress.operation}:${progress.stage}:${progress.phase}`;
      if (
        phase === progressSavedPhase &&
        progress.phase !== 'queued' &&
        Date.now() - progressSavedAt < 15_000
      )
        return;
      progressSavedAt = Date.now();
      progressSavedPhase = phase;
      progressWrites = progressWrites
        .then(async () => {
          if (target)
            await this.library.markGeneration(owner, target.entry.id, {
              ...target.entry.generation,
              state: progress.phase === 'queued' ? 'queued' : 'running',
              message: undefined,
              retryAt: undefined,
              lastAttemptAt: attemptedAt,
              progress,
            });
          else
            await this.library.markSummaryProgress(
              owner,
              inputs[0].entry.id,
              inputs[0].contentHash,
              progress,
              attemptedAt
            );
        })
        .catch(() => undefined);
    };
    this.activeSource.set(ownerKey(owner), target?.entry.id ?? inputs[0].entry.id);
    if (target || inputs[0].entry.kind !== 'conversation') this.activeManual.add(ownerKey(owner));
    this.activeSummary.set(ownerKey(owner), target?.entry.title ?? inputs[0].entry.title);
    this.lastSummaryRun.set(ownerKey(owner), attemptedAt);
    try {
      if (target)
        await this.library.markGeneration(owner, target.entry.id, {
          ...target.entry.generation,
          state: 'running',
          lastAttemptAt: attemptedAt,
          progress: undefined,
          message: '正在提炼主题、结论和来源',
        });
      else
        await this.library.markSummaryProgress(
          owner,
          inputs[0].entry.id,
          inputs[0].contentHash,
          undefined,
          attemptedAt
        );
      if (this.stopped) {
        if (target)
          await this.library.markGeneration(owner, target.entry.id, {
            ...target.entry.generation,
            state: 'queued',
            message: '后台恢复后继续整理',
          });
        return;
      }
      const archives = target
        ? []
        : await archiveEvidence(inputs[0], this.settings.openviking?.summary, (ref) =>
            readEvidenceArchive(this.db, owner, inputs[0].entry.sourceId, ref)
          );
      const photo = !target && (await photoMaterial(this, owner, inputs[0]).catch(() => undefined));
      const illustration = photo && photoCase(inputs[0], photo);
      const verified = illustration ? [...archives, illustration] : archives;
      if (this.stopped) return;
      const delta = target ? undefined : await this.library.summaryDelta(owner, inputs[0]);
      const request = target
        ? undefined
        : caseRequest(
            inputs[0].entry,
            entries.filter((e) => !e.edition),
            inputs[0].markdown
          );
      const summary = await this.engine.summarizeContent(owner, {
        editorial: request
          ? {
              ...request.job,
              delta,
              pipeline: 'wiki-v3',
              verified: verified.map(({ title, text, ranges }) => ({ title, text, ranges })),
              retryKey: inputs[0].entry.summaryRetryAt,
              catalog: conceptCatalog(entries, inputs[0].entry.id),
            }
          : undefined,
        id: target?.entry.id ?? inputs[0].entry.id,
        sources: inputs.map((item) => ({
          id: item.entry.id,
          title: item.entry.title,
          kind: item.entry.kind,
          format:
            item.entry.kind === 'document'
              ? extname(item.entry.attachments?.at(-1)?.name ?? item.entry.title)
                  .slice(1)
                  .toLowerCase()
              : undefined,
          markdown: item.markdown,
          projection:
            !item.entry.humanEdited && item.entry.parseProjection?.contentHash === item.contentHash
              ? item.entry.parseProjection
              : undefined,
        })),
        forceSynthesis: Boolean(target),
        onUsage: () => {
          void this.flushUsage(owner);
        },
        onProgress: recordProgress,
        content: inputs
          .map(
            (item) =>
              `# 来源 ${item.entry.id}：${item.entry.title}\n\n来源：[${item.entry.title}](/knowledge?entry=${item.entry.id})\n\n${item.markdown}`
          )
          .join('\n\n---\n\n'),
        instructions: target
          ? `用户指定主题为「${target.entry.generation?.requestedTitle || organization(target.entry).topic}」。围绕一个概念写成连贯中文词条，首段先定义，逐步讲清原理和适用条件，再用有依据的实例与计算说明。合并重复证据。无关话题、逐题问答、过程记录不写进正文。核对细节放文末。`
          : undefined,
      });
      await progressWrites;
      for (const source of inputs) {
        const current =
          !target && source.entry.kind === 'conversation'
            ? await this.currentConversation(owner, source.entry)
            : await this.library.get(owner, source.entry.id);
        if (
          !current ||
          current.contentHash !== source.contentHash ||
          (!target && source.entry.kind === 'conversation' && !due(current.entry, Date.now()))
        ) {
          if (target)
            await this.library.markGeneration(owner, target.entry.id, {
              ...target.entry.generation,
              state: 'queued',
              message: '原始资料已更新，将按新版本重新整理',
            });
          return;
        }
      }
      if (target) {
        target = await this.library.get(owner, target.entry.id);
        if (!target || target.entry.humanEdited) return;
      }
      const first = inputs[0];
      if ('pending' in summary) {
        recordProgress(queuedProgress(summary.progress));
        await progressWrites;
        return;
      }
      if (!target && request && summary.editorial !== undefined) {
        await publishEvidence({
          library: this.library,
          owner,
          first,
          entries,
          editorial: summary.editorial,
          images: request.images,
          verified,
          delta: !!delta,
          stopped: () => this.stopped,
        });
        return;
      }
      if (!(await publishNote(this.library, owner, inputs, target, summary))) return;
      if (!target && summary.summaryMode === 'structured_overview') {
        this.lastSummaryAt = previousSummaryAt;
        return 'local';
      }
    } catch (error) {
      await progressWrites;
      if (this.stopped && error instanceof OpenVikingError && error.code === 'CANCELLED') {
        const progress = this.activeSummaryProgress.get(ownerKey(owner));
        if (progress) {
          recordProgress(queuedProgress(progress));
          await progressWrites;
        } else if (target) {
          await this.library.markGeneration(owner, target.entry.id, {
            ...target.entry.generation,
            state: 'queued',
            message: '后台恢复后继续整理',
          });
        }
        return;
      }
      const message =
        error instanceof OpenVikingError ? error.message : '摘要生成未完成，将自动重试';
      if (target) {
        const attempts = (target.entry.generation?.attempts ?? 0) + 1;
        await this.library.markGeneration(owner, target.entry.id, {
          ...target.entry.generation,
          state: 'failed',
          message,
          attempts,
          lastAttemptAt: attemptedAt,
          progress: this.activeSummaryProgress.has(ownerKey(owner))
            ? queuedProgress(this.activeSummaryProgress.get(ownerKey(owner))!)
            : undefined,
          retryAt: retryDate(attempts, error instanceof OpenVikingError ? error.retryAfterMs : 0),
        });
      } else
        await this.library.markSummaryFailed(
          owner,
          inputs[0].entry.id,
          inputs[0].contentHash,
          message,
          error instanceof OpenVikingError ? error.retryAfterMs : 0
        );
    } finally {
      this.activeSource.delete(ownerKey(owner));
      this.activeManual.delete(ownerKey(owner));
      this.activeSummary.delete(ownerKey(owner));
      this.activeSummaryProgress.delete(ownerKey(owner));
    }
  }
}

function isManualRequest(entry: KnowledgeEntry) {
  return (
    !entry.historical &&
    !entry.humanEdited &&
    entry.generation &&
    entry.generation.state !== 'complete'
  );
}

function shortLabel(title?: string) {
  return title?.replace(/\s+/gu, ' ').trim().slice(0, 100);
}

// Resolve once at bootstrap. A config edit while indexing must not grant access to new roots.
export function knowledgePaths(config: Partial<Pick<DiscoConfig, 'paths' | 'multi_tenancy'>>) {
  const home = getDiscoHome();
  const dataHome = process.env.DISCO_DATA_HOME
    ? expandHomePath(process.env.DISCO_DATA_HOME)
    : resolveDataHomeFromConfig(config, home);
  const tenancy = { multi_tenancy: { ...config.multi_tenancy } };
  return {
    dataHome,
    configPath: knowledgeConfigPath(dataHome),
    tenantBase: resolveTenantsBaseFolderFromConfig(tenancy, home),
    worktrees: (tenant: string) =>
      userWorkspacesDirectory(resolveTenantDataRootFromConfig(tenancy, dataHome, home, tenant)),
  };
}

/** Transcript cwd authorizes only explicitly linked files, never a directory crawl. */
export async function approvedTranscriptCwd(
  cwd: string | undefined,
  owner: KnowledgeOwner,
  codexHome: string,
  paths: ReturnType<typeof knowledgePaths>
): Promise<string | undefined> {
  if (!cwd || !isAbsolute(cwd) || dirname(resolve(cwd)) === resolve(cwd)) return undefined;
  const canonical = await realpath(cwd).catch(() => undefined);
  if (
    !canonical ||
    (process.platform === 'win32'
      ? canonical.toLowerCase() !== resolve(cwd).toLowerCase()
      : canonical !== resolve(cwd))
  )
    return undefined;
  const inside = (root: string, target: string) => {
    const child = relative(resolve(root), resolve(target));
    return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child));
  };
  const worktrees = paths.worktrees(owner.tenantId);
  const userRoot = resolveDiscoUserWorkspaceDirectory(worktrees, owner.userId);
  // Private provider state and sibling Disco accounts never become import roots.
  const managedRoots = [paths.dataHome, worktrees, paths.tenantBase];
  if (managedRoots.some((root) => inside(root, cwd) || inside(cwd, root)) && !inside(userRoot, cwd))
    return undefined;
  const privateRoots = [
    codexHome,
    dirname(paths.configPath),
    ...(JSON.parse(process.env.DISCO_KNOWLEDGE_PRIVATE_ROOTS || '[]') as string[]),
  ];
  if (privateRoots.some((root) => inside(root, cwd) || inside(cwd, root))) return undefined;
  return resolve(cwd);
}

export function excerpt(text: string, query: string): string {
  const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const positions = terms
    .map((term) => text.toLocaleLowerCase().indexOf(term))
    .filter((index) => index >= 0);
  const start = Math.max(0, (positions.length ? Math.min(...positions) : 0) - 100);
  return `${start ? '…' : ''}${text.slice(start, start + 1800)}${start + 1800 < text.length ? '…' : ''}`;
}
