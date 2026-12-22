import { defaultModelPlan, modelUnavailable } from '@disco/core/models';
import type { BackgroundModelJob, BackgroundModelPlan } from '@disco/core/types';

const plans = new Map<BackgroundModelJob, BackgroundModelPlan>();
function planFor(job: BackgroundModelJob) {
  const current = plans.get(job);
  if (current) return current;
  const plan: BackgroundModelPlan =
    JSON.parse(process.env.DISCO_BACKGROUND_MODELS ?? '{}')[job] ?? defaultModelPlan(job);
  plans.set(job, plan);
  return plan;
}

// Do not retry a turn after any output, tool execution or user steering.
export async function* backgroundStream<T>(
  job: BackgroundModelJob,
  run: (model: string) => AsyncIterable<T>,
  cancelled: () => boolean,
  plan = planFor(job),
  report: (message: unknown) => void = (message) => {
    if (process.connected) process.send?.(message as object, () => {});
  }
): AsyncGenerator<T> {
  const failed: string[] = [];
  let started = false;
  try {
    for (const model of [...plan.models]) {
      if (cancelled()) throw new Error('Background request cancelled');
      try {
        for await (const item of run(model)) {
          started = true;
          yield item;
        }
        return;
      } catch (error) {
        if (started || cancelled() || !modelUnavailable(error, model)) throw error;
        failed.push(model);
        if (plan.models[0] === model) plan.models.shift();
        if (!plan.models.length) throw error;
      }
    }
    throw new Error('No available background model');
  } finally {
    if (failed.length) report({ type: 'background_model', job, revision: plan.revision, failed });
  }
}

export async function backgroundRequest<T>(
  job: BackgroundModelJob,
  signal: AbortSignal,
  run: (model: string) => Promise<T>
): Promise<T> {
  for await (const result of backgroundStream(
    job,
    async function* (model) {
      yield await run(model);
    },
    () => signal.aborted
  ))
    return result;
  throw new Error('No background response');
}
