import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AgentRepository,
  CodexSkillSettingsRepository,
  SkillLifecycleRepository,
  type TenantScopeAwareDatabase,
  type TenantScopedDatabase,
} from '@disco/core/db';
import { BadRequest, Forbidden, NotAuthenticated, NotFound } from '@disco/core/feathers';
import {
  type AuthenticatedParams,
  type CodexSkillCatalogEntry,
  type CodexSkillRuntimeEntry,
  type CodexSkillSettingsPatch,
  type CodexSkillSource,
  type DiscoSkillInstallInput,
  type Params,
  ROLES,
  type UserID,
} from '@disco/core/types';
import { discoverAgentCapabilityFiles } from './agent-capabilities.js';
import {
  clearSkillCatalogCache,
  readSkillCatalogCache,
  writeSkillCatalogCache,
} from './skill-catalog-cache.js';
import {
  installManagedDiscoSkill,
  patchManagedDiscoSkill,
  personalSkillDirectory,
} from './skill-lifecycle.js';

type DiscoveredCodexSkill = Omit<CodexSkillCatalogEntry, 'enabled'> & {
  skillPath: string;
};
type SkillSettingsDatabase = TenantScopeAwareDatabase | TenantScopedDatabase;

const CATALOG_CACHE_MS = 30_000;

function directoryEntries(directory: string) {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
}

function normalizeRelative(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function stableSkillId(stableKey: string): string {
  return `skill_${createHash('sha256').update(stableKey).digest('hex').slice(0, 24)}`;
}

function frontmatterScalar(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // Fall through to the conservative quote stripping below.
    }
  }
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function readSkillMetadata(skillPath: string, fallbackName: string) {
  try {
    const content = readFileSync(skillPath, 'utf8').replace(/^\uFEFF/u, '');
    const frontmatter = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/u)?.[1] ?? '';
    const name = frontmatter.match(/^name:\s*(.+)$/mu)?.[1];
    const description = frontmatter.match(/^description:\s*(.+)$/mu)?.[1];
    return {
      name: name ? frontmatterScalar(name) : fallbackName,
      description: description
        ? frontmatterScalar(description).replace(/\s+/gu, ' ').slice(0, 600)
        : '该技能没有提供简介。',
    };
  } catch {
    return { name: fallbackName, description: '技能说明暂时无法读取。' };
  }
}

function discoveredSkill(input: {
  stableKey: string;
  skillPath: string;
  fallbackName: string;
  source: CodexSkillSource;
  sourceDetail: string;
}): DiscoveredCodexSkill {
  const metadata = readSkillMetadata(input.skillPath, input.fallbackName);
  return {
    id: stableSkillId(input.stableKey),
    name: metadata.name,
    description: metadata.description,
    source: input.source,
    source_detail: input.sourceDetail,
    available: true,
    skillPath: path.resolve(input.skillPath),
  };
}

function scanSkillTree(input: {
  root: string;
  stablePrefix: string;
  source: CodexSkillSource;
  sourceDetail(relativeDirectory: string): string;
  maxDepth: number;
}): DiscoveredCodexSkill[] {
  const result: DiscoveredCodexSkill[] = [];
  const visit = (directory: string, depth: number) => {
    if (depth > input.maxDepth) return;
    const skillPath = path.join(directory, 'SKILL.md');
    if (existsSync(skillPath)) {
      const relativeDirectory = normalizeRelative(path.relative(input.root, directory));
      result.push(
        discoveredSkill({
          stableKey: `${input.stablePrefix}/${relativeDirectory.toLowerCase()}`,
          skillPath,
          fallbackName: path.basename(directory),
          source: input.source,
          sourceDetail: input.sourceDetail(relativeDirectory),
        })
      );
      return;
    }
    for (const entry of directoryEntries(directory)) {
      if (entry.isDirectory()) visit(path.join(directory, entry.name), depth + 1);
    }
  };
  if (existsSync(input.root)) visit(input.root, 0);
  return result;
}

