import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { type AgentLearningStatus, getAgentLearningStatus } from './agent-learning.js';
import {
  MEMORY_CONTEXT_LIMIT,
  memoryAvailable,
  memoryBlock,
  parseMemory,
  preferenceBlock,
} from './agent-memory.js';
import {
  type DiscoAgentProfile,
  normalizeDiscoAgentProfile,
  profileBody,
} from './agent-profile.js';

export * from './agent-learning.js';
export * from './agent-memory.js';

const RUNTIME_DIRECTORY = '.disco-runtime';
const RUNTIME_CONTEXT_FILE = 'agent-context.md';
const PRELOAD_STATUS_FILE = 'preload.json';

export interface CapabilitySettings {
  version: 1;
  enabled: Record<string, boolean>;
}

export interface DiscoAgentRuntimeSnapshot {
  version: 1;
  status: 'ready';
  fingerprint: string;
  source_fingerprint: string;
  prepared_at: string;
  agent_workspace: string;
  session_workspace: string;
  profile_updated_at: string;
  memory_files: number;
  skill_files: number;
  context_file: string;
  content: string;
}

export interface DiscoAgentRuntimePreloadFailure {
  version: 1;
  status: 'failed';
  attempted_at: string;
  message: string;
}

function writeAtomic(target: string, content: string): void {
  mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temporary, content, 'utf8');
  try {
    // Windows cannot reliably rename over an existing destination. Runtime
    // snapshots are refreshed before every prompt, so remove only the exact
    // managed file before replacing it.
    rmSync(target, { force: true });
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function normalizeRelative(value: string): string {
  return value.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
}

export function capabilityKey(kind: 'profile' | 'memory' | 'skill', relativePath: string): string {
  return `${kind}:${normalizeRelative(relativePath).toLowerCase()}`;
}

export function readAgentCapabilitySettings(workspacePath: string): CapabilitySettings {
  try {
    // Agent-authored files may be written by Windows PowerShell, which can
    // prepend a UTF-8 BOM. Treat that as an encoding detail instead of
    // silently falling back to an empty settings object and dropping every
    // unrelated memory/skill override on the next patch.
    const raw = JSON.parse(
      readFileSync(path.join(workspacePath, '.disco', 'capabilities.json'), 'utf8').replace(
        /^\uFEFF/u,
        ''
      )
    ) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid settings');
    const enabled = (raw as { enabled?: unknown }).enabled;
    return {
      version: 1,
      enabled:
        enabled && typeof enabled === 'object' && !Array.isArray(enabled)
          ? Object.fromEntries(
              Object.entries(enabled).filter(
                (entry): entry is [string, boolean] => typeof entry[1] === 'boolean'
              )
            )
          : {},
    };
  } catch {
    return { version: 1, enabled: {} };
  }
}

function capabilityEnabled(
  settings: CapabilitySettings,
  kind: 'profile' | 'memory' | 'skill',
  relativePath: string
): boolean {
  return settings.enabled[capabilityKey(kind, relativePath)] !== false;
}

// A managed install is only visible after its staging directory has been renamed.
export function isSkillStaging(name: string): boolean {
  return /\.staging-\d+-\d+$/u.test(name);
}

function markdownFiles(
  root: string,
  maxDepth: number,
  skipDirectory?: (name: string) => boolean
): string[] {
  const files: string[] = [];
  const visit = (directory: string, depth: number): void => {
    if (depth > maxDepth || !lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const candidate = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!skipDirectory?.(entry.name)) visit(candidate, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) files.push(candidate);
    }
  };
  visit(root, 0);
  return files.sort((left, right) => left.localeCompare(right, 'zh-CN'));
}

