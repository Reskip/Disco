import { createHash, randomBytes } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { lstat, readdir, readFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  insert,
  runWithTenantDatabaseScope,
  type TenantScopeAwareDatabase,
  taskUsageLedger,
} from '@disco/core/db';
import { getOfficialTokenPricing } from '@disco/core/models/browser';
import type { KnowledgeOwner } from '@disco/core/types';
import { z } from 'zod';
import { openVikingAccountId } from './openviking.js';

const count = z.number().int().min(0).max(2147483647);
const model = z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/);
const receipt = z.object({
  scope: z.string(),
  attempt: z.string().regex(/^[a-f0-9]{64}$/),
  completedAt: z.string().datetime(),
  model,
  returnedModel: model.optional(),
  inputTokens: count,
  outputTokens: count,
  cachedInputTokens: count.default(0),
});

// A receipt contains only provider counters. Bind it to the runtime owner before
// entering that tenant's transaction. Delete only after commit, including on replay.
export async function drainUsage(
  db: TenantScopeAwareDatabase,
  owner: KnowledgeOwner,
  configPath: string
) {
  const scope = openVikingAccountId(owner);
  const folder = join(dirname(configPath), 'summary-usage', scope);
  let files: Dirent[];
  try {
    files = await readdir(folder, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if ((await lstat(folder)).isSymbolicLink() || (await lstat(dirname(folder))).isSymbolicLink())
    throw new Error('Invalid usage directory');
  for (const file of files) {
    if (!file.isFile() || !/^[a-f0-9]{64}\.json$/.test(file.name)) continue;
    const path = join(folder, file.name);
    const raw = await readFile(path, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const checked = receipt.safeParse(parsed);
    if (
      !checked.success ||
      checked.data.scope !== scope ||
      file.name !== checked.data.attempt + '.json'
    )
      continue;
    await recordModelUsage(db, owner, checked.data, 'kb:');
    await unlink(path);
  }
}

export function recordBackgroundUsage(
  db: TenantScopeAwareDatabase,
  owner: KnowledgeOwner,
  usage: Record<string, unknown>
) {
  return recordModelUsage(
    db,
    owner,
    {
      ...usage,
      attempt: randomBytes(32).toString('hex'),
      completedAt: new Date().toISOString(),
      scope: openVikingAccountId(owner),
    },
    'am:'
  );
}

// The caller, never the generated script, binds the account and billing provenance.
export async function recordModelUsage(
  db: TenantScopeAwareDatabase,
  owner: KnowledgeOwner,
  input: unknown,
  prefix: 'kb:' | 'wd:' | 'wg:' | 'am:'
) {
  const row = receipt.parse(input);
  const scope = openVikingAccountId(owner);
  if (row.scope !== scope) throw new Error('Invalid receipt owner');
  const {
    attempt,
    completedAt,
    returnedModel,
    model,
    inputTokens,
    outputTokens,
    cachedInputTokens,
  } = row;
  const id =
    prefix +
    createHash('sha256')
      .update(scope + ':' + attempt)
      .digest('hex')
      .slice(0, 32);
  const at = new Date(completedAt);
  const modelId = returnedModel ?? model;
  const price = getOfficialTokenPricing(modelId) ?? getOfficialTokenPricing(model);
  const cached = Math.min(inputTokens, cachedInputTokens);
  // Same baseline as ordinary Codex usage. The UI applies the viewer's
  // own rates and currency conversion to these raw counts at read time.
  const usd = price
    ? ((inputTokens - cached) * price.inputUsdPerMillion +
        cached * price.cachedInputUsdPerMillion +
        outputTokens * price.outputUsdPerMillion) /
      1e6
    : 0;
  await runWithTenantDatabaseScope(db, owner.tenantId, async (tx) => {
    await insert(tx, taskUsageLedger)
      .values({
        task_id: id,
        session_id: id,
        user_id: owner.userId,
        agentic_tool: 'codex',
        model: modelId,
        cost_usd: usd,
        task_created_at: at,
        task_completed_at: at,
        recorded_at: at,
        updated_at: at,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens,
        cache_read_tokens: cached,
        token_usage_samples: [],
      })
      .onConflictDoNothing()
      .run();
  });
  return { model: modelId, inputTokens, outputTokens, costUsd: price ? usd : undefined };
}
