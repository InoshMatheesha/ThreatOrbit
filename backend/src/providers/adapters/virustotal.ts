import {
  ProviderError,
  type EvidenceSection,
  type InvestigationStep,
  type LookupContext,
  type ProviderAdapter,
  type ProviderFinding,
  type Verdict,
} from '../types.js';
import { arr, compact, detectionsFrom, num, obj, section, str, strings, tally, unixToIso, type Json } from '../util.js';

const BASE = 'https://www.virustotal.com/api/v3';

/** VirusTotal URL identifier: unpadded base64url of the URL (GET only, never a submission). */
export function vtUrlId(url: string): string {
  return Buffer.from(url).toString('base64url');
}

function pathFor(type: string, value: string): { api: string; gui: string } {
  switch (type) {
    case 'ipv4':
    case 'ipv6':
      return { api: `ip_addresses/${encodeURIComponent(value)}`, gui: 'ip-address' };
    case 'domain':
      return { api: `domains/${encodeURIComponent(value)}`, gui: 'domain' };
    case 'url':
      return { api: `urls/${vtUrlId(value)}`, gui: 'url' };
    default:
      return { api: `files/${value}`, gui: 'file' };
  }
}

/**
 * What the Sophos engine said, read from the engine list VirusTotal already returns (no extra request).
 * Shown only for malicious results, where "did Sophos catch it?" is the follow-up question.
 */
export function sophosVerdict(results: unknown): string {
  const engines = Object.entries(obj(results));
  const entry = engines.find(([name]) => name.toLowerCase() === 'sophos') ?? engines.find(([name]) => /^sophos/i.test(name));
  if (!entry) return 'Sophos did not scan this';
  const { category, result } = obj(entry[1]);
  if (category === 'malicious' || category === 'suspicious')
    return typeof result === 'string' && result ? `Detected: ${result}` : 'Detected';
  if (category === 'harmless' || category === 'undetected') return 'Not detected';
  return 'Sophos gave no result';
}

/** What each engine that flagged the indicator called it. */
function flaggedBy(results: unknown): Array<{ engine: string; label: string }> {
  return Object.entries(obj(results)).flatMap(([engine, value]) => {
    const { category, result } = obj(value);
    return category === 'malicious' || category === 'suspicious' ? [{ engine, label: str(result) ?? String(category) }] : [];
  });
}

/** Everything the report itself says about why the indicator was flagged (no extra request). */
function reportEvidence(attrs: Json, flagged: ReturnType<typeof flaggedBy>): EvidenceSection[] {
  const rules = [
    ...arr(attrs.crowdsourced_yara_results)
      .map(obj)
      .map((r) => [str(r.rule_name), str(r.description)]),
    ...arr(attrs.sigma_analysis_results)
      .map(obj)
      .map((r) => [str(r.rule_title), str(r.rule_description)]),
    ...arr(attrs.crowdsourced_ids_results)
      .map(obj)
      .map((r) => [str(r.rule_msg), str(r.rule_category)]),
  ];
  return [
    ...section(
      'Detections by engine',
      flagged.map((f) => `${f.engine}: ${f.label}`),
      40,
    ),
    ...section('File names seen', strings(attrs.names)),
    ...section(
      'Sandbox results',
      Object.entries(obj(attrs.sandbox_verdicts)).map(([name, value]) => {
        const v = obj(value);
        const labels = [...new Set([...strings(v.malware_names), ...strings(v.malware_classification)])].join(', ');
        return `${name}: ${str(v.category) ?? 'no verdict'}${labels ? ` (${labels})` : ''}`;
      }),
    ),
    ...section(
      'Detection rules matched',
      rules.map((parts) => parts.filter(Boolean).join(': ')),
    ),
    ...section(
      'Context from researchers',
      arr(attrs.crowdsourced_context)
        .map(obj)
        .map((c) => [str(c.source), str(c.title), str(c.details)].filter(Boolean).join(': ')),
    ),
  ];
}

const dayOf = (unix: unknown) => unixToIso(unix)?.slice(0, 10);

function describeFile(entry: Json): string {
  const a = obj(entry.attributes);
  const d = detectionsFrom(obj(a.last_analysis_stats));
  const label = str(obj(a.popular_threat_classification).suggested_threat_label);
  const name = str(a.meaningful_name) ?? strings(a.names)[0] ?? String(entry.id ?? 'unnamed file');
  return `${name}: ${d.malicious}/${d.total} engines malicious${label ? `, ${label}` : ''}`;
}

