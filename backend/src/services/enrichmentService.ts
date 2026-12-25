import { randomUUID } from 'node:crypto';
import type { Types } from 'mongoose';
import type { Logger } from 'pino';
import type { AppConfig, ProviderId } from '../config/env.js';
import type { RiskRules } from '../config/riskRules.js';
import { ApiError } from '../lib/errors.js';
import {
  AiExplanation,
  AuditEvent,
  Batch,
  EnrichmentResult,
  Indicator,
  ProviderUsage,
  TERMINAL_BATCH_STATUSES,
  acquireLock,
  type BatchDoc,
  type BatchItem,
  type BatchStatus,
  type EnrichmentResultDoc,
  type LookupCounters,
  type ProviderSnapshot,
} from '../models/index.js';
import { vaultFor } from '../lib/crypto.js';
import type { ParseResult } from '../parser/types.js';
import type { ProviderRegistry } from '../providers/registry.js';
import {
  isRetryableKind,
  ProviderError,
  type ErrorKind,
  type EvidenceSection,
  type InvestigationStep,
  type ProviderFinding,
  type ProviderLimits,
} from '../providers/types.js';
import type { LookupJob, LookupQueue, ProcessOutcome } from '../queue/types.js';
import { audit } from './audit.js';
import type { Principal } from './authService.js';
import { ProviderKeyService, type PoolKey } from './providerKeyService.js';
import { takeOnce } from './providerUsage.js';

/** A 429 asking us to wait longer than this is a quota, not a burst limit. */
const QUOTA_RETRY_AFTER_MS = 10 * 60_000;
const MAX_BACKOFF_MS = 60_000;
const DEFAULT_RATE_LIMIT_WAIT_MS = 60_000;
const SWEEP_INTERVAL_MS = 30_000;
const RETENTION_INTERVAL_MS = 60 * 60_000;
const MAX_LINES_PER_ITEM = 100;
const MAX_ORIGINALS_PER_ITEM = 20;
const NOT_RETRYABLE_BY_USER: ReadonlySet<ErrorKind> = new Set(['invalid_request']);
/** Provider and server clocks differ slightly; an analysis this close before the request still counts as the new one. */
const REANALYSIS_CLOCK_SKEW_MS = 30_000;
/** Reading extra evidence happens while someone waits, and must leave time for the AI inside the serverless limit. */
const INVESTIGATION_BUDGET_MS = 8_000;
/** Addresses of one network that must still be waiting for a network check to be worth its request. */
const MIN_NETWORK_NEIGHBOURS = 3;
/** After a refused network check (e.g. the plan does not include it), leave them out for this long. */
const NETWORK_CHECK_RETRY_MS = 60 * 60_000;

function msUntilUtcMidnight(now = Date.now()): number {
  return 86_400_000 - (now % 86_400_000);
}

export interface CreateBatchOptions {
  actor: Principal;
  label?: string;
  source: BatchDoc['source'];
  includeReanalysis?: boolean;
  /** Ask only these providers. Every ready one when omitted. */
  providers?: ProviderId[];
}

export interface EnrichmentDeps {
  config: AppConfig;
  logger: Logger;
  registry: ProviderRegistry;
  queue: LookupQueue;
  rules: RiskRules;
  keyService?: ProviderKeyService;
}

function findingFields(f: ProviderFinding) {
  return {
    outcome: f.outcome,
    verdict: f.verdict,
    summary: f.summary,
    metrics: f.metrics,
    tags: f.tags,
    references: f.references,
    evidence: f.evidence ?? [],
    ...(f.detections ? { detections: f.detections } : {}),
    ...(f.abuseConfidence !== undefined ? { abuseConfidence: f.abuseConfidence } : {}),
    ...(f.permalink ? { permalink: f.permalink } : {}),
  };
}

export class EnrichmentService {
  private refreshing = new Map<string, Promise<void>>();
  private refreshWaiting = new Map<string, Promise<void>>();
  private timers: NodeJS.Timeout[] = [];

  /** API key pools per provider (environment key plus keys added by administrators). */
  readonly keyService: ProviderKeyService;
  private started = false;

  constructor(private readonly deps: EnrichmentDeps) {
    this.keyService = deps.keyService ?? new ProviderKeyService(deps.config, deps.logger, deps.registry, vaultFor(deps.config));
  }

  get queueMode() {
    return this.deps.queue.mode;
  }

  get rules() {
    return this.deps.rules;
  }

  get registry() {
    return this.deps.registry;
  }

