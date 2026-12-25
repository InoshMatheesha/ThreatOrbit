import { describe, expect, it } from 'vitest';
import { EnrichmentResult } from '../models/index.js';
import { parseIndicators } from '../parser/index.js';
import { abuseIpdb } from '../providers/adapters/abuseipdb.js';
import { ProviderError, type NetworkCheck } from '../providers/types.js';
import type { Principal } from '../services/authService.js';
import { useTestDatabase } from './db.js';
import { enrichmentHarness, fakeAdapter, finding, signedInAgent, type LookupImpl } from './helpers.js';

useTestDatabase();

const ADMIN: Principal = { id: 'u1', email: 'a@example.com', name: 'Ada', role: 'admin' };
const lookupDone: LookupImpl = async () => finding({ summary: 'single lookup' });

/** AbuseIPDB double whose network check reports the given addresses as reported (null: own lookup). */
function networked(check: NetworkCheck['check'], limits = {}, lookup = lookupDone) {
  const ab = fakeAdapter('abuseipdb', ['ipv4'], lookup, { concurrency: 1, ...limits });
  const networks: string[] = [];
  ab.network = {
    of: abuseIpdb.network!.of,
    check: (network, ctx) => {
      networks.push(network.cidr);
      return check(network, ctx);
    },
  };
  return { ab, networks };
}
const allUnreported: NetworkCheck['check'] = async () => () => finding({ summary: 'network check' });

type Harness = Awaited<ReturnType<typeof enrichmentHarness>>;
async function run(h: Harness, text: string) {
  const batch = await h.service.createBatch(parseIndicators(text), { actor: ADMIN, source: { kind: 'text' } });
  await h.queue.idle();
  return batch._id;
}
const ips = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}.${i + 1}`);

describe('network checks', () => {
  it('answers a whole /24 with one lookup, one network check and one lookup per reported address', async () => {
    const { ab, networks } = networked(
      async () =>
        ({ value }) =>
          value === '45.33.32.7' ? null : finding({ summary: 'network check' }),
    );
    const h = await enrichmentHarness([ab]);
    const id = await run(h, [...ips('45.33.32', 50), '8.8.8.8'].join('\n'));

    expect(networks).toEqual(['45.33.32.0/24']); // 8.8.8.8 is alone in its network
    expect(ab.calls.sort()).toEqual(['45.33.32.1', '45.33.32.7', '8.8.8.8']);
    expect(await EnrichmentResult.countDocuments({ batchId: id, status: 'completed' })).toBe(51);
    expect(await EnrichmentResult.countDocuments({ batchId: id, summary: 'network check' })).toBe(48);
  });

  it('does not spend rate-limit slots or daily checks on the addresses it answered', async () => {
    // Room for exactly one lookup and one network check this minute, and one check today.
    const { ab } = networked(allUnreported, { requestsPerMinute: 2, dailyLimit: 1 });
    const h = await enrichmentHarness([ab]);
    const id = await run(h, ips('45.33.32', 200).join('\n'));
    expect(ab.calls).toHaveLength(1);
    expect(await EnrichmentResult.countDocuments({ batchId: id, status: 'completed' })).toBe(200);
  });

  it('does not mix up networks that only look alike', async () => {
    const { ab, networks } = networked(allUnreported);
    const h = await enrichmentHarness([ab]);
    await run(h, [...ips('45.33.3', 5), ...ips('45.33.32', 2)].join('\n'));
    expect(networks).toEqual(['45.33.3.0/24']);
    expect(ab.calls.sort()).toEqual(['45.33.3.1', '45.33.32.1', '45.33.32.2']);
  });

  it('falls back to single lookups, and stops trying, when the plan refuses network checks', async () => {
    const { ab, networks } = networked(async () => {
      throw new ProviderError('invalid_request', 'HTTP 402', { httpStatus: 402 });
    });
    const h = await enrichmentHarness([ab]);
    const id = await run(h, [...ips('45.33.32', 6), ...ips('45.33.33', 6)].join('\n'));
    expect(networks).toHaveLength(1);
    expect(ab.calls).toHaveLength(12);
    expect(await EnrichmentResult.countDocuments({ batchId: id, status: 'completed' })).toBe(12);
  });
});

describe('daily limit of the plan', () => {
  const reports =
    (planDailyLimit: number): LookupImpl =>
    async () =>
      finding({ planDailyLimit });

  it('is taken from the provider, so a paid key is used in full', async () => {
    const ab = fakeAdapter('abuseipdb', ['ipv4'], reports(10_000), { dailyLimit: 2, concurrency: 1 });
    const h = await enrichmentHarness([ab]);
    const id = await run(h, ips('45.33.32', 5).join('\n'));
    expect(await EnrichmentResult.countDocuments({ batchId: id, status: 'completed' })).toBe(5);
    expect((await h.service.keyService.list())[0]!.effectiveLimits.dailyLimit).toBe(10_000);
  });

  it('does not replace a limit an administrator set', async () => {
    const ab = fakeAdapter('abuseipdb', ['ipv4'], reports(10_000), { concurrency: 1 });
    const h = await enrichmentHarness([ab], { ABUSEIPDB_DAILY_LIMIT: '2' });
    const id = await run(h, ips('45.33.32', 5).join('\n'));
    expect(await EnrichmentResult.countDocuments({ batchId: id, status: 'completed' })).toBe(2);
    expect(await EnrichmentResult.countDocuments({ batchId: id, 'error.kind': 'quota_exhausted' })).toBe(3);
  });
});

describe('results pages', () => {
  it('returns the same rows whether or not the text of every lookup was read', async () => {
    const ab = fakeAdapter('abuseipdb', ['ipv4'], async ({ value }) => {
      const score = Number(value.split('.')[3]) * 3;
      return finding({ abuseConfidence: score, verdict: score > 74 ? 'malicious' : 'suspicious', summary: `score ${score}` });
    });
    const h = await enrichmentHarness([ab]);
    const id = await run(h, [...ips('45.33.32', 30), '10.0.0.1'].join('\n'));
    const { agent } = await signedInAgent(h.app);
    for (const page of [1, 2, 4]) {
      const url = `/api/batches/${id}/results?pageSize=10&page=${page}`;
      const plain = await agent.get(url);
      const searched = await agent.get(`${url}&q=.`); // every indicator contains a dot
      expect(plain.status).toBe(200);
      expect(plain.body).toEqual(searched.body);
      expect(plain.body.data).toHaveLength(page === 4 ? 1 : 10);
    }
  });
});
