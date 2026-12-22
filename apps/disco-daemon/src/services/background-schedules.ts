/** Local jobs owned by SchedulerService. Only the scheduler arms timers.
 * Stateful or sub-minute work must never create a chat or block the cron scan. */
interface Job {
  name: string;
  interval: number;
  first: number;
  run: () => Promise<number> | Promise<void>;
  stop?: () => void | Promise<void>;
  timer?: NodeJS.Timeout;
  running?: Promise<void>;
  next?: number;
  last?: number;
  failed?: boolean;
}

export class BackgroundSchedules {
  private readonly jobs = new Map<string, Job>();
  private started = false;
  private closing?: Promise<void>;

  register(
    id: string,
    name: string,
    interval: number,
    run: Job['run'],
    first = interval,
    stop?: Job['stop']
  ) {
    if (this.jobs.has(id) || this.closing) throw new Error(`Duplicate or closed schedule: ${id}`);
    const job: Job = { name, interval, run, first, stop };
    this.jobs.set(id, job);
    if (this.started) this.arm(id, job, first);
    return () => {
      if (this.jobs.get(id) !== job) return;
      clearTimeout(job.timer);
      this.jobs.delete(id);
    };
  }

  start() {
    if (this.started || this.closing) return;
    this.started = true;
    for (const [id, job] of this.jobs) this.arm(id, job, job.first);
  }

  private arm(id: string, job: Job, delay: number) {
    job.next = Date.now() + delay;
    job.timer = setTimeout(() => {
      job.timer = undefined;
      job.next = undefined;
      let next = job.interval;
      job.running = Promise.resolve()
        .then(async () => job.run())
        .then((override) => {
          if (typeof override === 'number' && Number.isFinite(override) && override > 0)
            next = override;
          job.failed = false;
        })
        .catch(() => {
          job.failed = true;
          console.warn(`[scheduler] ${job.name}执行失败，等待重试`);
        })
        .finally(() => {
          job.running = undefined;
          job.last = Date.now();
          if (this.started && this.jobs.get(id) === job) this.arm(id, job, next);
        });
    }, delay);
    job.timer.unref?.();
  }

  // No tenant identity, payloads, credentials or model output in process diagnostics.
  status() {
    return [...this.jobs].map(([id, { name, interval, next, last, failed, running }]) => ({
      id,
      name,
      interval,
      next,
      last,
      state: running ? 'running' : failed ? 'error' : 'idle',
    }));
  }

  stop(): Promise<void> {
    if (this.closing) return this.closing;
    this.started = false;
    const jobs = [...this.jobs.values()];
    for (const job of jobs) {
      clearTimeout(job.timer);
      job.next = undefined;
    }
    // Cancel producers first. A model or worker may have to be stopped to unblock its tick.
    this.closing = Promise.allSettled(
      jobs.flatMap((job) => [job.running, Promise.resolve().then(job.stop)])
    ).then((results) => {
      if (results.some((x) => x.status === 'rejected'))
        console.warn('[scheduler] 部分后台任务未能正常停止');
    });
    return this.closing;
  }
}

const registries = new WeakMap<object, BackgroundSchedules>();
export function backgroundSchedules(app: object) {
  let jobs = registries.get(app);
  if (!jobs) {
    jobs = new BackgroundSchedules();
    registries.set(app, jobs);
  }
  return jobs;
}
