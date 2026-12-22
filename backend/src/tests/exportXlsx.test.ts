import { describe, expect, it } from 'vitest';
import { toXlsx } from '../services/exportXlsx.js';
import type { ItemView } from '../services/resultViews.js';
import { sheetRows, sheetXmlOf, XLSX_HEADER } from './xlsx.js';

const item = (type: string, value: string, results: object = {}) => ({ type, value, results }) as unknown as ItemView;
const vt = (malicious: number, verdict: string, sophos?: string) => ({
  status: 'completed',
  outcome: 'found',
  verdict,
  detections: { malicious, total: 92 },
  ...(sophos ? { metrics: { sophos } } : {}),
});
const notFound = { status: 'completed', outcome: 'not_found' };

describe('Excel export', () => {
  it('groups indicators by kind, keeps the input order inside each group and shows N/A for missing results', () => {
    const file = toXlsx([
      item('sha256', 'f'.repeat(64), { virustotal: notFound, otx: notFound }),
      item('url', 'https://b.example/?a=1&b=<2>', { virustotal: vt(5, 'malicious', 'Detected: malware'), otx: { status: 'failed' } }),
      item('ipv4', '9.9.9.9', {
        virustotal: vt(4, 'malicious', 'Not detected'),
        otx: { status: 'completed', outcome: 'found', metrics: { pulses: 50 } },
        abuseipdb: { status: 'completed', abuseConfidence: 100, metrics: { domain: 'quad9.net' } },
      }),
      item('md5', 'a'.repeat(32), { virustotal: { ...vt(0, 'unknown'), detections: { malicious: 0, total: 0 } } }),
      item('ipv6', '2620:fe::fe', { virustotal: vt(0, 'no_detections') }),
      item('ipv4', '10.0.0.1'),
    ]);
    expect(sheetRows(file)).toEqual([
      XLSX_HEADER,
      ['IP ADDRESSES  (3)'],
      ['9.9.9.9', '4 / 92', 50, 100, 'quad9.net', 'Not detected'],
      ['2620:fe::fe', '0 / 92', 'N/A', 'N/A', 'N/A', 'Clean'],
      ['10.0.0.1', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A'],
      ['URLS  (1)'],
      ['https://b.example/?a=1&b=<2>', '5 / 92', 'N/A', 'N/A', 'N/A', 'Detected: malware'],
      ['FILE HASHES  (2)'],
      ['f'.repeat(64), 'N/A', 0, 'N/A', 'N/A', 'N/A'],
      ['a'.repeat(32), 'N/A', 'N/A', 'N/A', 'N/A', 'N/A'],
    ]);
    expect(sheetXmlOf(file)).toContain(
      '<mergeCells count="3"><mergeCell ref="A2:F2"/><mergeCell ref="A6:F6"/><mergeCell ref="A8:F8"/></mergeCells>',
    );
  });

  it('stores provider text as text, never as a formula, and drops characters Excel cannot open', () => {
    const file = toXlsx([
      item('ipv4', '9.9.9.9', {
        abuseipdb: { status: 'completed', abuseConfidence: 1, metrics: { domain: '=HYPERLINK("http://x")\u0000\uD800' } },
      }),
    ]);
    expect(sheetRows(file)[2]![4]).toBe('=HYPERLINK("http://x")');
    expect(sheetXmlOf(file)).not.toContain('<f>');
  });
});
