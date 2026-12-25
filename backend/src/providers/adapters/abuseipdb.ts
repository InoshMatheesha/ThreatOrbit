import { ProviderError, type ProviderAdapter, type Verdict } from '../types.js';
import { arr, compact, num, obj, section, str, strings, tally } from '../util.js';

/** https://www.abuseipdb.com/categories */
const CATEGORIES: Record<number, string> = {
  1: 'DNS Compromise',
  2: 'DNS Poisoning',
  3: 'Fraud Orders',
  4: 'DDoS Attack',
  5: 'FTP Brute-Force',
  6: 'Ping of Death',
  7: 'Phishing',
  8: 'Fraud VoIP',
  9: 'Open Proxy',
  10: 'Web Spam',
  11: 'Email Spam',
  12: 'Blog Spam',
  13: 'VPN IP',
  14: 'Port Scan',
  15: 'Hacking',
  16: 'SQL Injection',
  17: 'Spoofing',
  18: 'Brute-Force',
  19: 'Bad Web Bot',
  20: 'Exploited Host',
  21: 'Web App Attack',
  22: 'SSH',
  23: 'IoT Targeted',
};

/** The individual reports: what the address was reported for, and what the reporters wrote. */
function readReports(value: unknown) {
  const reports = arr(value).map((entry) => {
    const r = obj(entry);
    const types = [...new Set(arr(r.categories).flatMap((c) => CATEGORIES[Number(c)] ?? []))];
    return { at: str(r.reportedAt)?.slice(0, 10), types, comment: str(r.comment) };
  });
  const types = tally(reports.flatMap((r) => r.types));
  const seen = new Set<string>();
  const written = reports.filter((r) => r.comment?.trim() && !seen.has(r.comment) && seen.add(r.comment));
  return {
    attackTypes: types
      .slice(0, 6)
      .map(([name, count]) => `${name} (${count})`)
      .join(', '),
    evidence: [
      ...section(
        `Reported for (newest ${reports.length} reports)`,
        types.map(([name, count]) => `${name}: ${count} ${count === 1 ? 'report' : 'reports'}`),
      ),
      ...section(
        'What reporters wrote',
        written.map((r) => `${[r.at, r.types.join(', ')].filter(Boolean).join(' · ')}: ${r.comment}`),
        8,
      ),
    ],
  };
}

const MAX_AGE_DAYS = 90;
const noReports = (score: number) => `No abuse reports in ${MAX_AGE_DAYS} days (score ${score}%)`;
const permalinkFor = (value: string) => `https://www.abuseipdb.com/check/${encodeURIComponent(value)}`;

export const abuseIpdb: ProviderAdapter = {
  id: 'abuseipdb',
  name: 'AbuseIPDB',
  description: 'Community abuse reports and an abuse confidence score for IP addresses',
  supports: ['ipv4', 'ipv6'],
  credentialEnv: 'ABUSEIPDB_API_KEY',
  signupUrl: 'https://www.abuseipdb.com/account/api',
  allowedHosts: ['api.abuseipdb.com'],
  // Free tier: 1,000 checks/day (paid plans are recognised from the response, see planDailyLimit).
  // AbuseIPDB documents daily limits only; the per-minute pace is ours, and HTTP 429 still slows it down.
  defaultLimits: { requestsPerMinute: 300, dailyLimit: 1000, concurrency: 5 },
  probe: { value: '8.8.8.8', type: 'ipv4' },

  async lookup(indicator, { apiKey, http }) {
    const url = `https://api.abuseipdb.com/api/v2/check?ipAddress=${encodeURIComponent(indicator.value)}&maxAgeInDays=${MAX_AGE_DAYS}&verbose=true`;
    const res = await http.request(url, { headers: { Key: apiKey } });
    if (res.status === 404) throw new ProviderError('provider_error', 'AbuseIPDB returned 404 for a check request');

    const data = obj(obj(res.body).data);
    const score = num(data.abuseConfidenceScore);
    if (score === null) throw new ProviderError('provider_error', 'AbuseIPDB returned an unexpected response');
    const reports = num(data.totalReports) ?? 0;
    const whitelisted = data.isWhitelisted === true;

    const { attackTypes, evidence } = readReports(data.reports);
    const planLimit = Number(res.headers.get('x-ratelimit-limit'));
    const planDailyLimit = Number.isInteger(planLimit) && planLimit > 0 ? planLimit : null;

    let verdict: Verdict;
    if (whitelisted && score < 25) verdict = 'benign';
    else if (score >= 75) verdict = 'malicious';
    else if (score >= 25) verdict = 'suspicious';
    else if (reports === 0) verdict = 'no_detections';
    else verdict = 'unknown';

    const summary = reports === 0 ? noReports(score) : `Abuse confidence ${score}% from ${reports} report${reports === 1 ? '' : 's'}`;

    return {
      outcome: 'found',
      verdict,
      summary: whitelisted ? `${summary}; whitelisted` : summary,
      abuseConfidence: score,
      metrics: compact({
        attackTypes,
        totalReports: reports,
        distinctReporters: num(data.numDistinctUsers),
        lastReported: str(data.lastReportedAt),
        country: str(data.countryCode),
        usageType: str(data.usageType),
        isp: str(data.isp),
        domain: str(data.domain),
        tor: data.isTor === true ? true : null,
        whitelisted: whitelisted ? true : null,
      }),
      tags: strings(data.hostnames, 5),
      references: [],
      evidence,
      permalink: permalinkFor(indicator.value),
      ...(planDailyLimit ? { planDailyLimit } : {}),
    };
  },

  /**
   * CHECK-BLOCK lists every reported address of a /24, on a daily quota of its own. An address
   * missing from the list has no reports, which is all a normal check would say about it. Reported
   * ones still get their own check: only that has the attack types, reporters and owner.
   */
  network: {
    of({ value, type }) {
      if (type !== 'ipv4') return null;
      const prefix = value.slice(0, value.lastIndexOf('.') + 1);
      return { cidr: `${prefix}0/24`, prefix };
    },
    async check({ cidr }, { apiKey, http }) {
      const url = `https://api.abuseipdb.com/api/v2/check-block?network=${encodeURIComponent(cidr)}&maxAgeInDays=${MAX_AGE_DAYS}`;
      const res = await http.request(url, { headers: { Key: apiKey } });
      const listed = obj(obj(res.body).data).reportedAddress;
      const addresses = Array.isArray(listed) ? listed.map((entry) => str(obj(entry).ipAddress)) : [null];
      // Anything unexpected must not be read as "not reported".
      if (addresses.includes(null)) throw new ProviderError('provider_error', 'AbuseIPDB returned an unexpected network response');
      const reported = new Set(addresses);
      return ({ value }) =>
        reported.has(value)
          ? null
          : {
              outcome: 'found',
              verdict: 'no_detections',
              summary: noReports(0),
              abuseConfidence: 0,
              metrics: { totalReports: 0, checkedWith: `Network check of ${cidr}` },
              tags: [],
              references: [],
              permalink: permalinkFor(value),
            };
    },
  },
};
