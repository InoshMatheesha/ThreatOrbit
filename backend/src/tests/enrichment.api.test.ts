import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Types } from 'mongoose';
import { describe, expect, it } from 'vitest';
import { EnrichmentResult } from '../models/index.js';
import { ProviderError } from '../providers/types.js';
import { useTestDatabase } from './db.js';
import { enrichmentHarness, fakeAdapter, finding, signedInAgent, waitFor } from './helpers.js';
import { binary, sheetRows, XLSX_HEADER } from './xlsx.js';

useTestDatabase();

const SECRETS = ['test-vt-key-SECRET', 'test-abuse-key-SECRET'];

function adapters() {
  const vt = fakeAdapter('virustotal', ['ipv4', 'domain', 'url'], async ({ value }) =>
    value === '45.33.32.156'
      ? finding({
          verdict: 'malicious',
          summary: '9/90 engines malicious',
          detections: { malicious: 9, suspicious: 0, harmless: 50, undetected: 31, total: 90 },
        })
      : finding({
          summary: '0/90 engines malicious',
          detections: { malicious: 0, suspicious: 0, harmless: 60, undetected: 30, total: 90 },
        }),
  );
  const ab = fakeAdapter('abuseipdb', ['ipv4'], async ({ value }) => {
    if (value === '1.1.1.1') throw new ProviderError('timeout', 'AbuseIPDB did not respond within 15s');
    return finding({ abuseConfidence: 0, metrics: { totalReports: 0, domain: value === '45.33.32.156' ? 'linode.com' : '' } });
  });
  return [vt, ab];
}

type Agent = Awaited<ReturnType<typeof signedInAgent>>['agent'];