  /**
   * @param background run periodic sweeps and retention in-process (long-running servers only)
   * @param recover re-queue lookups left running by a previous process. Off for serverless,
   *   where other instances may be mid-lookup; the database queue recovers stale ones itself.
   */
  async start({ background = true, recover = true } = {}) {
    const limits = await this.refreshProviders();
    await this.deps.queue.start((job) => this.processLookup(job), limits);
    this.started = true;
    if (recover) await this.recoverInterrupted();
    if (background) {
      this.timers.push(setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS).unref());
      this.timers.push(setInterval(() => void this.purgeExpired(), RETENTION_INTERVAL_MS).unref());
      void this.purgeExpired();
    }
  }

  async stop() {
    for (const t of this.timers) clearInterval(t);
    await this.deps.queue.close();
  }

  /**
   * Re-read the key pools: a provider with at least one usable key is ready, and the queue
   * runs at the pool's combined limits (one worker per key). Cheap: pools are cached briefly.
   */
  async refreshProviders(): Promise<Map<ProviderId, ProviderLimits>> {
    const limits = new Map<ProviderId, ProviderLimits>();
    for (const runtime of this.deps.registry.all()) {
      const pool = await this.keyService.summary(runtime.adapter.id);
      this.deps.registry.applyPool(runtime.adapter.id, pool.keyCount, pool.limits);
      limits.set(runtime.adapter.id, { ...runtime.limits });
    }
    if (this.started) this.deps.queue.updateLimits(limits);
    return limits;
  }

  // ---------------------------------------------------------------- batches

  snapshotProviders(chosen?: ReadonlySet<ProviderId>): ProviderSnapshot[] {
    return this.deps.registry.all().map((r) => ({
      id: r.adapter.id,
      name: r.adapter.name,
      state: r.state === 'ready' && chosen && !chosen.has(r.adapter.id) ? ('skipped' as const) : r.state,
      supports: [...r.adapter.supports],
      requestsPerMinute: r.limits.requestsPerMinute,
    }));
  }

  async createBatch(parsed: ParseResult, opts: CreateBatchOptions): Promise<BatchDoc> {
    const { config, registry, queue, logger } = this.deps;
    await this.refreshProviders();
    const ready = registry.ready();
    if (ready.length === 0) {
      throw new ApiError(
        409,
        'NO_PROVIDERS_CONFIGURED',
        'No threat intel provider is configured. An administrator can add API keys on the Sources page.',
      );
    }
    const chosen = opts.providers ? new Set(opts.providers) : undefined;
    const providers = chosen ? ready.filter((r) => chosen.has(r.adapter.id)) : ready;
    if (chosen && providers.length < chosen.size) {
      const missing = [...chosen].filter((id) => !providers.some((r) => r.adapter.id === id));
      throw new ApiError(409, 'PROVIDER_NOT_READY', `Not available right now: ${missing.join(', ')}. Choose other sources and try again.`);
    }

    const items: BatchItem[] = parsed.indicators.map((ind, index) => ({
      index,
      value: ind.value,
      type: ind.type,
      ...(ind.display ? { display: ind.display } : {}),
      lines: ind.lines.slice(0, MAX_LINES_PER_ITEM),
      originals: ind.originals.slice(0, MAX_ORIGINALS_PER_ITEM),
      lookupEligible: ind.lookupEligible,
      notes: ind.notes,
    }));
    const eligible = items.filter((i) => i.lookupEligible);
    if (eligible.length === 0) {
      throw new ApiError(400, 'NOTHING_TO_ENRICH', 'The input has no indicators that can be sent to providers');
    }
    if (eligible.length > config.limits.maxBatchSize) {
      throw new ApiError(
        413,
        'BATCH_TOO_LARGE',
        `${eligible.length} indicators exceed the batch limit of ${config.limits.maxBatchSize}. Split the input into smaller batches.`,
        { eligible: eligible.length, maxBatchSize: config.limits.maxBatchSize },
      );
    }

    if (chosen && !eligible.some((i) => providers.some((r) => r.adapter.supports.includes(i.type)))) {
      throw new ApiError(400, 'NOTHING_TO_ENRICH', 'The chosen sources do not support any of these indicators');
    }

    const batchId = randomUUID();
    const now = new Date();

    // Reuse fresh results instead of calling providers again (cache).
    const docs: Array<Partial<EnrichmentResultDoc>> = [];
    let cachedCount = 0;
    for (const runtime of providers) {
      const id = runtime.adapter.id;
      const targets = eligible.filter((i) => runtime.adapter.supports.includes(i.type));
      if (!targets.length) continue;
      const fresh = await EnrichmentResult.find({
        provider: id,
        status: 'completed',
        expiresAt: { $gt: now },
        value: { $in: targets.map((t) => t.value) },
      })
        .sort({ lookedUpAt: -1 })
        .lean();
      const cache = new Map<string, EnrichmentResultDoc>();
      for (const r of fresh) if (!cache.has(`${r.type}:${r.value}`)) cache.set(`${r.type}:${r.value}`, r);

      for (const item of targets) {
        const base = { batchId, itemIndex: item.index, type: item.type, value: item.value, provider: id };
        const hit = cache.get(`${item.type}:${item.value}`);
        // A reanalysis must ask the provider again, so its cached result is not reused.
        if (hit && !(opts.includeReanalysis && runtime.adapter.reanalyse)) {
          cachedCount++;
          docs.push({
            ...base,
            status: 'completed',
            attempts: 0,
            outcome: hit.outcome,
            verdict: hit.verdict,
            summary: hit.summary,
            metrics: hit.metrics,
            tags: hit.tags,
            references: hit.references,
            ...(hit.evidence?.length ? { evidence: hit.evidence } : {}),
            ...(hit.investigated ? { investigated: hit.investigated } : {}),
            ...(hit.detections ? { detections: hit.detections } : {}),
            ...(hit.abuseConfidence !== undefined ? { abuseConfidence: hit.abuseConfidence } : {}),
            ...(hit.permalink ? { permalink: hit.permalink } : {}),
            lookedUpAt: hit.lookedUpAt,
            expiresAt: hit.expiresAt,
            cacheStatus: 'hit',
            cachedFromId: hit._id,
          });
        } else {
          docs.push({ ...base, status: 'queued', attempts: 0 });
        }
      }
    }

    const batch = await Batch.create({
      _id: batchId,
      ...(opts.label ? { label: opts.label } : {}),
      status: 'queued',
      mode: parsed.mode,
      includeReanalysis: Boolean(opts.includeReanalysis && providers.some((r) => r.adapter.reanalyse)),
      source: opts.source,
      createdBy: { id: opts.actor.id, email: opts.actor.email, name: opts.actor.name },
      totals: {
        indicators: items.length,
        eligible: eligible.length,
        ineligible: items.length - eligible.length,
        invalid: parsed.stats.invalid,
        duplicates: parsed.stats.duplicates,
      },
      counters: { total: docs.length, queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0, cached: 0 },
      providers: this.snapshotProviders(chosen),
      items,
    });

    const [inserted] = await Promise.all([
      docs.length ? EnrichmentResult.insertMany(docs) : [],
      Indicator.bulkWrite(
        items.map((i) => ({
          updateOne: {
            filter: { type: i.type, value: i.value },
            update: { $setOnInsert: { firstSeenAt: now }, $set: { lastSeenAt: now }, $inc: { submissions: 1 } },
            upsert: true,
          },
        })),
        { ordered: false },
      ),
    ]);

    const jobs: LookupJob[] = inserted
      .filter((r) => r.status === 'queued')
      .map((r) => ({ resultId: String(r._id), batchId, provider: r.provider as ProviderId, attempt: 1 }));
    await queue.enqueue(jobs);
    await this.refreshBatch(batchId);

    await audit(logger, 'batch.create', opts.actor, batchId, {
      indicators: items.length,
      eligible: eligible.length,
      lookups: docs.length,
      cached: cachedCount,
      providers: providers.map((p) => p.adapter.id).join(','),
    });
    return (await Batch.findById(batchId).lean())!;
  }

  /**
   * Recompute counters from the lookups and derive the batch status. One at a time per batch; calls
   * that arrive meanwhile share the next run, because counting a large batch takes a while.
   */
  refreshBatch(batchId: string): Promise<void> {
    const waiting = this.refreshWaiting.get(batchId);
    if (waiting) return waiting;
    const next = (this.refreshing.get(batchId) ?? Promise.resolve())
      .then(() => {
        // From here on the counts may miss a change, so later calls need a run of their own.
        this.refreshWaiting.delete(batchId);
        this.refreshing.set(batchId, next);
        return this.doRefresh(batchId);
      })
      .catch((err) => {
        this.deps.logger.error({ batchId, err: (err as Error).message }, 'Failed to refresh batch');
      })
      .finally(() => {
        if (this.refreshing.get(batchId) === next) this.refreshing.delete(batchId);
      });
    this.refreshWaiting.set(batchId, next);
    return next;
  }

  private async doRefresh(batchId: string) {
    const rows = await EnrichmentResult.aggregate<{ _id: string; n: number; cached: number; attempted: number }>([
      { $match: { batchId } },
      {
        $group: {
          _id: '$status',
          n: { $sum: 1 },
          cached: { $sum: { $cond: [{ $eq: ['$cacheStatus', 'hit'] }, 1, 0] } },
          attempted: {
            $sum: { $cond: [{ $or: [{ $gt: ['$attempts', 0] }, { $ifNull: ['$reanalysis.requestedAt', false] }] }, 1, 0] },
          },
        },
      },
    ]);
    let attempted = 0;
    const counters: LookupCounters = { total: 0, queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0, cached: 0 };
    for (const r of rows) {
      counters.total += r.n;
      counters.cached += r.cached;
      attempted += r.attempted;
      if (r._id in counters) counters[r._id as keyof Omit<LookupCounters, 'total' | 'cached'>] = r.n;
    }

    const batch = await Batch.findById(batchId, { status: 1, completedAt: 1 }).lean();
    if (!batch) return;
    const active = counters.queued + counters.running;
    let status: BatchStatus;
    if (batch.status === 'cancelling' || batch.status === 'cancelled') {
      status = active === 0 ? 'cancelled' : 'cancelling';
    } else if (active > 0) {
      // Anything already attempted (including lookups waiting to retry) means the batch is running.
      status = counters.running > 0 || counters.completed + counters.failed > 0 || attempted > 0 ? 'running' : 'queued';
    } else {
      status = counters.failed > 0 ? 'completed_with_errors' : 'completed';
    }

    const terminal = TERMINAL_BATCH_STATUSES.has(status);
    await Batch.updateOne(
      { _id: batchId },
      terminal
        ? { $set: { counters, status, ...(batch.completedAt ? {} : { completedAt: new Date() }) } }
        : { $set: { counters, status }, $unset: { completedAt: 1 } },
    );
  }

  async cancelBatch(batchId: string, actor: Principal) {
    const batch = await this.requireBatch(batchId, actor);
    if (TERMINAL_BATCH_STATUSES.has(batch.status) || batch.status === 'cancelling') {
      throw new ApiError(409, 'BATCH_NOT_ACTIVE', `Batch is already ${batch.status.replaceAll('_', ' ')}`);
    }
    await Batch.updateOne({ _id: batchId }, { $set: { status: 'cancelling', cancelledAt: new Date() } });
    const { modifiedCount } = await EnrichmentResult.updateMany({ batchId, status: 'queued' }, { $set: { status: 'cancelled' } });
    await this.deps.queue.cancelBatch(batchId);
    await this.refreshBatch(batchId);
    await audit(this.deps.logger, 'batch.cancel', actor, batchId, { cancelledLookups: modifiedCount });
  }

  async deleteBatch(batchId: string, actor: Principal) {
    await this.requireBatch(batchId, actor);
    await this.deps.queue.cancelBatch(batchId);
    const { deletedCount } = await EnrichmentResult.deleteMany({ batchId });
    await AiExplanation.deleteMany({ batchId });
    await Batch.deleteOne({ _id: batchId });
    await audit(this.deps.logger, 'batch.delete', actor, batchId, { lookupsDeleted: deletedCount });
  }

  async deleteAllHistory(actor: Principal) {
    const ids = await Batch.distinct('_id');
    for (const id of ids) await this.deps.queue.cancelBatch(String(id));
    const [batches, results, indicators] = await Promise.all([
      Batch.deleteMany({}),
      EnrichmentResult.deleteMany({}),
      Indicator.deleteMany({}),
      AiExplanation.deleteMany({}),
    ]);
    await audit(this.deps.logger, 'history.delete_all', actor, undefined, {
      batches: batches.deletedCount,
      lookups: results.deletedCount,
      indicators: indicators.deletedCount,
    });
    return { batches: batches.deletedCount, lookups: results.deletedCount, indicators: indicators.deletedCount };
  }

  async retryResult(resultId: string, actor: Principal) {
    const result = await EnrichmentResult.findById(resultId).lean();
    if (!result) throw new ApiError(404, 'NOT_FOUND', 'Lookup not found');
    const batch = await this.requireBatch(result.batchId, actor);
    this.assertRetryable(result);
    if (batch.status === 'cancelled' || batch.status === 'cancelling') {
      throw new ApiError(409, 'BATCH_NOT_ACTIVE', 'Cannot retry lookups in a cancelled batch');
    }
    await this.requeue([result]);
    await audit(this.deps.logger, 'result.retry', actor, result.batchId, { provider: result.provider });
  }

  async retryFailed(batchId: string, actor: Principal) {
    const batch = await this.requireBatch(batchId, actor);
    if (batch.status === 'cancelled' || batch.status === 'cancelling') {
      throw new ApiError(409, 'BATCH_NOT_ACTIVE', 'Cannot retry lookups in a cancelled batch');
    }
    const failed = await EnrichmentResult.find({ batchId, status: 'failed', 'error.kind': { $nin: [...NOT_RETRYABLE_BY_USER] } }).lean();
    if (!failed.length) throw new ApiError(409, 'NOTHING_TO_RETRY', 'No failed lookups are eligible for retry');
    await this.requeue(failed);
    await audit(this.deps.logger, 'batch.retry_failed', actor, batchId, { lookups: failed.length });
    return failed.length;
  }

  private assertRetryable(result: Pick<EnrichmentResultDoc, 'status' | 'error'>) {
    if (result.status !== 'failed') {
      throw new ApiError(409, 'NOT_RETRYABLE', `Only failed lookups can be retried (this one is ${result.status})`);
    }
    if (result.error && NOT_RETRYABLE_BY_USER.has(result.error.kind)) {
      throw new ApiError(409, 'NOT_RETRYABLE', 'The provider rejected this request as invalid; retrying would fail the same way');
    }
  }

  private async requeue(results: Array<Pick<EnrichmentResultDoc, '_id' | 'batchId' | 'provider'>>) {
    const ids = results.map((r) => r._id);
    await EnrichmentResult.updateMany(
      { _id: { $in: ids }, status: 'failed' },
      { $set: { status: 'queued', attempts: 0 }, $unset: { error: 1, nextAttemptAt: 1, reanalysis: 1 } },
    );
    await this.deps.queue.enqueue(results.map((r) => ({ resultId: String(r._id), batchId: r.batchId, provider: r.provider, attempt: 1 })));
    for (const batchId of new Set(results.map((r) => r.batchId))) await this.refreshBatch(batchId);
  }

  /** Load a batch for a change. Analysts may only change their own batches; admins any. */
  private async requireBatch(batchId: string, actor: Principal) {
    const batch = await Batch.findById(batchId, { status: 1, createdBy: 1 }).lean();
    if (!batch) throw new ApiError(404, 'NOT_FOUND', 'Batch not found');
    if (actor.role !== 'admin' && batch.createdBy?.id !== actor.id) {
      throw new ApiError(403, 'FORBIDDEN', 'Only the analyst who started this batch, or an admin, can change it');
    }
    return batch;
  }

  // ---------------------------------------------------------------- processing

  /** Run one provider lookup. Never throws: every outcome is recorded on the result. */
  async processLookup(job: LookupJob): Promise<ProcessOutcome> {
    const { registry, config, logger } = this.deps;
    // Atomically claim the lookup so a duplicate job can never call the provider twice.
    const claimed = await EnrichmentResult.findOneAndUpdate(
      { _id: job.resultId, status: 'queued' },
      { $set: { status: 'running' }, $inc: { attempts: 1 } },
      { returnDocument: 'after' },
    ).lean();
    if (!claimed) return { kind: 'done' };

    try {
      const batch = await Batch.findById(job.batchId, { status: 1, includeReanalysis: 1 }).lean();
      if (!batch || batch.status === 'cancelling' || batch.status === 'cancelled') {
        await EnrichmentResult.updateOne({ _id: claimed._id }, { $set: { status: 'cancelled' } });
        return { kind: 'done' };
      }

      const runtime = registry.get(job.provider);
      const name = runtime.adapter.name;
      if (runtime.state === 'disabled') {
        await this.fail(claimed._id, 'auth', `${name} is disabled on this server`);
        return { kind: 'done' };
      }

      // Take a key from the pool; this also counts the request against that key's limits.
      const grant = await this.keyService.acquire(job.provider);
      if (grant.kind === 'no_keys') {
        await this.fail(claimed._id, 'auth', `${name} has no usable API key; an administrator can add one on the Sources page, then retry`);
        return { kind: 'done' };
      }
      if (grant.kind === 'quota_exhausted') {
        await this.fail(
          claimed._id,
          'quota_exhausted',
          grant.keys > 1
            ? `Every ${name} API key used its daily quota; quotas reset at 00:00 UTC. Retry then, or add another key.`
            : `Daily quota of ${runtime.limits.dailyLimit} ${name} requests used up; it resets at 00:00 UTC. Retry then.`,
        );
        return { kind: 'done' };
      }
      if (grant.kind === 'rate_limited') {
        // Every key is at its per-minute limit: wait for the next window without using up an attempt.
        return this.postpone(claimed._id, grant.retryInMs, { pauseProvider: true });
      }

      const key = grant.key;
      const ctx = { apiKey: key.apiKey, http: runtime.http };
      const indicator = { value: claimed.value, type: claimed.type };
      const { pollMs, maxWaitMs } = config.enrichment.reanalysis;
      const wantsReanalysis = Boolean(batch.includeReanalysis && runtime.adapter.reanalyse);

      try {
        let finding: ProviderFinding;
        let reanalysisNote: string | null = null;

        if (wantsReanalysis && !claimed.reanalysis?.requestedAt) {
          // Phase 1: ask for a rescan, then come back for the fresh result (one request per pass).
          const request = await runtime.adapter.reanalyse!(indicator, ctx);
          if (request.kind === 'submitted') {
            return this.postpone(claimed._id, pollMs, { reanalysis: { requestedAt: new Date(), checks: 0 } });
          }
          finding = request.finding;
          reanalysisNote = `Not possible: ${name} has no record to rescan`;
        } else {
          finding = await runtime.adapter.lookup(indicator, ctx);
          if (claimed.reanalysis?.requestedAt) {
            // Phase 2: is the analysis newer than the request yet?
            const requestedAt = new Date(claimed.reanalysis.requestedAt).getTime();
            const analysedAt = finding.analysedAt ? Date.parse(finding.analysedAt) : NaN;
            const fresh = analysedAt >= requestedAt - REANALYSIS_CLOCK_SKEW_MS;
            const waited = Date.now() - requestedAt;
            if (!fresh && finding.outcome === 'found' && waited + pollMs <= maxWaitMs) {
              return this.postpone(claimed._id, pollMs, {
                reanalysis: { requestedAt: claimed.reanalysis.requestedAt, checks: (claimed.reanalysis.checks ?? 0) + 1 },
              });
            }
            reanalysisNote = fresh
              ? 'Fresh analysis (rescanned for this batch)'
              : `Requested, but ${name} had not finished within ${Math.max(1, Math.round(maxWaitMs / 60_000))} min; latest analysis shown`;
          }
        }

        if (reanalysisNote) finding = { ...finding, metrics: { ...finding.metrics, reanalysis: reanalysisNote } };
        const now = new Date();
        await EnrichmentResult.updateOne(
          { _id: claimed._id, status: 'running' },
          {
            $set: {
              status: 'completed',
              ...findingFields(finding),
              lookedUpAt: now,
              expiresAt: new Date(now.getTime() + config.enrichment.cacheTtlMs),
              cacheStatus: 'miss',
            },
            $unset: { error: 1, nextAttemptAt: 1 },
          },
        );
        if (finding.planDailyLimit) {
          await this.keyService
            .learnDailyLimit(key, finding.planDailyLimit)
            .catch((err: Error) => logger.warn({ provider: job.provider, err: err.message }, 'Could not store the reported daily limit'));
        }
        await this.checkNetwork(claimed, key);
        return { kind: 'done' };
      } catch (err) {
        const e = err instanceof ProviderError ? err : new ProviderError('provider_error', `Unexpected error: ${(err as Error).message}`);
        let kind = e.kind;
        const retryAfter = e.options.retryAfterMs;
        if (kind === 'rate_limited' && retryAfter !== undefined && retryAfter > QUOTA_RETRY_AFTER_MS) kind = 'quota_exhausted';

        // With several keys, a rejected, throttled or exhausted key is that key's problem: rotate.
        if (
          (kind === 'auth' || kind === 'rate_limited' || kind === 'quota_exhausted') &&
          (await this.rotateAway(key, kind, e.message, retryAfter))
        ) {
          logger.warn({ provider: job.provider, kind, keyId: key.id }, 'Key unavailable; lookup moved to another key');
          return this.postpone(claimed._id, 0, {});
        }

        if (isRetryableKind(kind) && claimed.attempts < config.enrichment.maxAttempts) {
          const delayMs = kind === 'rate_limited' ? (retryAfter ?? DEFAULT_RATE_LIMIT_WAIT_MS) : this.backoff(claimed.attempts);
          await EnrichmentResult.updateOne(
            { _id: claimed._id, status: 'running' },
            {
              $set: {
                status: 'queued',
                nextAttemptAt: new Date(Date.now() + delayMs),
                error: {
                  kind,
                  message: `${e.message}; retrying`,
                  at: new Date(),
                  ...(e.options.httpStatus ? { httpStatus: e.options.httpStatus } : {}),
                },
              },
            },
          );
          logger.warn({ provider: job.provider, kind, attempt: claimed.attempts, delayMs }, 'Lookup will be retried');
          return { kind: 'retry', delayMs, ...(kind === 'rate_limited' ? { pauseProviderMs: delayMs } : {}) };
        }
        await this.fail(claimed._id, kind, e.message, e.options.httpStatus);
        return { kind: 'done' };
      }
    } catch (err) {
      // Database or programming error: record it so the batch can still finish.
      logger.error({ provider: job.provider, err: (err as Error).message }, 'Lookup processing failed');
      await this.fail(claimed._id, 'provider_error', 'Internal error while processing this lookup').catch(() => {});
      return { kind: 'done' };
    } finally {
      await this.refreshBatch(job.batchId);
    }
  }

  /**
   * When several more addresses of the same network are waiting in this batch, answer for them with
   * one request where the provider allows it. Those that need more detail stay queued for their own
   * lookup. Only ever a shortcut: whatever goes wrong here, the normal lookups still run.
   */
  private async checkNetwork(looked: Pick<EnrichmentResultDoc, 'batchId' | 'provider' | 'type' | 'value'>, key: PoolKey) {
    const { registry, config, logger, queue } = this.deps;
    const { batchId, provider, type } = looked;
    const { adapter, http } = registry.get(provider);
    const network = adapter.network?.of({ value: looked.value, type });
    if (!adapter.network || !network) return;
    try {
      const waiting = await EnrichmentResult.find(
        { batchId, provider, type, status: 'queued', value: { $regex: `^${network.prefix.replaceAll('.', '\\.')}` } },
        { value: 1, attempts: 1 },
      ).lean();
      if (waiting.length < MIN_NETWORK_NEIGHBOURS) return;
      if (!(await this.keyService.acquireNetworkCheck(key))) return;
      if (!(await takeOnce(`network:${batchId}:${provider}:${network.cidr}`))) return;

      const findingFor = await adapter.network.check(network, { apiKey: key.apiKey, http });
      const now = new Date();
      const answered = waiting.flatMap((r) => {
        const finding = findingFor({ value: r.value, type });
        return finding ? [{ r, finding }] : [];
      });
      if (!answered.length) return;
      await EnrichmentResult.bulkWrite(
        answered.map(({ r, finding }) => ({
          updateOne: {
            // Another worker may have started this one in the meantime; its own result wins.
            filter: { _id: r._id, status: 'queued' },
            update: {
              $set: {
                status: 'completed',
                ...findingFields(finding),
                lookedUpAt: now,
                expiresAt: new Date(now.getTime() + config.enrichment.cacheTtlMs),
                cacheStatus: 'miss',
              },
              $unset: { error: 1, nextAttemptAt: 1 },
            },
          },
        })),
        { ordered: false },
      );
      await queue.settle(answered.map(({ r }) => ({ resultId: String(r._id), batchId, provider, attempt: r.attempts + 1 })));
      logger.debug({ provider, network: network.cidr, answered: answered.length }, 'Answered lookups with one network check');
    } catch (err) {
      const e = err instanceof ProviderError ? err : null;
      logger.warn(
        { provider, network: network.cidr, kind: e?.kind, err: (err as Error).message },
        'Network check failed; using single lookups',
      );
      if (!e) return;
      const quota = e.kind === 'rate_limited' ? (e.options.retryAfterMs ?? DEFAULT_RATE_LIMIT_WAIT_MS) : null;
      const pauseMs = quota ?? (e.retryable ? DEFAULT_RATE_LIMIT_WAIT_MS : NETWORK_CHECK_RETRY_MS);
      await this.keyService.pauseNetworkChecks(key, pauseMs).catch(() => {});
    }
  }

  /**
   * Read the evidence that costs extra requests (relations, community comments) for one indicator,
   * and keep it with the lookup. Steps already read are not repeated. Limits are respected and
   * nothing here ever fails the caller: what could not be read is recorded as missing.
   */
  async investigate(batchId: string, itemIndex: number, budgetMs = INVESTIGATION_BUDGET_MS): Promise<void> {
    const results = await EnrichmentResult.find({ batchId, itemIndex, status: 'completed', outcome: 'found' }).lean();
    await Promise.all(
      results.map(async (result) => {
        const { adapter, state, http } = this.deps.registry.get(result.provider);
        if (state !== 'ready' || !adapter.investigation) return;
        const done = new Set(result.investigated?.done ?? []);
        const steps = adapter.investigation({ value: result.value, type: result.type }).filter((s) => !done.has(s.id));
        if (!steps.length) return;

        const found = new Map<string, EvidenceSection[]>();
        const deadline = new Promise<void>((resolve) => setTimeout(resolve, budgetMs).unref());
        await Promise.race([
          deadline,
          Promise.all(
            steps.map(async (step) => {
              const sections = await this.investigationStep(result.provider, step, http);
              if (sections) found.set(step.id, sections);
            }),
          ),
        ]);
        // Copied now: a step that finishes after the deadline must not change what is stored.
        const read = steps.filter((s) => found.has(s.id));
        const evidence = read.flatMap((s) => found.get(s.id)!);
        const missing = steps.filter((s) => !read.includes(s)).map((s) => s.label);
        await EnrichmentResult.updateOne(
          // Two people can ask at once; only the first one's copy is added.
          {
            _id: result._id,
            ...(result.investigated ? { 'investigated.at': result.investigated.at } : { investigated: { $exists: false } }),
          },
          {
            $set: { investigated: { at: new Date(), done: [...done, ...read.map((s) => s.id)], missing } },
            ...(evidence.length ? { $push: { evidence: { $each: evidence } } } : {}),
          },
        );
      }),
    );
  }

  /** The step's evidence (possibly none), or null when it should be tried again another time. */
  private async investigationStep(
    provider: ProviderId,
    step: InvestigationStep,
    http: Parameters<InvestigationStep['run']>[0]['http'],
  ): Promise<EvidenceSection[] | null> {
    try {
      const grant = await this.keyService.acquire(provider);
      if (grant.kind !== 'granted') return null;
      try {
        return await step.run({ apiKey: grant.key.apiKey, http });
      } catch (err) {
        if (!(err instanceof ProviderError)) throw err;
        // 403: this plan does not include the data. The key itself is fine, and asking again would not help.
        if (err.options.httpStatus === 403 || err.kind === 'invalid_request') return [];
        if (err.kind === 'rate_limited') await this.keyService.pauseKey(grant.key, err.options.retryAfterMs ?? DEFAULT_RATE_LIMIT_WAIT_MS);
        this.deps.logger.warn({ provider, step: step.id, kind: err.kind }, 'Extra evidence could not be read');
        return null;
      }
    } catch (err) {
      this.deps.logger.error({ provider, step: step.id, err: (err as Error).message }, 'Reading extra evidence failed');
      return null;
    }
  }

  /**
   * Hand a claimed lookup back to the queue without spending an attempt: waiting for a
   * rate-limit window, for a reanalysis to finish, or for another key.
   */
  private async postpone(
    id: Types.ObjectId,
    delayMs: number,
    opts: { pauseProvider?: boolean; reanalysis?: { requestedAt: Date; checks: number } },
  ): Promise<ProcessOutcome> {
    await EnrichmentResult.updateOne(
      { _id: id, status: 'running' },
      {
        $set: {
          status: 'queued',
          nextAttemptAt: new Date(Date.now() + delayMs),
          ...(opts.reanalysis ? { reanalysis: opts.reanalysis } : {}),
        },
        $inc: { attempts: -1 },
      },
    );
    return { kind: 'retry', delayMs, ...(opts.pauseProvider && delayMs > 0 ? { pauseProviderMs: delayMs } : {}) };
  }

  /** Take a failing key out of rotation when other keys can carry on. False when it is the only one. */
  private async rotateAway(key: PoolKey, kind: ErrorKind, message: string, retryAfter: number | undefined): Promise<boolean> {
    const pool = await this.keyService.pool(key.provider);
    if (pool.length < 2) return false;
    if (kind === 'auth') await this.keyService.markRejected(key, message);
    else
      await this.keyService.pauseKey(key, kind === 'quota_exhausted' ? msUntilUtcMidnight() : (retryAfter ?? DEFAULT_RATE_LIMIT_WAIT_MS));
    return true;
  }

  private backoff(attempt: number): number {
    const base = this.deps.config.enrichment.retryBaseDelayMs * 2 ** Math.max(0, attempt - 1);
    return Math.round(Math.min(base, MAX_BACKOFF_MS) * (0.75 + Math.random() * 0.5));
  }

  private async fail(id: Types.ObjectId, kind: ErrorKind, message: string, httpStatus?: number) {
    await EnrichmentResult.updateOne(
      { _id: id },
      { $set: { status: 'failed', error: { kind, message, at: new Date(), ...(httpStatus ? { httpStatus } : {}) } } },
    );
  }

  // ---------------------------------------------------------------- maintenance

  /** After a restart: resume lookups that were queued or cut off mid-request. */
  async recoverInterrupted() {
    await EnrichmentResult.updateMany({ status: 'running' }, { $set: { status: 'queued' } });
    const active = await Batch.find({ status: { $in: ['queued', 'running', 'cancelling'] } }, { _id: 1, status: 1 }).lean();
    for (const batch of active) {
      if (batch.status === 'cancelling') {
        await EnrichmentResult.updateMany({ batchId: batch._id, status: 'queued' }, { $set: { status: 'cancelled' } });
      } else {
        const pending = await EnrichmentResult.find({ batchId: batch._id, status: 'queued' }, { _id: 1, provider: 1, attempts: 1 }).lean();
        await this.deps.queue.enqueue(
          pending.map((r) => ({ resultId: String(r._id), batchId: batch._id, provider: r.provider, attempt: r.attempts + 1 })),
        );
        if (pending.length) this.deps.logger.info({ batchId: batch._id, lookups: pending.length }, 'Resumed unfinished lookups');
      }
      await this.refreshBatch(batch._id);
    }
  }

  /** Safety net: re-derive status for every active batch. */
  async sweep() {
    const active = await Batch.find({ status: { $in: ['queued', 'running', 'cancelling'] } }, { _id: 1 }).lean();
    for (const b of active) await this.refreshBatch(b._id);
  }

  async purgeExpired(now = new Date()) {
    const { days, auditDays } = this.deps.config.retention;
    const cutoff = new Date(now.getTime() - days * 86_400_000);
    try {
      const old = await Batch.find({ createdAt: { $lt: cutoff } }, { _id: 1 }).lean();
      const ids = old.map((b) => b._id);
      for (const id of ids) await this.deps.queue.cancelBatch(id);
      const [results, batches, indicators, auditEvents] = await Promise.all([
        EnrichmentResult.deleteMany({ $or: [{ batchId: { $in: ids } }, { createdAt: { $lt: cutoff } }] }),
        Batch.deleteMany({ _id: { $in: ids } }),
        Indicator.deleteMany({ lastSeenAt: { $lt: cutoff } }),
        AuditEvent.deleteMany({ at: { $lt: new Date(now.getTime() - auditDays * 86_400_000) } }),
        ProviderUsage.deleteMany({ day: { $lt: new Date(now.getTime() - 7 * 86_400_000).toISOString().slice(0, 10) } }),
        AiExplanation.deleteMany({ $or: [{ batchId: { $in: ids } }, { createdAt: { $lt: cutoff } }] }),
      ]);
      if (batches.deletedCount || results.deletedCount || indicators.deletedCount) {
        await audit(this.deps.logger, 'retention.purge', null, undefined, {
          batches: batches.deletedCount,
          lookups: results.deletedCount,
          indicators: indicators.deletedCount,
          auditEvents: auditEvents.deletedCount,
          retentionDays: days,
        });
      }
      return { batches: batches.deletedCount, lookups: results.deletedCount, indicators: indicators.deletedCount };
    } catch (err) {
      this.deps.logger.error({ err: (err as Error).message }, 'Retention purge failed');
      return { batches: 0, lookups: 0, indicators: 0 };
    }
  }

  /**
   * Advance a database-backed queue for up to `budgetMs` (serverless hosting) and run
   * the hourly retention purge. Returns null for queues that process on their own.
   */
  async tick(budgetMs: number) {
    const { queue } = this.deps;
    if (!queue.drain) return null;
    // Another instance may have added or removed keys: run at the current pool's limits.
    await this.refreshProviders();
    const result = await queue.drain(budgetMs);
    if (await acquireLock('retention-purge', RETENTION_INTERVAL_MS)) await this.purgeExpired();
    return result;
  }

  /** Test every usable key of a provider with one harmless request each. */
  async testProvider(id: ProviderId, actor: Principal) {
    await this.refreshProviders();
    const runtime = this.deps.registry.get(id);
    const pool = runtime.state === 'ready' ? await this.keyService.pool(id) : [];
    if (pool.length === 0) {
      return {
        ok: false,
        state: runtime.state,
        message: `${runtime.adapter.name} is ${runtime.state === 'ready' ? 'unconfigured' : runtime.state}`,
      };
    }
    const started = Date.now();
    const results: Array<{ key: PoolKey; ok: boolean; message: string; kind?: string }> = [];
    for (const key of pool) results.push({ key, ...(await this.keyService.test(key.id, actor)) });
    await this.refreshProviders();
    const ms = Date.now() - started;
    const failed = results.filter((r) => !r.ok);
    if (results.length === 1) {
      const only = results[0]!;
      return { ok: only.ok, state: runtime.state, message: only.message, ms, ...(only.kind ? { kind: only.kind } : {}) };
    }
    if (failed.length === 0) return { ok: true, state: runtime.state, message: `All ${results.length} keys work.`, ms };
    return {
      ok: false,
      state: runtime.state,
      ...(failed[0]!.kind ? { kind: failed[0]!.kind } : {}),
      message: `${results.length - failed.length} of ${results.length} keys work. ${failed.map((f) => `${f.key.label}: ${f.message}`).join(' ')}`,
      ms,
    };
  }
}
