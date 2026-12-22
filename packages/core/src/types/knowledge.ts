import type { KnowledgeInteractiveBlock } from './knowledge-interactive.js';

export { iconDomain, isKnowledgeIcon, knowledgeIconExamples } from './knowledge-icons.js';
export type { KnowledgeInteractiveBlock } from './knowledge-interactive.js';

/** Identity must come from authenticated server context, never a request body. */
export interface KnowledgeOwner {
  tenantId: string;
  userId: string;
}

export type KnowledgeSource = 'disco' | 'codex' | 'manual';
export type KnowledgeKind = 'conversation' | 'document' | 'note';
export type KnowledgeIndexStatus = 'pending' | 'indexed' | 'error';
export type KnowledgeParseStatus = 'pending' | 'parsed' | 'unsupported' | 'error';
export type KnowledgeMaterialType = 'conversation' | 'image' | 'document' | 'file' | 'note';
export type KnowledgeNoteType = 'knowledge' | 'summary' | 'overview';
/** Half-open UTF-16 coordinates in the sourceReferences version. No copied text. */
export interface KnowledgeCitation {
  /** Detail-only digest of the verified passage, used for citation identity. */
  textHash?: string;
  /** Computed from the original message heading, only for readers. */
  speaker?: 'user' | 'assistant';
  id: string;
  start: number;
  end: number;
}

export interface KnowledgeEdition {
  kind: 'case' | 'article';
  /** Private, stable concept identity. Independent of its label and shelf. */
  conceptId?: string;
  /** Navigation hierarchy only. Every article remains an L2 entry. */
  path?: string[];
  definition?: string;
  relatedConcepts?: string[];
  /** One case can supersede earlier evidence without erasing its source. */
  supersedes?: string[];
  wikiHtml?: string;
  wikiCitations?: Record<string, KnowledgeCitation>;
  domain: string;
  section: string;
  concept: string;
  /** New homonyms in another branch use a distinct identity. Existing keys stay stable. */
  scoped?: boolean;
  aliases: string[];
  /** A case carrying a self-contained, generalizable explanation. */
  standalone?: boolean;
  /** Has independent teaching value beyond a supporting illustration. */
  caseStudy?: boolean;
  /** Coordinates in the generated Markdown. References always resolve against the original. */
  paragraphs: Array<{
    start: number;
    end: number;
    citations: KnowledgeCitation[];
    standalone?: boolean;
    supplement?: boolean;
    interactive?: KnowledgeInteractiveBlock;
    calculation?: { expression: string; value: number; unit: string };
    /** Disambiguates a cited inline figure. The file is resolved afresh when read. */
    figureSubject?: string;
    image?: { id: string; attachmentId: string; caption: string };
  }>;
  caseIds?: string[];
  /** Digest of the selected cases and their original versions. */
  signature?: string;
}

export interface KnowledgeDirectoryItem {
  path?: string[];
  domain: string;
  section: string;
  articles: number;
  cases: number;
  /** Short previews for the encyclopedia, independent of search pagination. */
  links?: Array<{
    id: string;
    title: string;
    description?: string;
    chapters?: Array<{ id: string; title: string }>;
    kind: KnowledgeEdition['kind'];
  }>;
}
export type KnowledgeProcessingFilter =
  | 'index_error'
  | 'parse_error'
  | 'metadata_only'
  | 'summary_error';
export interface KnowledgeOrganization {
  topic: string;
  summary?: string;
  level: 'source' | 'summary' | 'knowledge';
  state: 'draft' | 'reviewed';
  tags?: string[];
  sourceEntryIds?: string[];
}
export interface KnowledgeSummaryProgress {
  /** Stage actually requested from the model, independent of chunking. */
  operation?: 'extract' | 'decide' | 'write' | 'review';
  phase: 'queued' | 'waiting_model' | 'processing';
  stage: 'map' | 'reduce';
  completed: number;
  total: number;
  requestStartedAt?: string;
  stageLevel?: number;
}
export interface KnowledgeGeneration {
  state: 'queued' | 'running' | 'failed' | 'complete';
  message?: string;
  attempts?: number;
  retryAt?: string;
  requestedTitle?: string;
  progress?: KnowledgeSummaryProgress;
  lastAttemptAt?: string;
}

export interface KnowledgeSourceVersion {
  kind: 'codex-rollout' | 'codex-sqlite';
  sha256: string;
  byteLength: number;
  recordCount: number;
  firstEventAt?: string;
  lastEventAt?: string;
  complete: boolean;
  malformedRecords: number;
  /** Stable per-thread SQLite projection watermark, not the whole database mtime. */
  signature?: string;
  /** Nonempty user/assistant messages after filtering injected app context. */
  visibleMessages?: number;
  /** Codex internal worker transcript. Keep the original, skip automatic synthesis. */
  subagent?: boolean;
}

export interface KnowledgeAttachment {
  id?: string;
  name: string;
  /** Relative to this owner's portable library. */
  relativePath?: string;
  sourceUrl?: string;
  mimeType?: string;
  sizeBytes?: number;
}

