import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, isAbsolute } from 'node:path';
import type { TenantScopeAwareDatabase } from '@disco/core/db';
import type { KnowledgeOwner } from '@disco/core/types';
import { openVikingAccountId } from '../knowledge/openviking.js';
import { readKnowledgeConfig } from '../knowledge/runtime.js';
import { recordModelUsage } from '../knowledge/usage.js';
import { modelEnvironment, modelPlan, receiveModelReport } from '../services/background-models.js';
import { checkSize, WidgetError } from './schema.js';

// Reuse the installed, operator-owned, tool-free subscription bridge. No shell,
// workspace file access, credential tool or wiki job is granted to the model.
export const widgetModel = () => modelPlan('widget').models[0];
const bridge = `
import json,runpy,sys
sys.path.insert(0,sys.argv[2])
mod=runpy.run_path(sys.argv[1])
from openviking_cli.utils.config.vlm_config import VLMConfig
payload=json.load(sys.stdin)
reports=[]
usage={}
def run(model):
    settings=dict(provider='openai-codex', max_retries=0, max_concurrent=1,model=model,reasoning_effort='high')
    usage.clear()
    usage.update(model=model,effort=settings['reasoning_effort'])
    with mod['checked_codex_responses'](usage):
        return VLMConfig(**settings).get_completion(messages=payload)
try:
    result=mod['routed_request'](mod['model_plans'](),'widget',run,reports.append)
except Exception:
    result=None
print(json.dumps(dict(text=result,usage=usage,report=reports[-1] if reports else None),ensure_ascii=False))
`;
const active = new Set<string>();
export async function modelText(
  db: TenantScopeAwareDatabase,
  owner: KnowledgeOwner,
  system: string,
  payload: unknown,
  onUsage?: (usage: Awaited<ReturnType<typeof recordModelUsage>>) => void
) {
  const scope = openVikingAccountId(owner);
  if (active.size >= 4 || active.has(scope)) throw new WidgetError('控件助手忙，请稍后重试', 429);
  const settings = (await readKnowledgeConfig()).openviking?.summary;
  if (!settings || !isAbsolute(settings.pythonExecutable) || !isAbsolute(settings.scriptPath))
    throw new WidgetError('控件助手尚未配置', 503);
  const input = [
    { role: 'system', content: system },
    { role: 'user', content: JSON.stringify(payload) },
  ];
  checkSize(payload, 128 * 1024);
  if (active.size >= 4 || active.has(scope)) throw new WidgetError('控件助手正在工作', 429);
  active.add(scope);
  try {
    const raw = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        settings.pythonExecutable,
        ['-I', '-X', 'utf8', '-c', bridge, settings.scriptPath, dirname(settings.scriptPath)],
        {
          cwd: dirname(settings.scriptPath),
          windowsHide: true,
          shell: false,
          timeout: 240000,
          stdio: ['pipe', 'pipe', 'ignore'],
          env: {
            ...process.env,
            ...modelEnvironment('widget'),
            ...(settings.codexAuthFile
              ? { OPENVIKING_CODEX_BOOTSTRAP_PATH: settings.codexAuthFile }
              : {}),
            ...(settings.authStorePath
              ? { OPENVIKING_CODEX_AUTH_PATH: settings.authStorePath }
              : {}),
          },
        }
      );
      let text = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        text += chunk;
        if (text.length > 400000) child.kill();
      });
      const fail = () => reject(new WidgetError('控件助手暂时不可用', 503));
      child.on('error', fail);
      child.stdin.on('error', fail);
      child.once('close', (code) =>
        code === 0 ? resolve(text.trim().split('\n').at(-1) ?? '') : fail()
      );
      child.stdin.end(JSON.stringify(input));
    });
    const { text, usage, report } = JSON.parse(raw);
    if (report) receiveModelReport(report, 'widget');
    if (usage?.inputTokens !== undefined && usage.outputTokens !== undefined) {
      const recorded = await recordModelUsage(
        db,
        owner,
        {
          ...usage,
          scope,
          attempt: randomBytes(32).toString('hex'),
          completedAt: new Date().toISOString(),
        },
        'wg:'
      );
      onUsage?.(recorded);
    } else throw new WidgetError('模型未返回用量，请检查助手连接', 503);
    if (!text || typeof text !== 'string') throw new WidgetError('模型未返回完整结果', 502);
    return text;
  } finally {
    active.delete(scope);
  }
}
