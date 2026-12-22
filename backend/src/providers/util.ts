import type { Detections, EvidenceSection } from './types.js';

export type Json = Record<string, unknown>;

export function obj(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}

export function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function strings(value: unknown, limit = 25): string[] {
  return arr(value)
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .slice(0, limit);
}

export function unixToIso(value: unknown): string | null {
  const n = num(value);
  return n ? new Date(n * 1000).toISOString() : null;
}

export function detectionsFrom(stats: Json): Detections {
  const malicious = num(stats.malicious) ?? 0;
  const suspicious = num(stats.suspicious) ?? 0;
  const harmless = num(stats.harmless) ?? 0;
  const undetected = num(stats.undetected) ?? 0;
  const timeout = num(stats.timeout) ?? 0;
  return { malicious, suspicious, harmless, undetected, total: malicious + suspicious + harmless + undetected + timeout };
}

/** One line of outside text: whitespace collapsed and cut to a readable length. */
export function line(value: string, max = 200): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** An evidence section, or nothing when there is nothing to show. Repeated lines are dropped. */
export function section(title: string, items: Array<string | null | undefined>, limit = 10): EvidenceSection[] {
  const lines = [...new Set(items.flatMap((i) => (i ? [line(i)] : [])).filter(Boolean))].slice(0, limit);
  return lines.length ? [{ title, items: lines }] : [];
}

/** Count repeated labels, most frequent first. */
export function tally(labels: string[]): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const l of labels) counts.set(l, (counts.get(l) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]);
}

/** Drop null/undefined so metrics stay compact. */
export function compact(metrics: Record<string, string | number | boolean | null | undefined>) {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(metrics)) if (v !== null && v !== undefined && v !== '') out[k] = v;
  return out;
}
