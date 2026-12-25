import { Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { ProviderId } from '../config/env.js';
import type { ProviderLimits } from '../providers/types.js';
import type { LookupJob, LookupProcessor, LookupQueue } from './types.js';

const DEFAULT_PREFIX = 'tih';

const jobId = (job: LookupJob) => `${job.resultId}-${job.attempt}`;

/**
 * Production queue: one BullMQ queue + worker per provider, so each provider has
 * an independent rate limiter (limiter.max per minute) and concurrency. Jobs
 * survive restarts in Redis. Retries are re-added as new delayed jobs whose id
 * includes the attempt number, which also makes re-enqueueing idempotent.
 */
export class BullMqLookupQueue implements LookupQueue {
  readonly mode = 'bullmq' as const;
  private queues = new Map<ProviderId, Queue<LookupJob>>();
  private workers = new Map<ProviderId, Worker<LookupJob>>();
  private connections: Redis[] = [];

  constructor(
    private readonly redisUrl: string,
    private readonly logger: Logger,
    private readonly prefix = DEFAULT_PREFIX,
  ) {}

  private connection(): Redis {
    const c = new Redis(this.redisUrl, { maxRetriesPerRequest: null });
    this.connections.push(c);
    return c;
  }

  async start(processor: LookupProcessor, limits: Map<ProviderId, ProviderLimits>) {
    for (const [provider, l] of limits) {
      const name = `lookups-${provider}`;
      const queue = new Queue<LookupJob>(name, { connection: this.connection(), prefix: this.prefix });
      this.queues.set(provider, queue);
      const worker = new Worker<LookupJob>(
        name,
        async (job: Job<LookupJob>) => {
          const outcome = await processor(job.data);
          if (outcome.kind === 'retry') {
            if (outcome.pauseProviderMs) await queue.rateLimit(outcome.pauseProviderMs);
            await this.enqueue([{ ...job.data, attempt: job.data.attempt + 1 }], outcome.delayMs);
          }
        },
        {
          connection: this.connection(),
          prefix: this.prefix,
          concurrency: l.concurrency,
          limiter: { max: l.requestsPerMinute, duration: 60_000 },
        },
      );
      worker.on('error', (err) => this.logger.error({ provider, err: err.message }, 'Queue worker error'));
      this.workers.set(provider, worker);
    }
  }

  /** BullMQ reads `opts.limiter` on every fetch, so both settings take effect immediately. */
  updateLimits(limits: Map<ProviderId, ProviderLimits>) {
    for (const [provider, l] of limits) {
      const worker = this.workers.get(provider);
      if (!worker) continue;
      worker.concurrency = Math.max(1, l.concurrency);
      if (worker.opts.limiter) worker.opts.limiter.max = Math.max(1, l.requestsPerMinute);
    }
  }

  async enqueue(jobs: LookupJob[], delayMs = 0) {
    const byProvider = new Map<ProviderId, LookupJob[]>();
    for (const j of jobs) byProvider.set(j.provider, [...(byProvider.get(j.provider) ?? []), j]);
    for (const [provider, list] of byProvider) {
      const queue = this.queues.get(provider);
      if (!queue) continue;
      await queue.addBulk(
        list.map((data) => ({
          name: 'lookup',
          data,
          opts: { jobId: jobId(data), delay: delayMs, removeOnComplete: true, removeOnFail: 1000 },
        })),
      );
    }
  }

  async cancelBatch(batchId: string) {
    for (const queue of this.queues.values()) {
      const jobs = await queue.getJobs(['waiting', 'delayed', 'prioritized']);
      await Promise.all(jobs.filter((j) => j?.data?.batchId === batchId).map((j) => j.remove().catch(() => {})));
    }
  }

  async settle(jobs: LookupJob[]) {
    // A job that is already running cannot be removed; it finds its lookup answered and stops.
    await Promise.all(
      jobs.map((j) =>
        this.queues
          .get(j.provider)
          ?.remove(jobId(j))
          .catch(() => 0),
      ),
    );
  }

  /** Remove every queue and its jobs (tests and "delete all history"). */
  async obliterate() {
    await Promise.all([...this.queues.values()].map((q) => q.obliterate({ force: true })));
  }

  async close() {
    await Promise.all([...this.workers.values()].map((w) => w.close()));
    await Promise.all([...this.queues.values()].map((q) => q.close()));
    await Promise.all(this.connections.map((c) => c.quit().catch(() => {})));
  }
}

/** True when Redis answers PING within the timeout. */
export async function redisAvailable(url: string, timeoutMs = 1500): Promise<boolean> {
  const client = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null, connectTimeout: timeoutMs });
  client.on('error', () => {});
  try {
    await client.connect();
    return (await client.ping()) === 'PONG';
  } catch {
    return false;
  } finally {
    client.disconnect();
  }
}
