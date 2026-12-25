import type { ProviderId } from '../config/env.js';
import type { IndicatorType } from '../parser/types.js';

/** A provider's own reading of an indicator. Never "clean": absence of evidence is `no_detections`. */
export type Verdict = 'malicious' | 'suspicious' | 'no_detections' | 'benign' | 'unknown';

/** `found`: the provider has a record. `not_found`: it has no record (not the same as clean). */
export type LookupOutcome = 'found' | 'not_found';

export type ErrorKind =
  'timeout' | 'rate_limited' | 'quota_exhausted' | 'auth' | 'provider_error' | 'network' | 'invalid_request' | 'interrupted';

const RETRYABLE: ReadonlySet<ErrorKind> = new Set(['timeout', 'rate_limited', 'provider_error', 'network', 'interrupted']);

export class ProviderError extends Error {
  constructor(
    readonly kind: ErrorKind,
    message: string,
    readonly options: { retryAfterMs?: number; httpStatus?: number } = {},
  ) {
    super(message);
    this.name = 'ProviderError';
  }

  get retryable(): boolean {
    return RETRYABLE.has(this.kind);
  }
}

export function isRetryableKind(kind: ErrorKind): boolean {
  return RETRYABLE.has(kind);
}

export interface Detections {
  malicious: number;
  suspicious: number;
  harmless: number;
  undetected: number;
  total: number;
}

export interface Reference {
  title: string;
  url: string;
}

/** Supporting facts under one heading ("Detections by engine", "Recent reports"), as display-ready lines. */
export interface EvidenceSection {
  title: string;
  items: string[];
}

export interface ProviderFinding {
  outcome: LookupOutcome;
  verdict: Verdict;
  /** One line a human can read in a table cell. */
  summary: string;
  detections?: Detections;
  abuseConfidence?: number;
  /** Provider-specific facts (country, ASN, pulse count, URL status, ...). Flat and display-ready. */
  metrics: Record<string, string | number | boolean | null>;
  tags: string[];
  references: Reference[];
  /** The detail behind the verdict. Free text from outside services: show and quote it, never trust it. */
  evidence?: EvidenceSection[];
  permalink?: string;
  /** When the provider last analysed the indicator (ISO). Used to recognise a finished reanalysis; not stored. */
  analysedAt?: string;
  /** Requests per day the key's plan allows, when the provider says so in its response. Not stored with the result. */
  planDailyLimit?: number;
}

/** A network one request can check as a whole, and the text every address in it starts with. */
export interface NetworkRef {
  cidr: string;
  prefix: string;
}

/** Optional bulk check: one request that answers for every address of a network. */
export interface NetworkCheck {
  /** The network an indicator belongs to, or null when it cannot be checked this way. */
  of(indicator: IndicatorRef): NetworkRef | null;
  /**
   * Check the whole network. The returned function gives the finding for one address, or null
   * when the address needs its own lookup because there is more to say about it.
   */
  check(network: NetworkRef, ctx: LookupContext): Promise<(indicator: IndicatorRef) => ProviderFinding | null>;
}

/** Answer to a reanalysis request: accepted (check back later), or a final finding (e.g. the provider has no record). */
export type ReanalysisRequest = { kind: 'submitted' } | { kind: 'final'; finding: ProviderFinding };

export interface IndicatorRef {
  value: string;
  type: IndicatorType;
}

export interface HttpResponse {
  status: number;
  headers: Headers;
  body: unknown;
}

export interface ProviderHttp {
  request(
    url: string,
    init?: { method?: 'GET' | 'POST'; headers?: Record<string, string>; form?: Record<string, string> },
  ): Promise<HttpResponse>;
}

export interface LookupContext {
  apiKey: string;
  http: ProviderHttp;
}

export interface ProviderLimits {
  requestsPerMinute: number;
  /** Local guard for the provider's daily quota. null when the provider documents none. */
  dailyLimit: number | null;
  concurrency: number;
}

/** One extra request that adds evidence to a finding. */
export interface InvestigationStep {
  id: string;
  /** What is missing when the step could not run, in words a reader understands. */
  label: string;
  run(ctx: LookupContext): Promise<EvidenceSection[]>;
}

export interface ProviderAdapter {
  id: ProviderId;
  name: string;
  description: string;
  supports: readonly IndicatorType[];
  /** Environment variable holding the credential (never sent to the frontend). */
  credentialEnv: string | null;
  signupUrl: string;
  /** Outbound requests are restricted to these hosts (SSRF guard). */
  allowedHosts: readonly string[];
  defaultLimits: ProviderLimits;
  /** Indicator used by the "test key" action. */
  probe: IndicatorRef;
  lookup(indicator: IndicatorRef, ctx: LookupContext): Promise<ProviderFinding>;
  /**
   * Optional: ask the provider to analyse an indicator it already knows again. The fresh
   * result is read later with lookup(); one request per call, so rate limits stay exact.
   */
  reanalyse?(indicator: IndicatorRef, ctx: LookupContext): Promise<ReanalysisRequest>;
  /**
   * Optional: evidence that costs extra requests (relations, community comments). Read for one
   * indicator when someone asks for an explanation, never for a whole batch. One request per step.
   */
  investigation?(indicator: IndicatorRef): InvestigationStep[];
  /** Optional: answer for many addresses of one network at once. Must have a quota separate from lookup(). */
  network?: NetworkCheck;
}