/** The exact readable source version used when a note was created or generated. */
export interface KnowledgeSourceReference {
  id: string;
  title: string;
  contentHash: string;
}

export type KnowledgeSourceRevisionStatus = 'current' | 'changed' | 'deleted' | 'unknown';

/** Server-attested local reading projection, valid only for this complete Markdown hash. */
export interface KnowledgeParseProjection {
  kind: 'geospatial';
  version: 1;
  contentHash: string;
}

export interface ConversationActivity {
  /** Hash of the ordered, visible turns. Excludes archive labels, filenames and tool status. */
  fingerprint: string;
  lastInteractionAt: string;
  archived?: boolean;
  busy?: boolean;
  removed?: boolean;
  requested?: string;
}
export interface KnowledgePassage {
  title: string;
  mode: 'session' | 'archive' | 'codex' | 'snapshot';
  sessionId?: string;
  messageId?: string;
  messages: Array<{ role: string; at: string; text: string; highlight?: [number, number] }>;
  earlier?: number;
  later?: number;
}
export interface KnowledgeEntry {
  conversation?: ConversationActivity;
  parentSourceId?: string;
  id: string;
  title: string;
  kind: KnowledgeKind;
  source: KnowledgeSource;
  sourceId: string;
  createdAt: string;
  updatedAt: string;
  humanEdited: boolean;
  relativePath: string;
  sizeBytes: number;
  indexStatus: KnowledgeIndexStatus;
  materialType?: KnowledgeMaterialType;
  organization?: KnowledgeOrganization;
  generation?: KnowledgeGeneration;
  indexMessage?: string;
  indexAttempts?: number;
  indexRetryAt?: string;
  summaryMessage?: string;
  summaryAttempts?: number;
  summaryRetryAt?: string;
  summaryProgress?: KnowledgeSummaryProgress;
  summaryAttemptedAt?: string;
  summaryDisposition?: 'summarized' | 'archive_only';
  summaryReason?: string;
  /** Distinguishes a locally computed file inventory from model-based synthesis. */
  summaryMode?: 'structured_overview' | 'model';
  /** Local overview renderer/classifier version; old automatic drafts can be rebuilt. */
  summaryFormatVersion?: number;
  edition?: KnowledgeEdition;
  /** Derived on read. Generated content with invalid dependencies is withheld. */
  needsReview?: boolean;
  /** Superseded import copies remain readable/exportable, outside the normal catalog. */
  historical?: boolean;
  sourceUpdatedAt?: string;
  sourceUrl?: string;
  attachments?: KnowledgeAttachment[];
  snippet?: string;
  /** Transient catalog body match: UTF-16 snippet start in this exact content version. */
  searchMatch?: {
    /** Zero-based paragraph for the public in-article anchor. */
    paragraph?: number;
    offset: number;
    contentHash: string;
    citation?: boolean;
    excerpt?: { id: string; start: number; offset: number };
  };
  derivedFrom?: { entryId: string; contentHash: string };
  sourceReferences?: KnowledgeSourceReference[];
  summaryContentHash?: string;
  /** An empty Disco session is archived, but does not call the summary model. */
  emptyConversation?: boolean;
  sourceVersion?: KnowledgeSourceVersion;
  titleProjectionVersion?: number;
  parseStatus?: KnowledgeParseStatus;
  parseMessage?: string;
  parseAttempts?: number;
  parseRetryAt?: string;
  parseRetryable?: boolean;
  parseProjection?: KnowledgeParseProjection;
}

export interface KnowledgeEntryDetail {
  /** Optional reading window. Omitted when returning the complete editable Markdown. */
  page?: { offset: number; totalChars: number; nextOffset: number | null; hasMore: boolean };
  entry: KnowledgeEntry;
  markdown: string;
  /** Used to prevent an indexing job from marking a newer edit as indexed. */
  contentHash: string;
  sources?: Array<{
    id: string;
    title: string;
    kind?: KnowledgeKind;
    available: boolean;
    /** Older servers may omit this field; missing provenance is never assumed current. */
    revisionStatus?: KnowledgeSourceRevisionStatus;
  }>;
}

export interface KnowledgeUploadResult extends KnowledgeEntryDetail {
  parsing?: { status: 'parsed' | 'unsupported' | 'error' | 'protected'; message?: string };
}

export interface KnowledgeSourceInput {
  parentSourceId?: string;
  source: KnowledgeSource;
  sourceId: string;
  title: string;
  kind: KnowledgeKind;
  markdown: string;
  activity?: Pick<ConversationActivity, 'archived' | 'busy' | 'removed'>;
  /** Complete original transcript or record, encoded as JSONL. Never truncated. */
  rawContent?: string;
  sourceUpdatedAt?: string;
  sourceUrl?: string;
  attachments?: KnowledgeAttachment[];
  derivedFrom?: { entryId: string; contentHash: string };
  sourceReferences?: KnowledgeSourceReference[];
  sourceVersion?: KnowledgeSourceVersion;
  titleProjectionVersion?: number;
  organization?: KnowledgeOrganization;
  generation?: KnowledgeGeneration;
  summaryMode?: 'structured_overview' | 'model';
  summaryFormatVersion?: number;
  edition?: KnowledgeEdition;
  /** Server-only: automatic drafts remain writable until a human edits them. */
  automated?: boolean;
  /** Server-only commit guard for summaries generated from these exact source versions. */
  expectedSources?: Array<{ id: string; contentHash: string; updatedAt?: string }>;
  /** Server-only extraction commit guard against a replaced original attachment. */
  expectedAttachmentId?: string;
}