function resolveCodexHomes(env: NodeJS.ProcessEnv): string[] {
  const runtimeHome =
    env.DISCO_CODEX_RUNTIME_HOME?.trim() ||
    (env.DISCO_DATA_HOME?.trim()
      ? path.join(path.dirname(path.resolve(env.DISCO_DATA_HOME)), 'codex-runtime')
      : undefined);
  // Prefer Disco's isolated Runtime Home. Codex discovers its built-in
  // SYSTEM skills there automatically; selecting the same skill from the
  // desktop home as the managed entry would advertise two copies at runtime
  // and make the Settings toggle control the wrong file.
  return [runtimeHome, env.CODEX_HOME, env.DISCO_HOST_CODEX_HOME, path.join(os.homedir(), '.codex')]
    .filter((value): value is string => Boolean(value?.trim()))
    .map((value) => path.resolve(value))
    .filter((value, index, all) => all.indexOf(value) === index);
}

function scanCodexHome(codexHome: string): DiscoveredCodexSkill[] {
  // Inherit the two official Codex surfaces: built-in SYSTEM skills and
  // skills shipped by installed OpenAI plugins. Personal ~/.codex/skills and
  // conversation-generated memory remain outside Disco's trust boundary.
  const systemSkills = scanSkillTree({
    root: path.join(codexHome, 'skills', '.system'),
    stablePrefix: 'codex:official',
    source: 'codex-sync',
    sourceDetail: () => 'Codex 官方',
    maxDepth: 2,
  });
  const pluginSkills: DiscoveredCodexSkill[] = [];
  const pluginCache = path.join(codexHome, 'plugins', 'cache');
  for (const publisher of ['openai-bundled', 'openai-primary-runtime', 'openai-curated-remote']) {
    const publisherRoot = path.join(pluginCache, publisher);
    for (const pluginEntry of directoryEntries(publisherRoot)) {
      if (!pluginEntry.isDirectory() || pluginEntry.name.startsWith('plugin-backup-')) continue;
      const pluginRoot = path.join(publisherRoot, pluginEntry.name);
      // Curated remote packages leave an explicit install receipt. Without it
      // a cache directory may merely be a downloaded recommendation.
      if (
        publisher === 'openai-curated-remote' &&
        !existsSync(path.join(pluginRoot, '.codex-remote-plugin-install.json'))
      ) {
        continue;
      }
      const versions = directoryEntries(pluginRoot)
        .filter(
          (entry) =>
            entry.isDirectory() &&
            existsSync(path.join(pluginRoot, entry.name, '.codex-plugin', 'plugin.json'))
        )
        .sort((left, right) =>
          right.name.localeCompare(left.name, 'en', { numeric: true, sensitivity: 'base' })
        );
      for (const version of versions) {
        const discovered = scanSkillTree({
          root: path.join(pluginRoot, version.name, 'skills'),
          stablePrefix: `codex:official-plugin:${publisher}/${pluginEntry.name}`,
          source: 'codex-sync',
          sourceDetail: () => `Codex 官方插件 · ${pluginEntry.name}`,
          maxDepth: 3,
        });
        if (discovered.length === 0) continue;
        pluginSkills.push(...discovered);
        break;
      }
    }
  }
  return [...systemSkills, ...pluginSkills];
}

export function discoverCodexSkills(
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now()
): DiscoveredCodexSkill[] {
  const cachedCatalog = readSkillCatalogCache<DiscoveredCodexSkill>(now);
  if (cachedCatalog) return cachedCatalog.entries;
  const deduplicated = new Map<string, DiscoveredCodexSkill>();
  for (const codexHome of resolveCodexHomes(env)) {
    for (const skill of scanCodexHome(codexHome)) {
      if (!deduplicated.has(skill.id)) deduplicated.set(skill.id, skill);
    }
  }
  const entries = [...deduplicated.values()].sort(
    (left, right) =>
      left.source.localeCompare(right.source) || left.name.localeCompare(right.name, 'zh-CN')
  );
  writeSkillCatalogCache({ expiresAt: now + CATALOG_CACHE_MS, entries });
  return entries;
}