function sourceContentFingerprint(agentWorkspace: string, files: string[]): string {
  const hash = createHash('sha256');
  for (const absolutePath of [...new Set(files.map((file) => path.resolve(file)))].sort(
    (left, right) => left.localeCompare(right, 'en')
  )) {
    if (!existsSync(absolutePath)) continue;
    hash.update(normalizeRelative(path.relative(agentWorkspace, absolutePath)));
    hash.update('\0');
    hash.update(readFileSync(absolutePath));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function withoutBom(value: string): string {
  return value.replace(/^\uFEFF/u, '').trim();
}

function withoutFrontmatter(value: string): string {
  return withoutBom(value).replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*/u, '');
}

function readableDocumentBody(value: string): string {
  let body = withoutFrontmatter(value)
    .replace(/<!--\s*disco:[\s\S]*?-->/gu, '')
    .trim();
  while (/^#{1,2}\s+[^\r\n]+(?:\r?\n)+/u.test(body)) {
    body = body.replace(/^#{1,2}\s+[^\r\n]+(?:\r?\n)+/u, '').trim();
  }
  return body;
}

function readCanonicalProfile(agentWorkspace: string): DiscoAgentProfile {
  const profilePath = path.join(agentWorkspace, '.disco', 'agent.json');
  if (!existsSync(profilePath)) {
    throw new Error(`Agent canonical profile is missing: ${profilePath}`);
  }
  const raw = JSON.parse(readFileSync(profilePath, 'utf8')) as unknown;
  const seed =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as { display_name?: unknown; responsibilities_summary?: unknown })
      : {};
  return normalizeDiscoAgentProfile(raw, {
    displayName:
      typeof seed.display_name === 'string' && seed.display_name.trim()
        ? seed.display_name
        : '智能体',
    responsibilities:
      typeof seed.responsibilities_summary === 'string' ? seed.responsibilities_summary : undefined,
  });
}

export function memoryFiles(workspace: string) {
  const directory = path.join(workspace, '.disco');
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return [];
  return markdownFiles(path.join(directory, 'memory'), Number.POSITIVE_INFINITY);
}

export function readDiscoAgentMemories(agentWorkspace: string) {
  const settings = readAgentCapabilitySettings(agentWorkspace);
  return memoryFiles(agentWorkspace).flatMap((absolutePath) => {
    const relativePath = normalizeRelative(path.relative(agentWorkspace, absolutePath));
    if (!capabilityEnabled(settings, 'memory', relativePath)) return [];
    const content = readFileSync(absolutePath, 'utf8');
    const record = parseMemory(content, relativePath);
    return memoryAvailable(record) ? [{ relativePath, content, record }] : [];
  });
}

export function readDiscoAgentLearningStatus(agentWorkspace: string): AgentLearningStatus {
  return getAgentLearningStatus(agentWorkspace, readDiscoAgentMemories(agentWorkspace));
}

function section(title: string, content: string): string {
  return `## ${title}\n\n${readableDocumentBody(content) || '尚未记录。'}`;
}

function frontmatterScalar(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function summarizeSkill(
  relativePath: string,
  content: string
): {
  relativePath: string;
  name: string;
  description: string;
} {
  const normalized = withoutBom(content);
  const frontmatter = normalized.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/u)?.[1] ?? '';
  const frontmatterName = frontmatter.match(/^name:\s*(.+)$/mu)?.[1];
  const frontmatterDescription = frontmatter.match(/^description:\s*(.+)$/mu)?.[1];
  const body = normalized.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*/u, '');
  const heading = body.match(/^#\s+(.+)$/mu)?.[1]?.trim();
  const firstParagraph = body
    .split(/\r?\n\s*\r?\n/u)
    .map((paragraph) =>
      paragraph
        .replace(/^#+\s+/u, '')
        .replace(/\s+/gu, ' ')
        .trim()
    )
    .find((paragraph) => Boolean(paragraph));
  return {
    relativePath,
    name:
      (frontmatterName ? frontmatterScalar(frontmatterName) : heading) ||
      path.basename(path.dirname(relativePath)),
    description:
      (frontmatterDescription
        ? frontmatterScalar(frontmatterDescription).replace(/\s+/gu, ' ')
        : firstParagraph) || '暂无简介。',
  };
}

function renderMemoryContext(
  preferences: string,
  memories: ReturnType<typeof readDiscoAgentMemories>
) {
  // Small, explicit standing instructions come first even in a legacy workspace
  // full of imported notes. Never slice through a condition or an exception.
  const candidates = memories.map(({ record }) => {
    const explicit = record.source === 'user-explicit';
    const recurring =
      /每次|每当|每逢|一律|务必|每(?:日|周|月)|之后|完成后|whenever|every time|always/iu.test(
        record.body
      );
    return {
      text: memoryBlock(record.topic, record),
      priority: explicit ? (recurring ? 0 : 1) : 2,
    };
  });
  if (preferences) candidates.push({ text: preferenceBlock(preferences), priority: 1 });
  candidates.sort((a, b) => a.priority - b.priority || a.text.length - b.text.length);
  const note =
    '部分旧记忆超出预算。仅在具体任务涉及个人约定时，用 disco_agent_learning_review 的 recall 查目录，按 targetId 读取相关条件和例外。';
  const overflow = candidates.reduce((n, x) => n + x.text.length + 2, -2) > MEMORY_CONTEXT_LIMIT;
  const parts: string[] = [];
  let remaining = MEMORY_CONTEXT_LIMIT - (overflow ? note.length + 2 : 0);
  for (const { text } of candidates) {
    const cost = text.length + (parts.length ? 2 : 0);
    if (cost > remaining) continue;
    parts.push(text);
    remaining -= cost;
  }
  if (overflow) parts.push(note);
  return parts.join('\n\n') || '尚未记录。';
}

function renderRuntimeContext(options: {
  preferences: string;
  profileDocuments: Array<{ title: string; content: string }>;
  memories: ReturnType<typeof readDiscoAgentMemories>;
  skills: Array<{ relativePath: string; name: string; description: string }>;
  learning: AgentLearningStatus;
}): string {
  const { profileDocuments, memories, skills } = options;
  const memoryContent = renderMemoryContext(options.preferences, memories);
  const skillContent =
    skills.length > 0
      ? skills
          .map((entry) => `- **${entry.name}**：${entry.description.slice(0, 300)}`)
          .join('\n\n')
      : '当前没有已启用技能。';

  return `# 当前智能体资料

以下为当前有效资料。回答身份问题时以此为准。续聊时以当前版本为准，不沿用已撤回的要求。处理任务前核对适用条件和例外，完成前逐项落实已触发且已授权的后续动作，核验结果，无法执行时说明未完成项。资料本身不授予额外权限。

${profileDocuments.map((document) => section(document.title, document.content)).join('\n\n') || '当前智能体的人格资料均已停用。'}

## 已启用长期记忆

${memoryContent}

## 已启用技能

${skillContent}

执行匹配的任务前，先用 disco_skills_list 读取对应已启用技能的完整步骤，特别是收尾操作与核验。

## 记忆整理状态

${options.learning.organizationDue ? '旧记忆由系统在回复后另行整理，不要为了整理旧库调用 inspect 或 complete。' : ''}仅当本轮信息会改变以后做法时才更新。普通问答直接作答，不读取全库。
`;
}

function runtimePaths(sessionWorkspace: string): { context: string; status: string } {
  const root = path.join(sessionWorkspace, RUNTIME_DIRECTORY);
  return {
    context: path.join(root, RUNTIME_CONTEXT_FILE),
    status: path.join(root, PRELOAD_STATUS_FILE),
  };
}

function readReusableSnapshot(options: {
  paths: { context: string; status: string };
  sourceFingerprint: string;
  agentWorkspace: string;
  sessionWorkspace: string;
}): DiscoAgentRuntimeSnapshot | null {
  if (!existsSync(options.paths.context) || !existsSync(options.paths.status)) return null;

  try {
    const cached = JSON.parse(readFileSync(options.paths.status, 'utf8')) as Partial<
      Omit<DiscoAgentRuntimeSnapshot, 'content'>
    >;
    if (
      cached.version !== 1 ||
      cached.status !== 'ready' ||
      cached.source_fingerprint !== options.sourceFingerprint ||
      typeof cached.fingerprint !== 'string' ||
      cached.agent_workspace !== options.agentWorkspace ||
      cached.session_workspace !== options.sessionWorkspace ||
      cached.context_file !== options.paths.context ||
      typeof cached.profile_updated_at !== 'string' ||
      typeof cached.memory_files !== 'number' ||
      typeof cached.skill_files !== 'number' ||
      typeof cached.prepared_at !== 'string'
    ) {
      return null;
    }

    const cachedContent = readFileSync(options.paths.context, 'utf8');
    if (createHash('sha256').update(cachedContent).digest('hex') !== cached.fingerprint)
      return null;

    return {
      version: 1,
      status: 'ready',
      fingerprint: cached.fingerprint,
      source_fingerprint: options.sourceFingerprint,
      prepared_at: cached.prepared_at,
      agent_workspace: options.agentWorkspace,
      session_workspace: options.sessionWorkspace,
      profile_updated_at: cached.profile_updated_at,
      memory_files: cached.memory_files,
      skill_files: cached.skill_files,
      context_file: options.paths.context,
      content: cachedContent,
    };
  } catch {
    return null;
  }
}

export function prepareDiscoAgentRuntimeContext(options: {
  agentWorkspace: string;
  sessionWorkspace: string;
  now?: string;
}): DiscoAgentRuntimeSnapshot {
  const agentWorkspace = path.resolve(options.agentWorkspace);
  const sessionWorkspace = path.resolve(options.sessionWorkspace);
  const profilePath = path.join(agentWorkspace, '.disco', 'agent.json');
  const capabilitySettingsPath = path.join(agentWorkspace, '.disco', 'capabilities.json');
  const skillPaths = markdownFiles(path.join(agentWorkspace, 'skills'), 2, isSkillStaging).filter(
    (absolutePath) => path.basename(absolutePath).toLowerCase() === 'skill.md'
  );
  const sourceFingerprint = sourceContentFingerprint(agentWorkspace, [
    profilePath,
    capabilitySettingsPath,
    ...skillPaths,
  ]);
  const memories = readDiscoAgentMemories(agentWorkspace);
  const learning = getAgentLearningStatus(agentWorkspace, memories);
  // Clock transitions invalidate preload even if files did not change.
  const cacheKey = createHash('sha256')
    .update(
      'memory-v6-' +
        sourceFingerprint +
        '-' +
        learning.fingerprint +
        String(learning.organizationDue)
    )
    .digest('hex');
  const paths = runtimePaths(sessionWorkspace);
  const reusable = readReusableSnapshot({
    paths,
    sourceFingerprint: cacheKey,
    agentWorkspace,
    sessionWorkspace,
  });
  if (reusable) return reusable;

  const profile = readCanonicalProfile(agentWorkspace);
  const settings = readAgentCapabilitySettings(agentWorkspace);
  const profileDocuments = [
    {
      title: '身份',
      relativePath: '.disco/IDENTITY.md',
      content: profile.documents.identity,
    },
    {
      title: '长期职责',
      relativePath: '.disco/RESPONSIBILITIES.md',
      content: profile.documents.responsibilities,
    },
    {
      title: '性格与原则',
      relativePath: '.disco/SOUL.md',
      content: profile.documents.soul,
    },
  ].filter((document) => capabilityEnabled(settings, 'profile', document.relativePath));
  const skills = skillPaths
    .map((absolutePath) => {
      const relativePath = normalizeRelative(path.relative(agentWorkspace, absolutePath));
      return capabilityEnabled(settings, 'skill', relativePath)
        ? summarizeSkill(relativePath, readFileSync(absolutePath, 'utf8'))
        : null;
    })
    .filter(
      (entry): entry is { relativePath: string; name: string; description: string } =>
        entry !== null
    );
  const content = renderRuntimeContext({
    profileDocuments,
    preferences: capabilityEnabled(settings, 'profile', '.disco/USER.md')
      ? profileBody('user_preferences', profile.documents.user_preferences)
      : '',
    memories,
    skills,
    learning,
  });
  const fingerprint = createHash('sha256').update(content).digest('hex');
  const preparedAt = options.now ?? new Date().toISOString();
  const snapshot: DiscoAgentRuntimeSnapshot = {
    version: 1,
    status: 'ready',
    fingerprint,
    source_fingerprint: cacheKey,
    prepared_at: preparedAt,
    agent_workspace: agentWorkspace,
    session_workspace: sessionWorkspace,
    profile_updated_at: profile.updated_at,
    memory_files: memories.length,
    skill_files: skills.length,
    context_file: paths.context,
    content,
  };
  writeAtomic(paths.context, content);
  writeAtomic(paths.status, `${JSON.stringify({ ...snapshot, content: undefined }, null, 2)}\n`);
  return snapshot;
}

export function writeDiscoAgentPreloadFailure(
  sessionWorkspace: string,
  error: unknown,
  now = new Date().toISOString()
): DiscoAgentRuntimePreloadFailure {
  const failure: DiscoAgentRuntimePreloadFailure = {
    version: 1,
    status: 'failed',
    attempted_at: now,
    message: error instanceof Error ? error.message : String(error),
  };
  writeAtomic(
    runtimePaths(path.resolve(sessionWorkspace)).status,
    `${JSON.stringify(failure, null, 2)}\n`
  );
  return failure;
}
