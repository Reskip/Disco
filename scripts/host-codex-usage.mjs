// Opt-in, standalone PostgreSQL deployment only. Run via a Node worker so that
// replaying compressed history cannot block the HTTP server or active conversations.
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import postgres from 'postgres';
import { estimateCodexCostUsd } from '../packages/executor/dist/sdk-handlers/codex/pricing/litellm-pricing.js';
import { digest } from './host-codex-events.mjs';
import { AUTO_REVIEW_MODEL, UsageIndex } from './host-codex-index.mjs';

export function projectRow(block) {
  return {
    task_id: `hc:${block.block}`,
    session_id: `hc:${block.session}`,
    model: block.model,
    task_created_at: block.samples[0].observedAt,
    task_completed_at: block.samples.at(-1).observedAt,
    input_tokens: block.inputTokens,
    output_tokens: block.outputTokens,
    total_tokens: block.totalTokens,
    cache_read_tokens: block.cacheReadTokens,
    cache_creation_tokens: block.cacheCreationTokens,
    cost_usd:
      estimateCodexCostUsd({
        modelId: block.model,
        inputTokens: block.inputTokens,
        outputTokens: block.outputTokens,
        cacheReadTokens: block.cacheReadTokens,
        cacheWriteTokens: block.cacheCreationTokens,
      }) ?? 0,
    token_usage_samples: block.samples,
  };
}

async function bindOwner(tx, owner) {
  await tx`select set_config('disco.tenant_id',${owner.tenantId},true)`;
  const found =
    await tx`select 1 from users where tenant_id=${owner.tenantId} and user_id=${owner.userId}
    and lower(username)=${owner.ownerName}`;
  if (found.length !== 1) throw Error('Usage owner mismatch');
}

export async function writeBatch(sql, owner, batch) {
  const rows = batch.map(projectRow);
  return sql.begin(async (tx) => {
    await bindOwner(tx, owner);
    const changed = await tx`
      INSERT INTO task_usage_ledger AS ledger
        (tenant_id,task_id,session_id,user_id,agentic_tool,model,task_created_at,task_completed_at,
         recorded_at,updated_at,input_tokens,output_tokens,total_tokens,cache_read_tokens,
         cache_creation_tokens,cost_usd,token_usage_samples)
      SELECT ${owner.tenantId},b.task_id,b.session_id,${owner.userId},'codex',b.model,
        b.task_created_at,b.task_completed_at,now(),now(),b.input_tokens,b.output_tokens,
        b.total_tokens,b.cache_read_tokens,b.cache_creation_tokens,b.cost_usd,b.token_usage_samples
      FROM jsonb_to_recordset(${tx.json(rows)}::jsonb) AS b(
        task_id text,session_id text,model text,task_created_at timestamptz,task_completed_at timestamptz,
        input_tokens bigint,output_tokens bigint,total_tokens bigint,cache_read_tokens bigint,
        cache_creation_tokens bigint,cost_usd double precision,token_usage_samples jsonb)
      WHERE b.task_id ~ '^hc:[0-9a-f]{32}$' AND b.session_id ~ '^hc:[0-9a-f]{32}$'
      ON CONFLICT (task_id) DO UPDATE SET
        updated_at=now(),task_created_at=EXCLUDED.task_created_at,task_completed_at=EXCLUDED.task_completed_at,
        input_tokens=EXCLUDED.input_tokens,output_tokens=EXCLUDED.output_tokens,
        total_tokens=EXCLUDED.total_tokens,cache_read_tokens=EXCLUDED.cache_read_tokens,
        cache_creation_tokens=EXCLUDED.cache_creation_tokens,cost_usd=EXCLUDED.cost_usd,
        token_usage_samples=EXCLUDED.token_usage_samples
      WHERE ledger.tenant_id=EXCLUDED.tenant_id AND ledger.user_id=EXCLUDED.user_id
        AND ledger.session_id=EXCLUDED.session_id AND ledger.model=EXCLUDED.model
        AND ledger.agentic_tool='codex' AND ledger.total_tokens < EXCLUDED.total_tokens
      RETURNING task_id`;
    if (changed.length !== rows.length) {
      const [v] = await tx`select count(*)::int as n,coalesce(sum(total_tokens),0)::bigint as total
        from task_usage_ledger where tenant_id=${owner.tenantId} and user_id=${owner.userId}
        and task_id in ${tx(rows.map((row) => row.task_id))}`;
      if (v.n !== rows.length || Number(v.total) !== rows.reduce((n, r) => n + r.total_tokens, 0))
        throw Error('Usage ledger conflict');
    }
    return changed.length;
  });
}

export async function flush(index, write) {
  let changed = 0;
  for (let batch = index.batch(); batch.length; batch = index.batch()) {
    // An interrupted pre-upgrade sync may still have review blocks pending.
    const included = batch.filter((block) => block.model.toLowerCase() !== AUTO_REVIEW_MODEL);
    if (included.length) changed += await write(included);
    index.acknowledge(batch);
  }
  return changed;
}

export function openSync(configFile, env = process.env) {
  const owner = JSON.parse(readFileSync(configFile, 'utf8').replace(/^\uFEFF/, ''));
  if (
    !owner.enabled ||
    !owner.tenantId ||
    !owner.userId ||
    !owner.ownerName ||
    !owner.accountHash ||
    !env.DATABASE_URL ||
    !env.DISCO_HOST_CODEX_HOME ||
    !env.DISCO_CODEX_RUNTIME_HOME ||
    !env.DISCO_DATA_HOME
  )
    throw Error('Incomplete host usage settings');
  const home = realpathSync.native(env.DISCO_HOST_CODEX_HOME);
  if (home.toLowerCase() === realpathSync.native(env.DISCO_CODEX_RUNTIME_HOME).toLowerCase())
    throw Error('Cannot import executor home');
  const dir = join(env.DISCO_DATA_HOME, 'host-codex-usage');
  mkdirSync(dir, { recursive: true });
  const cache = join(dir, `${digest(owner.tenantId, owner.userId, owner.accountHash)}.sqlite`);
  const db = new UsageIndex(cache, owner);
  const sql = postgres(env.DATABASE_URL, {
    max: 1,
    connect_timeout: 5,
    idle_timeout: 30,
    onnotice: () => {},
  });
  let checked = false;
  return {
    async sync() {
      if (!checked) {
        const [prior] = await sql.begin(async (tx) => {
          await bindOwner(tx, owner);
          return tx`select count(*)::int as n,coalesce(sum(total_tokens),0)::bigint as total
            from task_usage_ledger where tenant_id=${owner.tenantId} and user_id=${owner.userId}
            and task_id like 'hc:%' and coalesce(lower(model),'') <> ${AUTO_REVIEW_MODEL}`;
        });
        const summary = db.summary();
        if (summary.blocks !== prior.n || summary.total !== Number(prior.total)) db.queueAll();
        checked = true;
      }
      const report = await db.update(home);
      const changed = await flush(db, (batch) => writeBatch(sql, owner, batch));
      return { ...report, changed };
    },
    async close() {
      db.close();
      await sql.end({ timeout: 3 });
    },
  };
}

if (!isMainThread && workerData?.hostUsageConfig) {
  const sync = openSync(workerData.hostUsageConfig);
  parentPort.on('message', async (request) => {
    if (request !== 'sync') return;
    try {
      const result = await sync.sync();
      if (result.changed || result.errors) console.info('[host-usage]', result);
      parentPort.postMessage(true);
    } catch (error) {
      console.warn('[host-usage] retrying', error.code ?? error.name);
      parentPort.postMessage(false);
    }
  });
}
