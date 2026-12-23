import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  createDefaultDiscoAgentProfile,
  type DiscoAgentProfile,
  normalizeDiscoAgentProfile,
  profileBody,
  profileDocument,
  reconcileDiscoAgentProfile,
  renderDiscoAgentProfileFiles,
} from '@disco/core';
import {
  type AgentLearningPlan,
  type AgentLearningReviewInput,
  type AgentLearningReviewRequest,
  type AgentLearningReviewResult,
  type AgentLearningSnapshot,
  agentMemoryFingerprint,
  type CapabilitySettings,
  capabilityKey,
  completeAgentLearningReview,
  getAgentLearningStatus,
  isSkillStaging,
  memoryAvailable,
  memoryField,
  memoryFiles,
  memoryHash,
  normalizeRelative,
  parseMemory,
  readAgentCapabilitySettings,
  readDiscoAgentMemories,
  recordAgentMemoryChange,
} from '@disco/core/agent-runtime';
import {
  AgentRepository,
  SessionRepository,
  SkillLifecycleRepository,
  TaskRepository,
  type TenantScopeAwareDatabase,
} from '@disco/core/db';
import { BadRequest, NotAuthenticated, NotFound } from '@disco/core/feathers';
import type {
  Agent,
  AgentCapabilityEntry,
  AgentCapabilityKind,
  AgentCapabilityPatch,
  AgentID,
  AgentMemoryUpsertInput,
  AuthenticatedParams,
  DiscoSkillInstallInput,
  UserID,
} from '@disco/core/types';
import { evidenceBatch, evidenceHash } from '../knowledge/evidence-plan.js';
import {
  type Change,
  decorate,
  formatRecord,
  type Journal,
  key,
  manual,
  memoryItems,
  planDecisions,
  planProfileMoves,
  planWrite,
} from './agent-memory.js';
import {
  adoptExistingAgentSkill,
  installManagedDiscoSkill,
  patchManagedDiscoSkill,
} from './skill-lifecycle.js';

const MAX_EDITABLE_CAPABILITY_BYTES = 512 * 1024;
const SETTINGS_RELATIVE_PATH = '.disco/capabilities.json';
const PROFILE_RELATIVE_PATH = '.disco/agent.json';

const PROFILE_DOCUMENTS = {
  '.disco/IDENTITY.md': 'identity',
  '.disco/RESPONSIBILITIES.md': 'responsibilities',
  '.disco/SOUL.md': 'soul',
} as const;

interface DiscoveredCapability extends AgentCapabilityEntry {
  absolutePath: string;
  memory?: NonNullable<AgentCapabilityEntry['memory']> & { retired?: boolean };
}