async function createBatch(agent: Agent, text: string, extra: Record<string, unknown> = {}) {
  const res = await agent.post('/api/batches').send({ text, acknowledgeThirdPartySharing: true, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data as { id: string };
}

describe('enrichment API', () => {
  it('runs a batch end to end: create, progress, filtered results, detail', async () => {
    const h = await enrichmentHarness(adapters(), { LOOKUP_MAX_ATTEMPTS: '1' });
    const { agent } = await signedInAgent(h.app, 'admin');
    const { id } = await createBatch(agent, '45.33.32.156\n8.8.8.8\n1.1.1.1\nexample.com\n10.0.0.1\ngarbage');
    await h.queue.idle();

    const batch = await agent.get(`/api/batches/${id}`);
    expect(batch.body.data).toMatchObject({
      status: 'completed_with_errors',
      terminal: true,
      counters: { total: 7, completed: 6, failed: 1 },
      // 1.1.1.1 is Low: VirusTotal has a record with no detections; the AbuseIPDB timeout is not counted.
      summary: { risk: { high: 1, low: 3, unknown: 1 } },
    });
    expect(batch.body.data.items).toBeUndefined();
    expect(batch.body.data.createdBy).toMatchObject({ name: 'Ada Admin' });

    const high = await agent.get(`/api/batches/${id}/results?risk=high`);
    expect(high.body.data.map((i: { value: string }) => i.value)).toEqual(['45.33.32.156']);
    expect(high.body.data[0].risk.disagreement.summary).toMatch(
      /Fake virustotal flag this indicator, while Fake abuseipdb report no detections/,
    );

    const failures = await agent.get(`/api/batches/${id}/results?status=has_failures`);
    expect(failures.body.data.map((i: { value: string }) => i.value)).toEqual(['1.1.1.1']);
    expect(failures.body.data[0].results.abuseipdb).toMatchObject({ status: 'failed', error: { kind: 'timeout' } });

    const domains = await agent.get(`/api/batches/${id}/results?type=domain&q=example`);
    expect(domains.body.meta.total).toBe(1);
    expect(domains.body.data[0].results.abuseipdb).toBeUndefined(); // unsupported type: no lookup

    const page = await agent.get(`/api/batches/${id}/results?pageSize=2&page=2&sort=value&order=asc`);
    expect(page.body.meta).toMatchObject({ total: 5, page: 2, pageSize: 2 });

    const detail = await agent.get(`/api/batches/${id}/items/0`);
    expect(detail.body.data).toMatchObject({ value: '45.33.32.156', lines: [1], originals: ['45.33.32.156'] });
    await h.service.stop();
  });

  it('requires acknowledging third-party sharing', async () => {
    const h = await enrichmentHarness(adapters());
    const { agent } = await signedInAgent(h.app, 'admin');
    const res = await agent.post('/api/batches').send({ text: '8.8.8.8' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('ACKNOWLEDGEMENT_REQUIRED');
    await h.service.stop();
  });

  it('accepts file uploads for batch creation', async () => {
    const h = await enrichmentHarness(adapters());
    const { agent } = await signedInAgent(h.app, 'admin');
    const res = await agent
      .post('/api/batches')
      .field('acknowledgeThirdPartySharing', 'true')
      .field('label', 'phishing wave')
      .attach('file', Buffer.from('ioc\n8.8.8.8\nexample.com\n'), { filename: 'iocs.csv', contentType: 'text/csv' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ label: 'phishing wave', source: { kind: 'file', name: 'iocs.csv' }, totals: { indicators: 2 } });
    await h.queue.idle();
    await h.service.stop();
  });

  it('asks only the chosen sources', async () => {
    const [vt, ab] = adapters();
    const h = await enrichmentHarness([vt!, ab!]);
    const { agent } = await signedInAgent(h.app);
    const { id } = await createBatch(agent, '8.8.8.8\nexample.com', { providers: ['abuseipdb'], includeReanalysis: true });
    await h.queue.idle();
    expect(vt!.calls).toEqual([]);
    expect(ab!.calls).toEqual(['8.8.8.8']);

    const batch = (await agent.get(`/api/batches/${id}`)).body.data;
    expect(batch.counters.total).toBe(1);
    // Reanalysis is a VirusTotal feature, so it does not apply here.
    expect(batch.includeReanalysis).toBe(false);
    expect(batch.providers.map((p: { id: string; state: string }) => [p.id, p.state])).toEqual([
      ['virustotal', 'skipped'],
      ['abuseipdb', 'ready'],
    ]);

    const upload = await agent
      .post('/api/batches')
      .field('acknowledgeThirdPartySharing', 'true')
      .field('providers', 'virustotal,abuseipdb')
      .attach('file', Buffer.from('ioc\n9.9.9.9\n'), { filename: 'iocs.csv', contentType: 'text/csv' });
    expect(upload.status).toBe(201);
    expect(upload.body.data.counters.total).toBe(2);
    await h.queue.idle();

    const send = (text: string, providers: unknown) =>
      agent.post('/api/batches').send({ text, providers, acknowledgeThirdPartySharing: true });
    expect((await send('8.8.8.8', [])).status).toBe(400);
    expect((await send('8.8.8.8', ['nope'])).status).toBe(400);
    // AbuseIPDB only knows IPs.
    expect((await send('example.com', ['abuseipdb'])).body.error.code).toBe('NOTHING_TO_ENRICH');
    // OTX is not set up in this harness.
    const notReady = await send('8.8.8.8', ['virustotal', 'otx']);
    expect([notReady.status, notReady.body.error.code]).toEqual([409, 'PROVIDER_NOT_READY']);
    await h.service.stop();
  });

  it('retries a failed lookup through the API', async () => {
    const h = await enrichmentHarness(adapters(), { LOOKUP_MAX_ATTEMPTS: '1' });
    const { agent } = await signedInAgent(h.app, 'admin');
    const { id } = await createBatch(agent, '1.1.1.1');
    await h.queue.idle();
    const failed = (await EnrichmentResult.findOne({ batchId: id, status: 'failed' }).lean())!;

    const ok = await agent.post(`/api/results/${failed._id}/retry`);
    expect(ok.status).toBe(202);
    await h.queue.idle();
    // Still times out, so it fails again, but it was genuinely re-run.
    expect(await EnrichmentResult.findById(failed._id).lean()).toMatchObject({ status: 'failed', attempts: 1 });

    const bulk = await agent.post(`/api/batches/${id}/retry-failed`);
    expect(bulk.body.data).toEqual({ requeued: 1 });
    await h.queue.idle();

    expect((await agent.post('/api/results/not-an-id/retry')).status).toBe(400);
    await h.service.stop();
  });

  it('exports Excel and JSON correctly', async () => {
    const h = await enrichmentHarness(adapters());
    const { agent } = await signedInAgent(h.app, 'admin');
    const { id } = await createBatch(agent, '45.33.32.156\nexample.com');
    await h.queue.idle();

    const xlsx = await agent.get(`/api/exports/${id}?format=xlsx`).buffer().parse(binary);
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers['content-type']).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(xlsx.headers['content-disposition']).toBe('attachment; filename="ThreatOrbit_0001.xlsx"');
    expect(sheetRows(xlsx.body)).toEqual([
      XLSX_HEADER,
      ['IP ADDRESSES  (1)'],
      // OTX is not in this harness, and the fake VirusTotal records no Sophos verdict.
      ['45.33.32.156', '9 / 90', 'N/A', 0, 'linode.com', 'N/A'],
      ['DOMAINS  (1)'],
      // AbuseIPDB does not cover domains.
      ['example.com', '0 / 90', 'N/A', 'N/A', 'N/A', 'Clean'],
    ]);

    const json = await agent.get(`/api/exports/${id}?format=json`);
    const body = JSON.parse(json.text);
    expect(body.batch).toMatchObject({ id, createdBy: { name: 'Ada Admin' } });
    expect(body.indicators).toHaveLength(2);
    expect(body.indicators[0].risk.level).toBe('high');

    expect((await agent.get(`/api/exports/${id}?format=xml`)).status).toBe(400);
    expect((await agent.get('/api/audit')).body.data.filter((e: { action: string }) => e.action === 'export.download')).toHaveLength(2);
    await h.service.stop();
  });

  it('numbers Excel files per batch and keeps the number on repeat downloads', async () => {
    const h = await enrichmentHarness(adapters());
    const { agent } = await signedInAgent(h.app, 'admin');
    const { id: first } = await createBatch(agent, '8.8.8.8');
    const { id: second } = await createBatch(agent, 'example.com');
    await h.queue.idle();
    const name = async (id: string) => (await agent.get(`/api/exports/${id}`)).headers['content-disposition'];

    // Two first downloads at the same moment still agree on one name.
    const [a, b] = await Promise.all([name(first), name(first)]);
    expect(a).toMatch(/^attachment; filename="ThreatOrbit_000[12]\.xlsx"$/);
    expect(b).toBe(a);
    expect(await name(first)).toBe(a);
    const other = await name(second);
    expect(other).toMatch(/^attachment; filename="ThreatOrbit_\d{4}\.xlsx"$/);
    expect(other).not.toBe(a);
    await h.service.stop();
  });

  it('streams progress over Server-Sent Events until the batch is done', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const vt = fakeAdapter('virustotal', ['ipv4'], async () => {
      await gate;
      return finding();
    });
    const h = await enrichmentHarness([vt]);
    const { agent, user } = await signedInAgent(h.app, 'admin');
    const { id } = await createBatch(agent, '8.8.8.8');
    const token = await h.auth.createSession(new Types.ObjectId(user.id), {});
    const server = http.createServer(h.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;

    const events: string[] = [];
    const finished = new Promise<void>((resolve) => {
      http.get(`http://127.0.0.1:${port}/api/batches/${id}/events`, { headers: { cookie: `tih_session=${token}` } }, (res) => {
        expect(res.headers['content-type']).toMatch(/text\/event-stream/);
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          for (const m of chunk.matchAll(/^event: (\w+)$/gm)) events.push(m[1]!);
        });
        res.on('end', () => resolve());
      });
    });
    await waitFor(() => events.includes('progress'));
    release();
    await finished;
    expect(events.at(-1)).toBe('done');
    server.close();
    await h.service.stop();
  });

  it('deletes a batch, and all history only with explicit confirmation', async () => {
    const h = await enrichmentHarness(adapters());
    const { agent } = await signedInAgent(h.app, 'admin');
    const a = await createBatch(agent, '8.8.8.8');
    const b = await createBatch(agent, 'example.com');
    await h.queue.idle();

    expect((await agent.delete(`/api/batches/${a.id}`)).status).toBe(204);
    expect((await agent.get(`/api/batches/${a.id}`)).status).toBe(404);
    expect(await EnrichmentResult.countDocuments({ batchId: a.id })).toBe(0);

    expect((await agent.delete('/api/batches').send({})).status).toBe(400);
    const all = await agent.delete('/api/batches').send({ confirm: 'DELETE ALL' });
    expect(all.body.data).toMatchObject({ batches: 1 });
    expect((await agent.get(`/api/batches/${b.id}`)).status).toBe(404);
    const list = await agent.get('/api/batches');
    expect(list.body.meta.total).toBe(0);
    await h.service.stop();
  });

  it('lists batch history newest first', async () => {
    const h = await enrichmentHarness(adapters());
    const { agent } = await signedInAgent(h.app, 'admin');
    const first = await createBatch(agent, '8.8.8.8', { label: 'first' });
    const second = await createBatch(agent, 'example.com', { label: 'second' });
    await h.queue.idle();
    const res = await agent.get('/api/batches?pageSize=10');
    expect(res.body.data.map((b: { id: string }) => b.id)).toEqual([second.id, first.id]);
    expect(res.body.data[0].items).toBeUndefined();
    await h.service.stop();
  });

  it('reports provider state and usage but never secrets', async () => {
    const h = await enrichmentHarness(adapters());
    const { agent } = await signedInAgent(h.app, 'admin');
    await createBatch(agent, '8.8.8.8');
    await h.queue.idle();
    const res = await agent.get('/api/providers');
    expect(res.status).toBe(200);
    const vt = res.body.data.find((p: { id: string }) => p.id === 'virustotal');
    expect(vt).toMatchObject({ state: 'ready', usedToday: 1, credentialEnv: null });
    expect(res.body.meta.queueMode).toBe('memory');

    // Sweep every read endpoint for leaked credentials.
    const batches = await agent.get('/api/batches');
    const id = batches.body.data[0].id;
    const paths = [
      '/api/providers',
      '/api/health',
      '/api/batches',
      `/api/batches/${id}`,
      `/api/batches/${id}/results`,
      `/api/batches/${id}/items/0`,
      `/api/exports/${id}?format=json`,
      `/api/exports/${id}?format=xlsx`,
      '/api/audit',
    ];
    const bodies = await Promise.all(paths.map((p) => agent.get(p)));
    bodies.forEach((r, i) => {
      for (const s of SECRETS) expect(r.text, paths[i]).not.toContain(s);
    });
    await h.service.stop();
  });

  it('tests a provider key on request and rate-limits repeated tests', async () => {
    const vt = fakeAdapter('virustotal', ['ipv4'], async () => finding({ summary: '0/90 engines malicious' }));
    const h = await enrichmentHarness([vt]);
    const { agent } = await signedInAgent(h.app, 'admin');
    const ok = await agent.post('/api/providers/virustotal/test');
    expect(ok.body.data).toMatchObject({ ok: true, message: 'Key works. Test lookup of 8.8.8.8: 0/90 engines malicious' });
    expect((await agent.post('/api/providers/virustotal/test')).status).toBe(429);
    const unconfigured = await agent.post('/api/providers/otx/test');
    expect(unconfigured.status).toBe(500); // otx adapter is not registered in this harness
    await h.service.stop();
  });

  it('cancels a running batch through the API', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const vt = fakeAdapter(
      'virustotal',
      ['ipv4'],
      async () => {
        await gate;
        return finding();
      },
      { concurrency: 1 },
    );
    const h = await enrichmentHarness([vt]);
    const { agent } = await signedInAgent(h.app, 'admin');
    const { id } = await createBatch(agent, '1.1.1.1\n8.8.8.8');
    await waitFor(async () => (await EnrichmentResult.countDocuments({ status: 'running' })) === 1);
    const res = await agent.post(`/api/batches/${id}/cancel`);
    expect(res.body.data.status).toBe('cancelling');
    release();
    await h.queue.idle();
    expect((await agent.get(`/api/batches/${id}`)).body.data.status).toBe('cancelled');
    expect((await agent.post(`/api/batches/${id}/cancel`)).status).toBe(409);
    await h.service.stop();
  });
});