export interface KnowledgeListOptions {
  edition?: KnowledgeEdition['kind'] | 'wiki';
  domain?: string;
  section?: string;
  query?: string;
  kind?: KnowledgeKind;
  source?: KnowledgeSource;
  materialType?: KnowledgeMaterialType;
  level?: KnowledgeOrganization['level'];
  topic?: string;
  reviewState?: KnowledgeOrganization['state'];
  includeHistory?: boolean;
  noteType?: KnowledgeNoteType | 'personal';
  processing?: KnowledgeProcessingFilter;
  sort?: 'updated' | 'curated';
  offset?: number;
  limit?: number;
}

export interface KnowledgeListResult {
  entries: KnowledgeEntry[];
  total: number;
}

export interface KnowledgeCatalogResult extends KnowledgeListResult {
  status: KnowledgeLibraryStatus;
  overview: KnowledgeOverview;
}

export interface KnowledgeOverview {
  directory?: KnowledgeDirectoryItem[];
  /** Generated paths for visible top-level categories of this library only. */
  domainIcons?: Array<{ domain: string; path: string }>;
  /** Accessible by original link, omitted from directory and search. */
  unlistedArticleIds?: string[];
  /** Latest readable automatic results for this owner, independent of catalog filters. */
  latest?: Partial<
    Record<KnowledgeEdition['kind'], Pick<KnowledgeEntry, 'id' | 'title' | 'updatedAt'>>
  >;
  topics: Array<{ topic: string; count: number }>;
  noteTopics?: Array<{ topic: string; count: number }>;
  counts: Record<KnowledgeOrganization['level'], number>;
  materials: Record<KnowledgeMaterialType, number>;
  issues?: {
    sources: {
      indexErrors: number;
      parseErrors: number;
      metadataOnly: number;
      summaryErrors: number;
    };
    notes: { indexErrors: number; summaryErrors: number };
  };
}

/** Owner-local progress for one automatic conversation batch. No processing history. */
export interface KnowledgeSummaryBatch {
  state: 'checking' | 'running' | 'completed' | 'empty';
  total: number;
  completed: number;
  processing: number;
  pending: number;
  current?: string;
  next?: string;
  /** Deferred since the snapshot. Completed, processing, pending and skipped add up to total. */
  skipped?: number;
  added: number;
  updated: number;
  checkedAt: string;
  completedAt?: string;
  nextCheckAt?: string;
}

export interface KnowledgeLibraryStatus {
  total: number;
  conversations: number;
  documents: number;
  notes: number;
  humanEdited: number;
  pendingIndex: number;
  deleted: number;
  totalBytes: number;
  lastReconciledAt?: string;
  sync?: {
    state: 'idle' | 'running' | 'error';
    message?: string;
    lastCompletedAt?: string;
    processed?: number;
    intervalSeconds?: number;
    nextRunAt?: string;
  };
  processing?: {
    index: {
      pending: number;
      indexed: number;
      failed: number;
      unsupported: number;
      active?: string;
      message?: string;
    };
    summary: {
      batch?: KnowledgeSummaryBatch;
      pending: number;
      completed: number;
      failed: number;
      /** Eligible originals only. Writing or updating an article never enlarges this denominator. */
      sources?: { total: number; completed: number; waitingForIndex: number; partial?: number };
      /** Last worker attempt for this owner in this process, including unfinished runs. */
      lastRunAt?: string;
      pendingArticles?: number;
      /** One ready topic from this library, not a promise about scheduling order. */
      pendingArticleTitle?: string;
      pendingArticleStep?: 'revise' | 'review';
      /** A short preview for this owner. No source links or original message bodies. */
      queue?: Array<{
        action: 'analyze' | 'continue' | 'write' | 'revise' | 'review' | 'organize';
        title: string;
      }>;
      internalThreads?: number;
      queueReason?: 'busy' | 'interval' | 'scheduled';
      activeArticleTitle?: string;
      /** Article drafts parked by the reviewer for the current evidence only. */
      awaitingEvidence?: number;
      articleRetries?: Array<{ title: string; message: string; retryAt: string }>;
      state?: 'running' | 'queued' | 'archiving' | 'indexing' | 'retry' | 'paused' | 'idle';
      archivedOnly?: number;
      progress?: KnowledgeSummaryProgress;
      active?: string;
      message?: string;
    };
  };
  engine?: { status: 'ready' | 'unavailable' | 'disabled'; message?: string };
}