function writeManagedWorkspaceFile(target: string, content: string): void {
  mkdirSync(path.dirname(target), { recursive: true });
  const normalized = content.replace(/^\uFEFF/u, '').replace(/\r?\n/gu, '\n');
  const serialized =
    process.platform === 'win32' && target.toLowerCase().endsWith('.md')
      ? `\uFEFF${normalized}`
      : normalized;
  if (existsSync(target) && readFileSync(target, 'utf8') === serialized) return;
  const temporary = `${target}.tmp-${process.pid}`;
  writeFileSync(temporary, serialized, 'utf8');
  try {
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function capabilityId(agentId: string, kind: AgentCapabilityKind, relativePath: string): string {
  return `agentcap_${createHash('sha256')
    .update(`${agentId}:${capabilityKey(kind, relativePath)}`)
    .digest('hex')
    .slice(0, 24)}`;
}

function settingsPath(workspacePath: string): string {
  return path.join(workspacePath, ...SETTINGS_RELATIVE_PATH.split('/'));
}

function profilePath(workspacePath: string): string {
  return path.join(workspacePath, ...PROFILE_RELATIVE_PATH.split('/'));
}

function writeMissingWorkspaceFile(target: string, content: string): void {
  if (existsSync(target)) return;
  writeManagedWorkspaceFile(target, content);
}

function writeAgentProfile(workspacePath: string, profile: DiscoAgentProfile): void {
  const target = profilePath(workspacePath);
  writeManagedWorkspaceFile(target, `${JSON.stringify(profile, null, 2)}\n`);
}

function safeMemoryBasename(topic: string): string {
  const normalized = topic
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Windows filenames must exclude control characters.
    .replace(/[<>:"/\\|?*\u0000-\u001F]/gu, '-')
    .replace(/\s+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^[. -]+|[. -]+$/gu, '')
    .slice(0, 64);
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;
  if (normalized && !reserved.test(normalized)) return normalized;
  return `memory-${createHash('sha256').update(topic).digest('hex').slice(0, 12)}`;
}

function journalPath(root: string) {
  return path.join(root, '.disco', 'memory-changes.json');
}

function readJournal(root: string): Journal {
  const file = journalPath(root);
  if (!existsSync(file)) return { history: [], deleted: [], dismissed: [] };
  const { history, deleted, dismissed, writing, profileWrites, profileWrite } = JSON.parse(
    readFileSync(file, 'utf8')
  ) as Journal & { profileWrite?: Change['edits'][number] };
  if (![deleted, dismissed, history].every(Array.isArray))
    throw new BadRequest('记忆变更记录损坏，已保留原文件。');
  // Recover interrupted commits only. Never replay stale suggestions from an older version.
  return {
    history,
    deleted,
    dismissed,
    writing,
    profileWrites: profileWrites ?? (profileWrite ? [profileWrite] : undefined),
  };
}
function persist(root: string, log: Journal) {
  writeManagedWorkspaceFile(journalPath(root), JSON.stringify(log));
}

// Files are always resolved through the owned workspace, never from a proposal or journal path.
function finishWrites(agent: Agent, log: Journal, discovered: DiscoveredCapability[]) {
  if (!log.writing) return;
  // An empty replacement is a deletion. Resolve IDs against this agent only.
  // Replaying a deletion after a crash must also work if the old file is gone.
  const writes = log.writing.flatMap((batch) =>
    batch.edits.flatMap((edit) => {
      const target = discovered.find((x) => x.kind === 'memory' && x.id === edit.id);
      if (!target && edit.after === '') return [];
      if (
        !target ||
        typeof edit.after !== 'string' ||
        (edit.disable && edit.after !== edit.before) ||
        (target.content !== edit.before && target.content !== edit.after)
      )
        throw new BadRequest('记忆已被其他操作改动，已停止恢复，原文尚在。');
      return [{ target, body: edit.after, disable: edit.disable }];
    })
  );
  // Publish the role first. A restart can replay this step or the remaining
  // memory edits without ever retiring a rule before its destination exists.
  if (log.profileWrites?.length) {
    const profile = readProfile(agent.workspace_path);
    for (const edit of log.profileWrites) {
      const target = discovered.find((x) => x.id === edit.id && x.kind === 'profile');
      const field =
        target && PROFILE_DOCUMENTS[target.relative_path as keyof typeof PROFILE_DOCUMENTS];
      if (
        !field ||
        ![edit.before, edit.after].includes(profile.documents[field]) ||
        ![edit.before, edit.after].includes(target.content)
      )
        throw new BadRequest('核心设定已变化，未覆盖后来的编辑。');
      profile.documents[field] = edit.after;
    }
    saveProfile(agent.workspace_path, profile);
    delete log.profileWrites;
  }
  for (const { target, body, disable } of writes) {
    if (body && !disable) writeManagedWorkspaceFile(target.absolutePath, body);
  }
  const removed = new Set(
    log.writing.flatMap((x) => x.edits.filter((e) => e.after === '').map((e) => e.id))
  );
  if (removed.size || writes.some((x) => x.disable)) {
    const settings = readAgentCapabilitySettings(agent.workspace_path);
    for (const { target, body, disable } of writes) {
      const name = capabilityKey('memory', target.relative_path);
      if (disable) settings.enabled[name] = false;
      else if (!body) delete settings.enabled[name];
    }
    writeAgentCapabilitySettings(agent.workspace_path, settings);
    for (const { target, body } of writes) {
      if (!body) rmSync(target.absolutePath);
    }
    log.history = log.history.filter((c) => !c.edits.some((e) => removed.has(e.id)));
  }
  if (log.writing.length) refreshMemories(agent.workspace_path);
  delete log.writing;
  persist(agent.workspace_path, log);
}
function commit(
  agent: Agent,
  log: Journal,
  edits: Change[],
  profileWrites: Change['edits'] = [],
  remember: Change[] = edits
) {
  const entries = discoverAgentCapabilityFiles(agent.agent_id, agent.workspace_path, false, true);
  const touched = new Set<string>();
  for (const edit of [...profileWrites, ...edits.flatMap((x) => x.edits)]) {
    if (touched.has(edit.id) || !entries.some((x) => x.id === edit.id && x.content === edit.before))
      throw new BadRequest('同一项只能整理一次，资料有变动时请重新核对。');
    touched.add(edit.id);
  }
  for (const c of edits) for (const e of c.edits) if (e.disable) touched.delete(e.id);
  log.history = log.history.filter((c) => !c.edits.some((x) => touched.has(x.id)));
  // A merge or removal must not keep the discarded record in an undo copy.
  log.history.push(
    ...remember.filter((c) => c.edits.every((edit) => !edit.disable && edit.after !== ''))
  );
  if (profileWrites.length) log.profileWrites = profileWrites;
  log.writing = edits;
  persist(agent.workspace_path, log);
  finishWrites(agent, log, entries);
}
export function currentAgentEntries(agent: Agent, log = readJournal(agent.workspace_path)) {
  const files = discoverAgentCapabilityFiles(agent.agent_id, agent.workspace_path, false, true);
  // Reuse the already-read version when checking expiration on a paginated review.
  purgeRetired(agent, false, files, log);
  const entries = files.filter((x) => !x.memory?.retired);
  decorate(entries, log);
  for (const entry of entries) {
    if (entry.kind !== 'profile') continue;
    const field = PROFILE_DOCUMENTS[entry.relative_path as keyof typeof PROFILE_DOCUMENTS];
    if (!field) continue;
    const summary =
      field === 'identity'
        ? agent.display_name
        : field === 'responsibilities'
          ? agent.description?.trim() || undefined
          : undefined;
    const revision = evidenceHash([entry.content, entry.enabled, summary]);
    const body = profileBody(field, entry.content);
    entry.profile = {
      field,
      body,
      summary,
      revision,
    };
    entry.description = (body || summary || '').replace(/^[-*#>\s]+/gmu, '').replace(/\s+/gu, ' ');
  }
  return entries;
}
function getMemory(agent: Agent, id: string) {
  const entry = currentAgentEntries(agent).find((x) => x.id === id);
  if (!entry) throw new NotFound('记忆不存在，请刷新');
  return publicCapability(entry);
}
function upsertAgentMemory(
  agent: Agent,
  input: AgentMemoryUpsertInput,
  automated: boolean,
  prompt: string
): AgentCapabilityEntry {
  const root = agent.workspace_path;
  const log = readJournal(root);
  const entries = currentAgentEntries(agent, log);
  const items = memoryItems(entries);
  const plan = planWrite(items, input, log, automated, prompt);
  if (plan.item) {
    if (plan.edit) {
      if (automated && log.dismissed.includes(plan.edit.id))
        throw new BadRequest('已保留用户拒绝修改的原记忆。');
      commit(agent, log, [plan.edit]);
    }
    return getMemory(agent, plan.item.id);
  }
  if (!plan.newText || !plan.topic) throw new BadRequest('没有可保存的记忆');
  const memoryRoot = path.join(root, '.disco', 'memory');
  const stem = safeMemoryBasename(plan.topic);
  let target = path.join(memoryRoot, stem + '.md');
  for (let n = 1; lstatSync(target, { throwIfNoEntry: false }); n++)
    target = path.join(memoryRoot, stem + '-' + n + '.md');
  writeManagedWorkspaceFile(target, plan.newText);
  const relative = normalizeRelative(path.relative(root, target));
  const settings = readAgentCapabilitySettings(root);
  settings.enabled[capabilityKey('memory', relative)] ??= true;
  writeAgentCapabilitySettings(root, settings);
  refreshMemories(root);
  return getMemory(agent, capabilityId(agent.agent_id, 'memory', relative));
}
function renderMemoryIndex(
  workspacePath: string,
  memories = readDiscoAgentMemories(workspacePath)
): void {
  const lines = memories.map(({ relativePath, record: item }) => {
    const indexTarget = relativePath.slice('.disco/'.length);
    return `- [${item.topic}](${indexTarget})`;
  });
  writeManagedWorkspaceFile(
    path.join(workspacePath, '.disco', 'MEMORY.md'),
    `# 长期记忆索引\n\n${lines.length > 0 ? lines.join('\n') : '尚未记录。'}\n`
  );
}

function refreshMemories(root: string) {
  const memories = readDiscoAgentMemories(root);
  renderMemoryIndex(root, memories);
  recordAgentMemoryChange(root, memories);
}

export interface AgentProfileScaffoldInput {
  workspacePath: string;
  displayName: string;
  responsibilities?: string | null;
}

function checkAgentFiles(root: string) {
  for (const file of [
    root,
    path.join(root, '.disco'),
    path.join(root, '.disco', 'memory'),
    path.join(root, '.disco', 'MEMORY.md'),
    path.join(root, '.disco', 'USER.md'),
    ...Object.keys(PROFILE_DOCUMENTS).map((relative) => path.join(root, relative)),
    settingsPath(root),
    profilePath(root),
    journalPath(root),
    path.join(root, '.disco', 'learning.json'),
  ]) {
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new BadRequest('记忆目录及配置文件不能使用链接');
  }
}

export function ensureAgentProfileScaffoldForWorkspace(
  input: AgentProfileScaffoldInput
): DiscoAgentProfile {
  const workspacePath = input.workspacePath;
  checkAgentFiles(workspacePath);
  const discoDirectory = path.join(workspacePath, '.disco');
  const displayName = input.displayName.trim() || '智能体';
  const responsibilities = input.responsibilities?.trim() || '根据用户后续指示维护自己的长期职责。';

  mkdirSync(path.join(discoDirectory, 'memory'), { recursive: true });
  mkdirSync(path.join(workspacePath, 'skills'), { recursive: true });
  const file = profilePath(workspacePath);
  const seed = { displayName, responsibilities };
  // Only a missing profile should be initialized. A read or parse failure must
  // never turn a refresh into a reset of the user's existing persona.
  let profile: DiscoAgentProfile;
  try {
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/u, '');
    profile = normalizeDiscoAgentProfile(JSON.parse(raw), seed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    profile = createDefaultDiscoAgentProfile(seed);
  }
  profile = reconcileDiscoAgentProfile(profile, { displayName, responsibilities });
  const legacy = profileBody('user_preferences', profile.documents.user_preferences);
  if (legacy) {
    // Publish before clearing the old field. A restart can safely rerun this transfer.
    const relative = '.disco/memory/preferences-' + memoryHash(legacy) + '.md';
    const target = path.join(workspacePath, relative);
    const settings = readAgentCapabilitySettings(workspacePath);
    const oldKey = capabilityKey('profile', '.disco/USER.md');
    const currentKey = capabilityKey('memory', relative);
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isFile() || parseMemory(readFileSync(target, 'utf8'), relative).body !== legacy)
        throw new BadRequest('迁入用户偏好时发现另一份内容，未覆盖。');
    } else {
      settings.enabled[currentKey] = settings.enabled[oldKey] !== false;
      writeAgentCapabilitySettings(workspacePath, settings);
      writeManagedWorkspaceFile(
        target,
        formatRecord({ topic: '用户偏好', body: legacy, scope: '', operation: 'import' })
      );
    }
    profile.documents.user_preferences =
      createDefaultDiscoAgentProfile(seed).documents.user_preferences;
    renderMemoryIndex(workspacePath);
  }
  writeAgentProfile(workspacePath, profile);
  for (const [relativePath, content] of Object.entries(renderDiscoAgentProfileFiles(profile))) {
    const target = path.join(workspacePath, ...relativePath.split('/'));
    writeManagedWorkspaceFile(target, content);
  }
  writeMissingWorkspaceFile(
    settingsPath(workspacePath),
    '{\n  "version": 1,\n  "enabled": {}\n}\n'
  );
  if (!existsSync(path.join(discoDirectory, 'MEMORY.md'))) renderMemoryIndex(workspacePath);
  return profile;
}

function writeAgentCapabilitySettings(workspacePath: string, settings: CapabilitySettings): void {
  const target = settingsPath(workspacePath);
  writeManagedWorkspaceFile(target, `${JSON.stringify(settings, null, 2)}\n`);
}

export function isAgentCapabilityEnabled(
  workspacePath: string,
  kind: AgentCapabilityKind,
  relativePath: string
): boolean {
  return (
    readAgentCapabilitySettings(workspacePath).enabled[capabilityKey(kind, relativePath)] !== false
  );
}

function markdownMetadata(content: string, fallbackName: string) {
  const frontmatter = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/u)?.[1] ?? '';
  const scalar = (key: string) =>
    frontmatter
      .match(new RegExp(`^${key}:\\s*(.+)$`, 'mu'))?.[1]
      ?.trim()
      .replace(/^['"]|['"]$/gu, '');
  const heading = content.match(/^#\s+(.+)$/mu)?.[1]?.trim();
  const description =
    scalar('description') ||
    content
      .replace(/^---[\s\S]*?---\s*/u, '')
      .replace(/<!--[\s\S]*?-->/gu, '')
      .replace(/^#.*$/gmu, '')
      .split(/\r?\n\s*\r?\n/u)
      .map((part) => part.replace(/\s+/gu, ' ').trim())
      .find(Boolean) ||
    '暂无说明。';
  return {
    name: scalar('name') || heading || fallbackName,
    description,
  };
}

export function discoverAgentCapabilityFiles(
  agentId: AgentID,
  workspacePath: string,
  skillsOnly = false,
  includeRetired = false
): DiscoveredCapability[] {
  const root = path.resolve(workspacePath);
  for (const item of [
    root,
    path.join(root, '.disco'),
    settingsPath(root),
    profilePath(root),
    journalPath(root),
    path.join(root, '.disco', 'memory'),
    path.join(root, 'skills'),
  ]) {
    if (lstatSync(item, { throwIfNoEntry: false })?.isSymbolicLink()) return [];
  }
  const settings = readAgentCapabilitySettings(root);
  const candidates: Array<{
    kind: AgentCapabilityKind;
    absolutePath: string;
    removable: boolean;
  }> = [];

  if (!skillsOnly)
    for (const profileName of ['IDENTITY.md', 'RESPONSIBILITIES.md', 'SOUL.md'] as const) {
      const profilePath = path.join(root, '.disco', profileName);
      if (existsSync(profilePath)) {
        candidates.push({ kind: 'profile', absolutePath: profilePath, removable: false });
      }
    }

  for (const skillDirectory of existsSync(path.join(root, 'skills'))
    ? readdirSync(path.join(root, 'skills'), { withFileTypes: true })
    : []) {
    if (!skillDirectory.isDirectory() || isSkillStaging(skillDirectory.name)) continue;
    const skillPath = path.join(root, 'skills', skillDirectory.name, 'SKILL.md');
    if (lstatSync(skillPath, { throwIfNoEntry: false })?.isFile())
      candidates.push({ kind: 'skill', absolutePath: skillPath, removable: true });
  }

  if (!skillsOnly)
    for (const memoryPath of memoryFiles(root)) {
      candidates.push({ kind: 'memory', absolutePath: memoryPath, removable: true });
    }

  return candidates
    .map(({ kind, absolutePath, removable }): DiscoveredCapability | null => {
      const resolved = path.resolve(absolutePath);
      const relativePath = normalizeRelative(path.relative(root, resolved));
      if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath))
        return null;
      const raw = readFileSync(resolved, 'utf8').replace(/^\uFEFF/u, '');
      const content = kind === 'memory' ? raw.replace(/\r\n/gu, '\n') : raw;
      const metadata = markdownMetadata(content, path.basename(path.dirname(resolved)));
      const stats = statSync(resolved);
      const memory = kind === 'memory' ? parseMemory(content, relativePath) : undefined;
      if (memory?.retired && !includeRetired) return null;
      return {
        id: capabilityId(agentId, kind, relativePath),
        agent_id: agentId,
        kind,
        memory,
        name: memory?.topic ?? metadata.name,
        description: memory?.brief || memory?.scope || metadata.description,
        relative_path: relativePath,
        content,
        enabled: settings.enabled[capabilityKey(kind, relativePath)] !== false,
        editable: true,
        removable,
        updated_at:
          (kind === 'memory' ? memoryField(content, 'updated_at') : undefined) ??
          stats.mtime.toISOString(),
        absolutePath: resolved,
      };
    })
    .filter((entry): entry is DiscoveredCapability => entry !== null)
    .sort(
      (left, right) =>
        left.kind.localeCompare(right.kind) || left.name.localeCompare(right.name, 'zh-CN')
    );
}

async function authorizedAgent(
  db: TenantScopeAwareDatabase,
  params: AuthenticatedParams | undefined
): Promise<Agent> {
  const user = params?.user;
  if (!user?.user_id) throw new NotAuthenticated('Authentication required');
  const agentId = params?.query?.agent_id;
  if (typeof agentId !== 'string' || !agentId) {
    throw new BadRequest('agent_id query is required');
  }
  const agent = await new AgentRepository(db).findOwnedById(agentId, user.user_id);
  if (agent?.state !== 'ready' || agent.archived) throw new NotFound('Agent workspace not found');
  // Agent memory and self-authored capabilities are personal data. Admin roles
  // manage accounts, not another user's private agent mind, so there is no
  // elevated-role bypass here.
  const root = agent.workspace_path;
  checkAgentFiles(root);
  const journal = readJournal(root);
  if (journal.writing)
    finishWrites(agent, journal, discoverAgentCapabilityFiles(agent.agent_id, root, false, true));
  ensureAgentProfileScaffoldForWorkspace({
    workspacePath: agent.workspace_path,
    displayName: agent.display_name,
    responsibilities: agent.description,
  });
  return agent;
}

// The expiry clock is checked at prompt time too. Only the owner service mutates files.
// Legacy material is removed only by an explicit owner-scoped cleanup.
export function purgeExpiredMemories(agent: Agent, includeLegacy = false) {
  checkAgentFiles(agent.workspace_path);
  const files = discoverAgentCapabilityFiles(agent.agent_id, agent.workspace_path, false, true);
  return purgeRetired(agent, includeLegacy, files, readJournal(agent.workspace_path));
}

function purgeRetired(
  agent: Agent,
  includeLegacy: boolean,
  files: DiscoveredCapability[],
  log: Journal
) {
  const edits: Change['edits'] = [];
  for (const { id, content, memory } of files) {
    if (!memory?.retired) continue;
    const status = memoryField(content, 'status') ?? 'active';
    const expired =
      status === 'active' && memory.expiresAt && Date.parse(memory.expiresAt) <= Date.now();
    if (expired || (includeLegacy && (status === 'reference' || status === 'archived')))
      edits.push({ id, before: content, after: '' });
  }
  if (!edits.length) return 0;
  if (log.writing) throw new BadRequest('记忆正在写入。');
  commit(agent, log, [
    { id: evidenceHash(edits), at: new Date().toISOString(), reason: '清理失效记忆', edits },
  ]);
  return edits.length;
}

function publicCapability(entry: DiscoveredCapability): AgentCapabilityEntry {
  const { absolutePath: _absolutePath, ...result } = entry;
  return result;
}

async function capabilitiesWithLifecycle(
  db: TenantScopeAwareDatabase,
  agent: Agent
): Promise<AgentCapabilityEntry[]> {
  const discovered = currentAgentEntries(agent);
  const records = (await new SkillLifecycleRepository(db).findRecords()).filter(
    (record) =>
      record.scope === 'agent' &&
      record.owner_user_id === agent.created_by &&
      record.agent_id === agent.agent_id &&
      record.status !== 'uninstalled'
  );
  const byRelativePath = new Map(
    records.map((record) => [normalizeRelative(record.relative_path).toLowerCase(), record])
  );
  for (const entry of discovered) {
    const relativePath = normalizeRelative(entry.relative_path).toLowerCase();
    if (entry.kind !== 'skill' || byRelativePath.has(relativePath)) continue;
    const adopted = await adoptExistingAgentSkill({
      db,
      actorUserId: agent.created_by,
      agent,
      relativePath: entry.relative_path,
      name: entry.name,
      description: entry.description,
      enabled: entry.enabled,
    });
    byRelativePath.set(relativePath, adopted);
  }
  return discovered.map((entry) => {
    const lifecycle =
      entry.kind === 'skill'
        ? byRelativePath.get(normalizeRelative(entry.relative_path).toLowerCase())
        : undefined;
    return {
      ...publicCapability(entry),
      enabled: lifecycle ? lifecycle.status === 'enabled' : entry.enabled,
      lifecycle,
    };
  });
}

function readProfile(workspacePath: string) {
  try {
    return JSON.parse(
      readFileSync(profilePath(workspacePath), 'utf8').replace(/^\uFEFF/u, '')
    ) as DiscoAgentProfile;
  } catch {
    throw new BadRequest('The canonical agent profile is unavailable');
  }
}

function updateProfileDocument(workspacePath: string, relativePath: string, content: string): void {
  const documentKey =
    PROFILE_DOCUMENTS[normalizeRelative(relativePath) as keyof typeof PROFILE_DOCUMENTS];
  if (!documentKey) throw new BadRequest('This generated profile document is not editable');
  const profile = readProfile(workspacePath);
  profile.documents[documentKey] = profileDocument(
    profile,
    documentKey,
    profileBody(documentKey, content)
  );
  saveProfile(workspacePath, profile);
}

function saveProfile(workspacePath: string, profile: DiscoAgentProfile) {
  profile.updated_at = new Date().toISOString();
  writeAgentProfile(workspacePath, profile);
  for (const [generatedPath, generatedContent] of Object.entries(
    renderDiscoAgentProfileFiles(profile)
  )) {
    writeManagedWorkspaceFile(
      path.join(workspacePath, ...generatedPath.split('/')),
      generatedContent
    );
  }
}

function validateProfileEdit(content: string) {
  if (
    typeof content !== 'string' ||
    Buffer.byteLength(content, 'utf8') > MAX_EDITABLE_CAPABILITY_BYTES ||
    /<!--\s*disco:/iu.test(content)
  )
    throw new BadRequest('请只填写人设正文，去掉内部标记，内容不能超过 512 KiB。');
}

function patchProfile(agent: Agent, id: string, data: AgentCapabilityPatch) {
  const root = agent.workspace_path;
  const log = readJournal(root);
  const all = currentAgentEntries(agent, log);
  const entry = all.find((x) => x.id === id);
  const current = entry?.profile;
  if (!entry || !current) throw new NotFound('人设已移除');
  if (data.revision !== undefined && data.revision !== current.revision)
    throw new BadRequest('人设已更新，请刷新再编辑。');
  if (data.action) throw new BadRequest('请刷新后修改核心设定。');
  if (data.content !== undefined) {
    validateProfileEdit(data.content);
    const prefix = current.summary + '\n\n';
    const content =
      !data.revision && current.summary && data.content.startsWith(prefix)
        ? data.content.slice(prefix.length)
        : data.content;
    if (!data.revision && current.summary === content && !current.body)
      return publicCapability(entry);
    updateProfileDocument(root, entry.relative_path, content);
  } else if (typeof data.enabled === 'boolean') {
    const settings = readAgentCapabilitySettings(root);
    settings.enabled[capabilityKey('profile', entry.relative_path)] = data.enabled;
    writeAgentCapabilitySettings(root, settings);
  } else throw new BadRequest('请选择人设操作。');
  const updated = currentAgentEntries(agent, log).find((x) => x.id === id);
  if (!updated) throw new NotFound('找不到已修改的人设');
  return publicCapability(updated);
}

function profileFingerprint(entries: DiscoveredCapability[]) {
  return evidenceHash(entries.flatMap((x) => (x.profile ? [x.profile.revision] : [])).sort());
}
function activeMemories(entries: DiscoveredCapability[]) {
  return memoryItems(entries).filter((x) => x.enabled && memoryAvailable(x.memory));
}

// Snapshot and commit run synchronously in the daemon. No filesystem or database
// lock is held across inference. Only active records cross the executor boundary.
export function captureLearning(agent: Agent, taskId: string) {
  const entries = currentAgentEntries(agent);
  const active = activeMemories(entries);
  const status = getAgentLearningStatus(
    agent.workspace_path,
    active.map((x) => ({ relativePath: x.relative_path, content: x.content }))
  );
  const snapshot: AgentLearningSnapshot = {
    taskId,
    fingerprint: evidenceHash([status.fingerprint, profileFingerprint(entries)]),
    entries: active.map((x) => ({
      id: x.id,
      topic: x.name,
      body: x.memory.body,
      scope: x.memory.scope,
      expiresAt: x.memory.expiresAt,
      updatedAt: x.updated_at,
    })),
    profiles: entries.flatMap(({ enabled, id, profile }) =>
      enabled && profile
        ? [
            {
              id,
              field: profile.field,
              body: profile.body,
              summary: profile.summary,
              revision: profile.revision,
            },
          ]
        : []
    ),
  };
  return { entries, status, snapshot };
}

export function commitLearning(
  agent: Agent,
  task: { id: string; session: string; prompt: string },
  input: AgentLearningPlan,
  editorial: boolean
) {
  const { entries, status, snapshot } = captureLearning(agent, task.id);
  if (status.reviews.some((x) => x.taskId === task.id)) return 'done';
  if (snapshot.fingerprint !== input.fingerprint) return 'changed';
  const checked = new Set(input.checkedIds);
  if (
    input.taskId !== task.id ||
    input.phase !== 'complete' ||
    !input.memoryDecision?.trim() ||
    !input.skillDecision?.trim() ||
    !input.decisions ||
    !!input.consolidationReview !== editorial ||
    checked.size !== snapshot.entries.length ||
    input.checkedIds?.length !== checked.size ||
    snapshot.entries.some((x) => !checked.has(x.id)) ||
    (editorial
      ? input.additions?.length || input.profileDecisions?.length
      : input.decisions.some((d) => d.action === 'remove'))
  )
    throw new BadRequest('记忆复核范围不完整。');
  // Validate *all* additions against the old state before committing the first edit.
  const additions = input.additions ?? [];
  const log = readJournal(agent.workspace_path);
  const items = memoryItems(entries);
  const topics = new Set<string>();
  const bodies = new Set<string>();
  const inserts = additions.map((x) => {
    const data: AgentMemoryUpsertInput = {
      kind: 'memory',
      topic: x.topic,
      content: x.content,
      scope: x.scope,
      reason: x.reason,
      expires_at: x.expiresAt,
      taskId: task.id,
      source_session_id: task.session,
    };
    const validation = planWrite(items, data, log, true, task.prompt);
    if (validation.edit || topics.has(key(x.topic)) || bodies.has(key(x.content)))
      throw new BadRequest('重复的新增记忆。');
    topics.add(key(x.topic));
    bodies.add(key(x.content));
    return data;
  });
  const { skipped } = applyLearning(agent, entries, input, task);
  for (const data of inserts) upsertAgentMemory(agent, data, true, task.prompt);
  const memories = readDiscoAgentMemories(agent.workspace_path);
  completeAgentLearningReview({
    workspace: agent.workspace_path,
    memories,
    sessionId: task.session,
    input:
      skipped && editorial
        ? {
            ...input,
            deferReason: '部分变更未通过校验',
            fingerprint: agentMemoryFingerprint(memories),
          }
        : input,
    organized: editorial && !skipped,
  });
  return 'done';
}

export function applyLearning(
  agent: Agent,
  entries: DiscoveredCapability[],
  input: Pick<AgentLearningReviewInput, 'profileDecisions' | 'decisions'>,
  task: { id: string; session: string; prompt: string }
) {
  const log = readJournal(agent.workspace_path);
  const active = activeMemories(entries);
  const plan = planDecisions(active, input.decisions ?? [], task);
  const automatic = plan.applied.filter((c) => !log.dismissed.includes(c.id));
  const eligible = entries.filter((x) => x.enabled && x.profile);
  const use = evidenceBatch(eligible, (x) => ({ scope: x.profile?.revision }));
  const taken = new Set(input.decisions?.flatMap((d) => [d.id, ...(d.absorb ?? [])]));
  const writes: Change['edits'] = [];
  const moves: Change[] = [];
  const profile = input.profileDecisions?.length ? readProfile(agent.workspace_path) : undefined;
  for (const edit of input.profileDecisions ?? []) {
    const entry = use(edit.id, edit.revision);
    if (!profile || !entry?.profile || !edit.reason?.trim() || !edit.content?.trim())
      throw new BadRequest('核心设定已变化、已停用或修订不完整，请重新检查。');
    validateProfileEdit(edit.content);
    const content = profileBody(entry.profile.field, edit.content);
    if (
      !content ||
      content === entry.profile.body ||
      (entry.profile.body && content.startsWith(entry.profile.body + '\n\n'))
    ) {
      plan.skipped++;
      continue;
    }
    const from = edit.fromMemories ?? [];
    for (const source of from) {
      if (taken.has(source.id)) throw new BadRequest('同一条记忆只能选择一个整理去向。');
      taken.add(source.id);
    }
    moves.push(...planProfileMoves(active, from, edit.reason));
    writes.push({
      id: entry.id,
      before: entry.content,
      after: profileDocument(profile, entry.profile.field, content),
    });
  }
  // Transfers depend on their new profile, so don't offer a partial memory-only undo.
  if (automatic.length || writes.length)
    commit(agent, log, [...automatic, ...moves], writes, automatic);
  return {
    applied: automatic.length + writes.length,
    skipped: plan.skipped + plan.applied.length - automatic.length,
  };
}

function readerView(
  entry: AgentCapabilityEntry,
  params?: AuthenticatedParams
): AgentCapabilityEntry {
  if (!params?.provider) return entry;
  if (entry.memory) {
    return { ...entry, content: entry.memory.body };
  }
  if (entry.profile) {
    // Older pages still read content directly. Their read-only view must not
    // lose a managed summary when the editable supplement is empty.
    const { summary, body } = entry.profile;
    return { ...entry, content: [summary, body].filter(Boolean).join('\n\n') };
  }
  return entry;
}

export class AgentCapabilitiesService {
  constructor(private db: TenantScopeAwareDatabase) {}

  private readonly inspections = new Map<
    string,
    { fingerprint: string; profiles: string; cursor: number; at: number }
  >();

  private async taskFor(agent: Agent, sessionId: string, taskId: string) {
    const [task, session] = await Promise.all([
      new TaskRepository(this.db).findById(taskId),
      new SessionRepository(this.db).findById(sessionId),
    ]);
    if (
      !session ||
      session.agent_id !== agent.agent_id ||
      session.created_by !== agent.created_by ||
      !task ||
      task.task_id !== taskId ||
      task.session_id !== sessionId ||
      task.created_by !== agent.created_by ||
      task.status !== 'running'
    )
      throw new BadRequest(
        'Learning review requires the current running task of this agent session'
      );
    return task;
  }

  private checked(taskId: string, expected: string | undefined, current: string, profiles: string) {
    const checkpoint = this.inspections.get(taskId);
    if (
      !checkpoint ||
      checkpoint.cursor !== -1 ||
      profiles !== checkpoint.profiles ||
      current !== expected ||
      current !== checkpoint.fingerprint
    )
      throw new BadRequest(
        '记忆已变化或尚未完整读取。请从 inspect 第一页开始核对，再用最新 fingerprint 提交。'
      );
  }

  private async reviewLearning(
    input: AgentLearningReviewInput,
    sessionId: string,
    params?: AuthenticatedParams
  ): Promise<AgentLearningReviewResult> {
    const agent = await authorizedAgent(this.db, params);
    const task = await this.taskFor(agent, sessionId, input.taskId);
    const workspace = agent.workspace_path;
    const entries = currentAgentEntries(agent);
    const profiles = profileFingerprint(entries);
    const active = activeMemories(entries);
    const memories = active.map((x) => ({ relativePath: x.relative_path, content: x.content }));
    const status = getAgentLearningStatus(workspace, memories);
    // Recall must never grant the inspection needed for an edit.
    if (input.phase === 'recall') {
      const cursor = input.cursor ?? 0;
      const view = {
        ...status,
        reviews: [],
        fingerprint: evidenceHash([status.fingerprint, profiles]),
      };
      if (
        !Number.isSafeInteger(cursor) ||
        cursor < 0 ||
        ((cursor || input.targetId || input.fingerprint) && input.fingerprint !== view.fingerprint)
      )
        throw new BadRequest('记忆发生变化，请重新读取目录。');
      const available = active;
      if (!input.targetId) {
        return {
          ...view,
          topics: available.slice(cursor, cursor + 20).map((x) => ({
            id: x.id,
            topic: x.name,
            scope: x.memory?.scope ?? '',
          })),
          nextCursor: cursor + 20 < available.length ? cursor + 20 : undefined,
        };
      }
      const x = available.find((entry) => entry.id === input.targetId);
      if (!x) throw new NotFound('记忆不可用');
      const text = x.memory.body;
      if (cursor >= text.length || /[\uDC00-\uDFFF]/u.test(text.charAt(cursor)))
        throw new BadRequest('无效的记忆位置。');
      let end = cursor + 1600;
      if (/[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
      return {
        ...view,
        recall: {
          topic: x.name,
          scope: x.memory?.scope,
          expiresAt: x.memory?.expiresAt,
          content: text.slice(cursor, end),
        },
        nextCursor: end < text.length ? end : undefined,
      };
    }
    if (input.phase === 'inspect') {
      const cursor = input.cursor ?? 0;
      const last = this.inspections.get(input.taskId);
      if (
        cursor !== 0 &&
        (!Number.isSafeInteger(cursor) ||
          cursor < 0 ||
          cursor !== last?.cursor ||
          profiles !== last.profiles ||
          status.fingerprint !== last.fingerprint ||
          input.fingerprint !== status.fingerprint)
      )
        throw new BadRequest('请从第一页开始读取本次快照。');
      const page: typeof memories = [];
      const inventory: NonNullable<AgentLearningReviewResult['inventory']> = [];
      let offset = 0;
      let remaining = 8000;
      for (const entry of active) {
        const m = entry.memory;
        const text = m.body;
        const start = Math.max(0, cursor - offset);
        offset += text.length;
        if (start >= text.length) continue;
        let end = start + remaining;
        // A page is a complete Unicode string, even at a surrogate boundary.
        if (end < text.length && /[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
        if (end === start) break;
        const content = text.slice(start, end);
        inventory.push({
          id: entry.id,
          topic: entry.name,
          scope: m.scope,
          updatedAt: entry.updated_at,
          expiresAt: m.expiresAt,
        });
        page.push({ relativePath: entry.relative_path, content });
        remaining -= content.length;
        if (remaining <= 0 || page.length >= 24) break;
      }
      const position = cursor + 8000 - remaining;
      const nextCursor =
        position < active.reduce((n, x) => n + x.memory.body.length, 0) ? position : undefined;
      for (const [id, seen] of this.inspections)
        if (seen.at < Date.now() - 86400_000) this.inspections.delete(id);
      this.inspections.set(input.taskId, {
        profiles,
        cursor: nextCursor ?? -1,
        fingerprint: status.fingerprint,
        at: Date.now(),
      });
      return {
        ...status,
        reviews: [],
        memories: page,
        inventory,
        profiles:
          cursor === 0
            ? entries.flatMap(({ enabled, id, profile }) =>
                enabled && profile
                  ? [
                      {
                        id,
                        field: profile.field,
                        body: profile.body,
                        summary: profile.summary,
                        revision: profile.revision,
                      },
                    ]
                  : []
              )
            : undefined,
        total: active.length,
        nextCursor,
      };
    }
    if (input.phase !== 'complete' || !input.memoryDecision?.trim() || !input.skillDecision?.trim())
      throw new BadRequest('请说明记忆和技能的处理结果。');
    let applied = 0;
    let skipped = 0;
    const organized = input.decisions !== undefined;
    if (input.profileDecisions?.length && !organized)
      throw new BadRequest('修订核心设定前请完整检查。');
    if ('consolidation' in input)
      throw new BadRequest('请按条目提交整理决定，不能用整份摘要覆盖。');
    if (organized) {
      this.checked(task.task_id, input.fingerprint, status.fingerprint, profiles);
      if (
        input.deferReason ||
        !Array.isArray(input.decisions) ||
        JSON.stringify(active.map((x) => x.id).sort()) !==
          JSON.stringify([...(input.checkedIds ?? [])].sort())
      )
        throw new BadRequest('请完整核对每一项记忆，未完成时单独提交 deferReason。');
      if (!input.consolidationReview && input.decisions.some((x) => x.action === 'remove'))
        throw new BadRequest('过时内容由完整复盘核对后删除，当轮撤回须核实原话。');
      ({ applied, skipped } = applyLearning(agent, entries, input, {
        id: task.task_id,
        session: sessionId,
        prompt: task.full_prompt ?? '',
      }));
    } else if (status.organizationDue && !input.deferReason?.trim()) {
      throw new BadRequest('请先检查本次记忆快照并逐项整理，未完成时说明 deferReason。');
    }
    const updated = applied ? readDiscoAgentMemories(workspace) : memories;
    const editorial = organized && input.consolidationReview === true;
    const result = completeAgentLearningReview({
      workspace,
      memories: updated,
      sessionId,
      input:
        editorial && skipped
          ? {
              ...input,
              deferReason: '部分变更未通过校验',
              fingerprint: agentMemoryFingerprint(updated),
            }
          : input,
      organized: editorial && !skipped,
    });
    this.inspections.delete(task.task_id);
    return { ...result, reviewed: true, applied, skipped };
  }
  async find(params?: AuthenticatedParams): Promise<AgentCapabilityEntry[]> {
    const agent = await authorizedAgent(this.db, params);
    return (await capabilitiesWithLifecycle(this.db, agent)).map((entry) =>
      readerView(entry, params)
    );
  }

  async get(id: string, params?: AuthenticatedParams): Promise<AgentCapabilityEntry> {
    const agent = await authorizedAgent(this.db, params);
    const entry = (await capabilitiesWithLifecycle(this.db, agent)).find(
      (candidate) => candidate.id === id
    );
    if (!entry) throw new NotFound(`Agent capability not found: ${id}`);
    return readerView(entry, params);
  }

  async create(
    data: DiscoSkillInstallInput | AgentMemoryUpsertInput,
    params?: AuthenticatedParams
  ): Promise<AgentCapabilityEntry>;
  async create(
    data: AgentLearningReviewRequest,
    params?: AuthenticatedParams
  ): Promise<AgentLearningReviewResult>;
  async create(
    data: DiscoSkillInstallInput | AgentMemoryUpsertInput | AgentLearningReviewRequest,
    params?: AuthenticatedParams
  ): Promise<AgentCapabilityEntry | AgentLearningReviewResult> {
    if ('kind' in data && data.kind === 'learning-review') {
      return this.reviewLearning(data, data.source_session_id, params);
    }
    const agent = await authorizedAgent(this.db, params);
    const actorUserId = params?.user?.user_id as UserID | undefined;
    if (!actorUserId) throw new NotAuthenticated('Authentication required');
    if ('kind' in data && data.kind === 'memory') {
      if ('use' in data && data.use !== 'active') throw new BadRequest('资料请留在原会话。');
      const managed = params?.provider === 'mcp';
      const task = managed
        ? await this.taskFor(agent, data.source_session_id ?? '', data.taskId ?? '')
        : undefined;
      if (task) {
        this.checked(
          task.task_id,
          data.fingerprint,
          getAgentLearningStatus(agent.workspace_path, readDiscoAgentMemories(agent.workspace_path))
            .fingerprint,
          profileFingerprint(currentAgentEntries(agent))
        );
      }
      return readerView(upsertAgentMemory(agent, data, managed, task?.full_prompt ?? ''), params);
    }
    const skillData = data as DiscoSkillInstallInput;
    const record = await installManagedDiscoSkill({
      db: this.db,
      actorUserId,
      input: {
        ...skillData,
        scope: 'agent',
        agent_id: agent.agent_id,
      },
      defaultScope: 'agent',
      defaultAgentId: agent.agent_id,
      sourceSessionId: skillData.source_session_id ?? null,
    });
    const entry = (await capabilitiesWithLifecycle(this.db, agent)).find(
      (candidate) => candidate.lifecycle?.id === record.id
    );
    if (!entry) throw new NotFound(`Installed agent skill not found: ${record.id}`);
    return entry;
  }

  async patch(
    id: string,
    data: AgentCapabilityPatch,
    params?: AuthenticatedParams
  ): Promise<AgentCapabilityEntry> {
    const agent = await authorizedAgent(this.db, params);
    const entry = discoverAgentCapabilityFiles(agent.agent_id, agent.workspace_path).find(
      (candidate) => candidate.id === id
    );
    if ('locked' in data) throw new BadRequest('请刷新后使用启用或停用。');
    if (entry?.kind === 'profile') return readerView(patchProfile(agent, id, data), params);
    if (entry?.memory) {
      if ('use' in data && data.use !== 'active') throw new BadRequest('请使用启用或停用。');
      const root = agent.workspace_path;
      const log = readJournal(root);
      const items = memoryItems(currentAgentEntries(agent, log));
      const selected = items.find((x) => x.id === id);
      if (!selected) throw new NotFound('记忆已移除');
      if (data.revision && selected.memory.revision !== data.revision)
        throw new BadRequest('记忆已更新，请刷新后再编辑。');
      if (data.enabled !== undefined) {
        if (typeof data.enabled !== 'boolean') throw new BadRequest('enabled must be a boolean');
        const settings = readAgentCapabilitySettings(root);
        settings.enabled[capabilityKey('memory', entry.relative_path)] = data.enabled;
        writeAgentCapabilitySettings(root, settings);
        refreshMemories(root);
      } else {
        const edit = manual(selected, data, log, items);
        if (edit) commit(agent, log, [edit], [], data.action === 'undo' ? [] : [edit]);
      }
      return readerView(getMemory(agent, id), params);
    }
    const entryView = (await capabilitiesWithLifecycle(this.db, agent)).find(
      (candidate) => candidate.id === id
    );
    if (!entry || !entryView) throw new NotFound(`Agent capability not found: ${id}`);
    if (data.content === undefined && data.enabled === undefined && data.action === undefined) {
      throw new BadRequest('content, enabled or action is required');
    }
    const actorUserId = params?.user?.user_id as UserID | undefined;
    if (!actorUserId) throw new NotAuthenticated('Authentication required');
    if (entry.kind === 'skill' && entryView.lifecycle) {
      const updatedLifecycle = await patchManagedDiscoSkill({
        db: this.db,
        actorUserId,
        skillId: entryView.lifecycle.id,
        patch: {
          enabled: data.enabled,
          skill_markdown: data.content,
          action: data.action === 'uninstall' ? data.action : undefined,
          confirmation: data.confirmation,
        },
      });
      if (updatedLifecycle.status === 'uninstalled') {
        return { ...entryView, enabled: false, lifecycle: updatedLifecycle };
      }
      const updated = (await capabilitiesWithLifecycle(this.db, agent)).find(
        (candidate) => candidate.lifecycle?.id === updatedLifecycle.id
      );
      if (!updated) throw new NotFound(`Agent skill not found after update: ${id}`);
      return updated;
    }
    if (data.content !== undefined) {
      if (typeof data.content !== 'string') throw new BadRequest('content must be a string');
      if (Buffer.byteLength(data.content, 'utf8') > MAX_EDITABLE_CAPABILITY_BYTES) {
        throw new BadRequest('Capability content is too large to edit in the browser');
      }
      writeManagedWorkspaceFile(entry.absolutePath, data.content);
    }
    if (data.enabled !== undefined) {
      if (typeof data.enabled !== 'boolean') throw new BadRequest('enabled must be a boolean');
      const settings = readAgentCapabilitySettings(agent.workspace_path);
      settings.enabled[capabilityKey(entry.kind, entry.relative_path)] = data.enabled;
      writeAgentCapabilitySettings(agent.workspace_path, settings);
    }
    const updated = (await capabilitiesWithLifecycle(this.db, agent)).find(
      (candidate) => candidate.id === id
    );
    if (!updated) throw new NotFound(`Agent capability not found after update: ${id}`);
    return updated;
  }

  async remove(id: string, params?: AuthenticatedParams): Promise<AgentCapabilityEntry> {
    const agent = await authorizedAgent(this.db, params);
    const entry = discoverAgentCapabilityFiles(agent.agent_id, agent.workspace_path).find(
      (candidate) => candidate.id === id
    );
    if (!entry) throw new NotFound(`Agent capability not found: ${id}`);
    if (!entry.removable) throw new BadRequest('The primary long-term memory cannot be deleted');
    if (entry.kind === 'skill') {
      throw new BadRequest('Use the confirmed uninstall action to remove a skill');
    }
    if (entry.memory) {
      if (params?.query?.revision && params.query.revision !== entry.memory.revision)
        throw new BadRequest('记忆已更新，请刷新后再删除。');
      const log = readJournal(agent.workspace_path);
      log.deleted.push(memoryHash(key(entry.name)), memoryHash(entry.memory.body));
      commit(agent, log, [
        {
          id: evidenceHash([entry.id, entry.memory.revision]),
          at: new Date().toISOString(),
          reason: '手动删除',
          edits: [{ id: entry.id, before: entry.content, after: '' }],
        },
      ]);
    }
    return readerView(publicCapability(entry), params);
  }
}

export function createAgentCapabilitiesService(db: TenantScopeAwareDatabase) {
  return new AgentCapabilitiesService(db);
}