export function clearCodexSkillCatalogCache(): void {
  clearSkillCatalogCache();
}

function viewer(params?: Params) {
  const user = (params as AuthenticatedParams | undefined)?.user;
  if (!user?.user_id) throw new NotAuthenticated('Authentication required');
  return {
    ownerUserId: user.user_id,
    official: user.role === ROLES.SUPERADMIN && !user._isServiceAccount,
  };
}

// Only official discovery is cached globally. Join private files and names per request.
async function catalogWithSettings(
  db: SkillSettingsDatabase,
  options: { ownerUserId: string; official?: boolean; agentId?: string; allAgents?: boolean }
): Promise<Array<DiscoveredCodexSkill & { enabled: boolean }>> {
  const entries: Array<DiscoveredCodexSkill & { enabled: boolean }> = [];
  if (options.official) {
    const overrides = await new CodexSkillSettingsRepository(db).find();
    for (const skill of discoverCodexSkills()) {
      entries.push({ ...skill, enabled: skill.available && (overrides[skill.id] ?? true) });
    }
  }
  const owner = options.ownerUserId;
  if (!owner) return entries;
  const records = (await new SkillLifecycleRepository(db).findRecords()).filter(
    (r) => r.owner_user_id === owner && r.status !== 'uninstalled'
  );
  for (const lifecycle of records) {
    if (lifecycle.scope !== 'shared') continue;
    const skillPath = path.join(personalSkillDirectory(owner, lifecycle.slug), 'SKILL.md');
    if (!existsSync(skillPath)) continue;
    entries.push({
      ...discoveredSkill({
        stableKey: lifecycle.id,
        skillPath,
        fallbackName: lifecycle.name,
        source: 'disco-local',
        sourceDetail: '账号通用',
      }),
      id: lifecycle.id,
      lifecycle,
      enabled: lifecycle.status === 'enabled',
    });
  }
  if (!options.allAgents && !options.agentId) return entries;
  const repo = new AgentRepository(db);
  const agents = options.allAgents
    ? await repo.findAll(owner)
    : [await repo.findOwnedById(options.agentId!, owner)];
  for (const agent of agents) {
    if (!agent || agent.created_by !== owner || agent.state !== 'ready' || agent.archived) continue;
    const byPath = new Map(
      records
        .filter((r) => r.scope === 'agent' && r.agent_id === agent.agent_id)
        .map((r) => [normalizeRelative(r.relative_path).toLowerCase(), r])
    );
    for (const item of discoverAgentCapabilityFiles(agent.agent_id, agent.workspace_path, true)) {
      const lifecycle = byPath.get(item.relative_path.toLowerCase());
      entries.push({
        id: item.id,
        name: item.name,
        description: item.description,
        agent: { id: agent.agent_id, name: agent.display_name, capabilityId: item.id },
        source: 'agent-generated',
        source_detail: `智能体 · ${agent.display_name}`,
        available: true,
        skillPath: item.absolutePath,
        lifecycle,
        enabled: lifecycle ? lifecycle.status === 'enabled' : item.enabled,
      });
    }
  }
  return entries;
}

export async function resolveCodexSkillRuntimeEntries(
  db: SkillSettingsDatabase,
  options: { ownerUserId: string; agentId?: string }
): Promise<CodexSkillRuntimeEntry[]> {
  return (await catalogWithSettings(db, { ...options, official: true })).map((skill) => ({
    path: skill.skillPath,
    enabled: skill.enabled,
  }));
}

function publicEntry(skill: DiscoveredCodexSkill & { enabled: boolean }): CodexSkillCatalogEntry {
  const { skillPath: _skillPath, ...entry } = skill;
  return entry;
}

