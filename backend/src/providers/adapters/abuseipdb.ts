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

export const abuseIpdb: ProviderAdapter = {
  id: 'abuseipdb',
  name: 'AbuseIPDB',
  description: 'Community abuse reports and an abuse confidence score for IP addresses',
  supports: ['ipv4', 'ipv6'],
  credentialEnv: 'ABUSEIPDB_API_KEY',
  signupUrl: 'https://www.abuseipdb.com/account/api',
  allowedHosts: ['api.abuseipdb.com'],
  // Free tier: 1,000 checks/day.
  defaultLimits: { requestsPerMinute: 30, dailyLimit: 1000, concurrency: 2 },
  probe: { value: '8.8.8.8', type: 'ipv4' },

  async lookup(indicator, { apiKey, http }) {
    const url = `https://api.abuseipdb.com/api/v2/check?ipAddress=${encodeURIComponent(indicator.value)}&maxAgeInDays=90&verbose=true`;
    const res = await http.request(url, { headers: { Key: apiKey } });
    if (res.status === 404) throw new ProviderError('provider_error', 'AbuseIPDB returned 404 for a check request');

    const data = obj(obj(res.body).data);
    const score = num(data.abuseConfidenceScore);
    if (score === null) throw new ProviderError('provider_error', 'AbuseIPDB returned an unexpected response');
    const reports = num(data.totalReports) ?? 0;
    const whitelisted = data.isWhitelisted === true;

    const { attackTypes, evidence } = readReports(data.reports);

    let verdict: Verdict;
    if (whitelisted && score < 25) verdict = 'benign';
    else if (score >= 75) verdict = 'malicious';
    else if (score >= 25) verdict = 'suspicious';
    else if (reports === 0) verdict = 'no_detections';
    else verdict = 'unknown';

    const summary =
      reports === 0
        ? `No abuse reports in 90 days (score ${score}%)`
        : `Abuse confidence ${score}% from ${reports} report${reports === 1 ? '' : 's'}`;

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
      permalink: `https://www.abuseipdb.com/check/${encodeURIComponent(indicator.value)}`,
    };
  },
};