export const virusTotal: ProviderAdapter = {
  id: 'virustotal',
  name: 'VirusTotal',
  description: 'Multi-engine detections, reputation and context for IPs, domains, URLs and file hashes',
  supports: ['ipv4', 'ipv6', 'domain', 'url', 'md5', 'sha1', 'sha256'],
  credentialEnv: 'VIRUSTOTAL_API_KEY',
  signupUrl: 'https://www.virustotal.com/gui/my-apikey',
  allowedHosts: ['www.virustotal.com'],
  // Public API: 4 requests/minute, 500/day.
  defaultLimits: { requestsPerMinute: 4, dailyLimit: 500, concurrency: 1 },
  probe: { value: '8.8.8.8', type: 'ipv4' },

  async lookup(indicator, { apiKey, http }): Promise<ProviderFinding> {
    const { api, gui } = pathFor(indicator.type, indicator.value);
    const res = await http.request(`${BASE}/${api}`, { headers: { 'x-apikey': apiKey } });
    if (res.status === 404) return notFound();

    const data = obj(obj(res.body).data);
    const attrs = obj(data.attributes);
    if (!data.id) throw new ProviderError('provider_error', 'VirusTotal returned an unexpected response');

    const d = detectionsFrom(obj(attrs.last_analysis_stats));
    let verdict: Verdict;
    if (d.total === 0) verdict = 'unknown';
    else if (d.malicious >= 3) verdict = 'malicious';
    else if (d.malicious > 0 || d.suspicious > 0) verdict = 'suspicious';
    else verdict = 'no_detections';

    const summary =
      d.total === 0
        ? 'Known to VirusTotal but never analysed'
        : `${d.malicious}/${d.total} engines malicious${d.suspicious ? `, ${d.suspicious} suspicious` : ''}`;

    const lastAnalysis = unixToIso(attrs.last_analysis_date);
    const categories = Object.values(obj(attrs.categories)).filter((c): c is string => typeof c === 'string');
    const threat = obj(attrs.popular_threat_classification);
    const values = (list: unknown) =>
      arr(list)
        .flatMap((v) => str(obj(v).value) ?? [])
        .slice(0, 4)
        .join(', ');
    const flagged = flaggedBy(attrs.last_analysis_results);
    const votes = obj(attrs.total_votes);
    const badVotes = num(votes.malicious) ?? 0;
    const goodVotes = num(votes.harmless) ?? 0;
    const signature = obj(attrs.signature_info);

    return {
      outcome: 'found',
      verdict,
      summary,
      detections: d,
      metrics: compact({
        sophos: verdict === 'malicious' ? sophosVerdict(attrs.last_analysis_results) : null,
        threatLabel: str(threat.suggested_threat_label),
        malwareType: values(threat.popular_threat_category),
        malwareNames: values(threat.popular_threat_name),
        detectedAs: tally(flagged.map((f) => f.label))
          .slice(0, 4)
          .map(([label, count]) => (count > 1 ? `${label} (${count})` : label))
          .join(', '),
        communityVotes: badVotes + goodVotes > 0 ? `${badVotes} malicious, ${goodVotes} harmless` : null,
        reputation: typeof attrs.reputation === 'number' ? attrs.reputation : null,
        lastAnalysis,
        country: str(attrs.country),
        asOwner: str(attrs.as_owner),
        asn: typeof attrs.asn === 'number' ? attrs.asn : null,
        network: str(attrs.network),
        registrar: str(attrs.registrar),
        created: unixToIso(attrs.creation_date),
        categories: categories.length ? [...new Set(categories)].slice(0, 5).join(', ') : null,
        fileType: str(attrs.type_description),
        fileName: str(attrs.meaningful_name),
        fileSize: typeof attrs.size === 'number' ? attrs.size : null,
        signer: str(signature.signers),
        signatureStatus: str(signature.verified),
        firstSubmitted: unixToIso(attrs.first_submission_date),
        timesSubmitted: num(attrs.times_submitted),
        finalUrl: str(attrs.last_final_url),
        httpStatus: typeof attrs.last_http_response_code === 'number' ? attrs.last_http_response_code : null,
        title: str(attrs.title),
      }),
      tags: strings(attrs.tags),
      references: [],
      evidence: reportEvidence(attrs, flagged),
      permalink: `https://www.virustotal.com/gui/${gui}/${encodeURIComponent(String(data.id))}`,
      ...(lastAnalysis ? { analysedAt: lastAnalysis } : {}),
    };
  },

  /**
   * Ask VirusTotal to rescan an indicator it already knows (POST .../analyse). Only existing
   * records are rescanned: an unknown indicator is never submitted, it is reported as not found.
   */
  async reanalyse(indicator, { apiKey, http }) {
    const { api } = pathFor(indicator.type, indicator.value);
    const res = await http.request(`${BASE}/${api}/analyse`, { method: 'POST', headers: { 'x-apikey': apiKey } });
    if (res.status === 404) return { kind: 'final', finding: notFound() };
    if (obj(obj(res.body).data).type !== 'analysis') {
      throw new ProviderError('provider_error', 'VirusTotal did not accept the reanalysis request');
    }
    return { kind: 'submitted' };
  },

  /** The Community and Relations tabs (and sandbox behaviour for files): one request each, read only. */
  investigation(indicator) {
    const { api } = pathFor(indicator.type, indicator.value);
    const get = async (path: string, apiKey: string, http: LookupContext['http']) =>
      obj((await http.request(`${BASE}/${api}${path}`, { headers: { 'x-apikey': apiKey } })).body);

    const steps: InvestigationStep[] = [
      {
        id: 'comments',
        label: 'community comments',
        run: async ({ apiKey, http }) =>
          section(
            'Community comments',
            arr((await get('/comments?limit=10', apiKey, http)).data)
              .map((c) => obj(obj(c).attributes))
              .flatMap((a) => {
                const text = str(a.text);
                return text ? [[dayOf(a.date), text].filter(Boolean).join(': ')] : [];
              }),
            8,
          ),
      },
    ];
    if (indicator.type === 'url') return steps;

    if (['md5', 'sha1', 'sha256'].includes(indicator.type)) {
      steps.push(
        {
          id: 'behaviour',
          label: 'sandbox behaviour',
          run: async ({ apiKey, http }) => {
            const b = obj((await get('/behaviour_summary', apiKey, http)).data);
            return [
              ...section(
                'Attack techniques seen in the sandbox',
                arr(b.mitre_attack_techniques)
                  .map(obj)
                  .map((t) => [str(t.id), str(t.signature_description)].filter(Boolean).join(': ')),
              ),
              ...section(
                'Behaviour in the sandbox',
                arr(b.signature_matches)
                  .map(obj)
                  .map((s) => str(s.description)),
              ),
              ...section('Commands it ran', strings(b.command_executions), 5),
            ];
          },
        },
        {
          id: 'relations',
          label: 'relations',
          run: async ({ apiKey, http }) => {
            const related = obj(obj((await get('?relationships=contacted_domains,contacted_ips', apiKey, http)).data).relationships);
            const ids = (name: string) => arr(obj(related[name]).data).map((r) => str(obj(r).id));
            return [
              ...section('Domains it contacts', ids('contacted_domains')),
              ...section('IP addresses it contacts', ids('contacted_ips')),
            ];
          },
        },
      );
      return steps;
    }

    const isDomain = indicator.type === 'domain';
    steps.push(
      {
        id: 'files',
        label: 'related files',
        run: async ({ apiKey, http }) =>
          section(
            'Files that communicate with it',
            arr((await get('/communicating_files?limit=10', apiKey, http)).data)
              .map(obj)
              .map(describeFile),
          ),
      },
      {
        id: 'resolutions',
        label: isDomain ? 'IP address history' : 'domain history',
        run: async ({ apiKey, http }) =>
          section(
            isDomain ? 'IP addresses it has used' : 'Domains that pointed to it',
            arr((await get('/resolutions?limit=10', apiKey, http)).data)
              .map((r) => obj(obj(r).attributes))
              .flatMap((a) => {
                const host = str(isDomain ? a.ip_address : a.host_name);
                const stats = detectionsFrom(obj(isDomain ? a.ip_address_last_analysis_stats : a.host_name_last_analysis_stats));
                const when = dayOf(a.date);
                return host
                  ? [`${host}${when ? ` (${when})` : ''}${stats.malicious ? `: ${stats.malicious}/${stats.total} engines malicious` : ''}`]
                  : [];
              }),
          ),
      },
    );
    return steps;
  },
};

function notFound(): ProviderFinding {
  return { outcome: 'not_found', verdict: 'unknown', summary: 'Not in the VirusTotal dataset', metrics: {}, tags: [], references: [] };
}