export class CodexSkillsService {
  constructor(private db: TenantScopeAwareDatabase) {}

  async find(params?: Params): Promise<CodexSkillCatalogEntry[]> {
    const include = params?.query?.include_agent_skills;
    return (
      await catalogWithSettings(this.db, {
        ...viewer(params),
        allAgents: include === true || include === 'true',
      })
    ).map(publicEntry);
  }

  async get(id: string, params?: Params): Promise<CodexSkillCatalogEntry> {
    const skill = (await catalogWithSettings(this.db, viewer(params))).find(
      (entry) => entry.id === id
    );
    if (!skill) throw new NotFound(`Skill not found: ${id}`);
    return publicEntry(skill);
  }

  async create(data: DiscoSkillInstallInput, params?: Params): Promise<CodexSkillCatalogEntry> {
    const actorUserId = (params as { user?: { user_id?: UserID } } | undefined)?.user?.user_id;
    if (!actorUserId) throw new NotAuthenticated('Authentication required');
    const record = await installManagedDiscoSkill({
      db: this.db,
      actorUserId,
      input: { ...data, scope: 'shared' },
      defaultScope: 'shared',
      sourceSessionId: data.source_session_id ?? null,
    });
    const skill = (await catalogWithSettings(this.db, viewer(params))).find(
      (entry) => entry.id === record.id
    );
    if (!skill) throw new NotFound(`Installed skill not found: ${record.id}`);
    return publicEntry(skill);
  }

  async patch(
    id: string,
    data: CodexSkillSettingsPatch,
    params?: Params
  ): Promise<CodexSkillCatalogEntry> {
    const actorUserId = (params as { user?: { user_id?: UserID } } | undefined)?.user?.user_id;
    if (!actorUserId) throw new NotAuthenticated('Authentication required');
    const { official } = viewer(params);
    const managed = await new SkillLifecycleRepository(this.db).findRecord(id);
    if (managed) {
      // The global settings endpoint is the authority for shared skills only.
      // Agent-scoped skills must be managed through agent-capabilities so that
      // ownership and the selected Agent workspace are both verified.
      if (managed.owner_user_id !== actorUserId || managed.scope !== 'shared')
        throw new NotFound(`Skill not found: ${id}`);
      const updated = await patchManagedDiscoSkill({
        db: this.db,
        actorUserId,
        skillId: id,
        patch: data,
      });
      if (updated.status === 'uninstalled') {
        return {
          id: updated.id,
          name: updated.name,
          description: updated.description,
          source: 'disco-local',
          source_detail: 'Disco 本地安装',
          enabled: false,
          available: false,
          unavailable_reason: '该技能已卸载，审计记录仍保留。',
          lifecycle: updated,
        };
      }
      const refreshed = (await catalogWithSettings(this.db, viewer(params))).find(
        (entry) => entry.id === id
      );
      if (!refreshed) throw new NotFound(`Skill not found after update: ${id}`);
      return publicEntry(refreshed);
    }
    if (typeof data?.enabled !== 'boolean') {
      throw new BadRequest('Official Codex skills only support enabled changes');
    }
    if (!official) throw new Forbidden('Only superadministrators can manage Codex official skills');
    const skill = discoverCodexSkills().find(
      (entry) => entry.source === 'codex-sync' && entry.id === id
    );
    if (!skill) throw new NotFound(`Skill not found: ${id}`);
    if (data.enabled && !skill.available) {
      throw new BadRequest(skill.unavailable_reason || 'This skill is unavailable in Disco.');
    }
    await new CodexSkillSettingsRepository(this.db).patch(id, data.enabled, actorUserId);
    return publicEntry({ ...skill, enabled: skill.available && data.enabled });
  }
}

export function createCodexSkillsService(db: TenantScopeAwareDatabase): CodexSkillsService {
  return new CodexSkillsService(db);
}
