import type { BatchDoc } from '../models/Batch.js';
import type { ItemView } from './resultViews.js';

const CSV_COLUMNS = [
  'indicator',
  'Virus total count',
  'total_engines',
  'abuse_confidence',
  'abuse domain',
  'sophos detection',
  'otx_pulses',
] as const;

/**
 * Quote a CSV cell and neutralise spreadsheet formula injection: values starting
 * with = + - @ or a control character are prefixed with an apostrophe.
 */
export function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) || s !== s.trim() ? `"${s.replaceAll('"', '""')}"` : s;
}

export function toCsv(_batch: BatchDoc, items: ItemView[]): string {
  const rows: string[] = [CSV_COLUMNS.join(',')];
  for (const item of items) {
    const vt = item.results.virustotal;
    const abuse = item.results.abuseipdb;
    const otx = item.results.otx;
    const sophos = vt?.metrics?.sophos ?? '';
    // OTX pulse count: 0 when OTX has no record, empty when OTX was not used or has no finished result.
    const pulses = otx?.status === 'completed' ? (otx.metrics?.pulses ?? (otx.outcome === 'not_found' ? 0 : '')) : '';
    const row = [
      csvCell(item.value),
      csvCell(vt?.detections?.malicious ?? ''),
      csvCell(vt?.detections?.total ?? ''),
      csvCell(abuse?.abuseConfidence ?? ''),
      // The domain AbuseIPDB associates with the IP (its owner's domain), when it has one.
      csvCell(abuse?.metrics?.domain ?? ''),
      csvCell(sophos),
      csvCell(pulses),
    ];
    rows.push(row.join(','));
  }
  // BOM so Excel opens UTF-8 (IDN display forms) correctly.
  return `\uFEFF${rows.join('\r\n')}\r\n`;
}

export function toJson(batch: BatchDoc, items: ItemView[]) {
  return {
    exportedAt: new Date().toISOString(),
    batch: {
      id: batch._id,
      label: batch.label ?? null,
      status: batch.status,
      createdBy: batch.createdBy,
      createdAt: batch.createdAt,
      completedAt: batch.completedAt ?? null,
      totals: batch.totals,
      counters: batch.counters,
      providers: batch.providers,
    },
    indicators: items,
  };
}
