import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { RefreshIcon, ShieldCheckIcon } from '../../components/icons';
import { ActiveKeys, ErrorBanner, Modal, Notice, Spinner } from '../../components/ui';
import { api, createBatch, TYPE_LABELS, type ParseMode, type PreviewResult, type ProviderId, type ProviderInfo } from '../../lib/api';
import { duration } from '../../lib/format';
import { Link, navigate } from '../../lib/router';
import type { PreviewInput } from './usePreview';

/** Providers that can rescan an indicator on request. */
const REANALYSIS_PROVIDERS = new Set(['virustotal']);
/** A reanalysis costs one rescan request plus usually one or two result checks. */
const REANALYSIS_REQUESTS_PER_LOOKUP = 2.5;
/** Sources with their own one-click "only" choice; any other mix is made with the ticks. */
const ONLY_CHOICES: ProviderId[] = ['virustotal', 'abuseipdb'];

const CHECKBOX = 'h-[18px] w-[18px] shrink-0 cursor-pointer accent-[var(--c-brand)] disabled:cursor-not-allowed';

const nameList = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

interface Props {
  input: PreviewInput;
  mode: ParseMode;
  preview: PreviewResult;
  onClose: () => void;
}

export function EnrichDialog({ input, mode, preview, onClose }: Props) {
  const [providers, setProviders] = useState<ProviderInfo[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Sources the user unticked; everything ready is ticked to begin with. */
  const [unticked, setUnticked] = useState<ReadonlySet<ProviderId>>(new Set());
  const [label, setLabel] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [includeReanalysis, setIncludeReanalysis] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .providers()
      .then((r) => setProviders(r.data))
      .catch((e: Error) => setLoadError(e.message));
  }, []);

  const eligible = useMemo(() => preview.indicators.filter((i) => i.lookupEligible), [preview]);
  const all = providers ?? [];
  const ready = all.filter((p) => p.state === 'ready');
  const noProviders = providers !== null && ready.length === 0;

  const chosen = ready.filter((p) => !unticked.has(p.id));
  const allChosen = chosen.length === ready.length;
  const choose = (ids: ProviderId[]) => setUnticked(new Set(ready.map((p) => p.id).filter((id) => !ids.includes(id))));
  const toggle = (id: ProviderId) =>
    choose(ready.map((p) => p.id).filter((other) => (other === id ? unticked.has(id) : !unticked.has(other))));

  const reanalysisProvider = ready.find((p) => REANALYSIS_PROVIDERS.has(p.id)) ?? null;
  const canReanalyse = reanalysisProvider !== null && !unticked.has(reanalysisProvider.id);
  const reanalysisOn = includeReanalysis && canReanalyse;
  const plan = ready.map((p) => {
    const count = eligible.filter((i) => p.supports.includes(i.type)).length;
    const reanalysing = reanalysisOn && REANALYSIS_PROVIDERS.has(p.id);
    const requests = reanalysing ? Math.ceil(count * REANALYSIS_REQUESTS_PER_LOOKUP) : count;
    const remainingToday = p.limits.dailyLimit === null ? null : Math.max(0, p.limits.dailyLimit - p.usedToday);
    return {
      p,
      count,
      ticked: !unticked.has(p.id),
      reanalysing,
      // A rescan also waits about a minute for the provider to finish.
      minutes: requests / p.limits.requestsPerMinute + (reanalysing && count ? 1 : 0),
      overQuota: remainingToday !== null && requests > remainingToday,
      remainingToday,
    };
  });

  async function submit() {
    setSubmitting(true);
    setError(null);
    try {
      const batch = await createBatch({
        input: input.kind === 'text' ? { kind: 'text', text: input.text } : { kind: 'file', file: input.file },
        mode,
        acknowledgeThirdPartySharing: acknowledged,
        ...(label.trim() ? { label: label.trim() } : {}),
        ...(reanalysisOn ? { includeReanalysis: true } : {}),
        ...(allChosen ? {} : { providers: chosen.map((p) => p.id) }),
      });
      navigate(`/batches/${batch.id}`);
    } catch (e) {
      setError((e as Error).message);
      setSubmitting(false);
    }
  }

  /** Indicators at least one ticked source can check; the others stay in the batch without a result. */
  const covered = eligible.filter((i) => chosen.some((p) => p.supports.includes(i.type))).length;
  const uncovered = eligible.length - covered;

  /** What still stops the batch from starting, said next to the button. */
  const missing =
    providers === null || noProviders
      ? null
      : chosen.length === 0
        ? 'Tick at least one source'
        : covered === 0
          ? 'The ticked sources cannot check these indicators'
          : !acknowledged
            ? 'Tick the confirmation box to start'
            : null;
  const canSubmit = providers !== null && !noProviders && !submitting && !missing;

  return (
    <Modal
      title={`Enrich ${eligible.length} indicator${eligible.length === 1 ? '' : 's'}`}
      onClose={onClose}
      footer={
        <>
          {missing && <span className="text-[12.5px] font-medium text-medium sm:mr-auto sm:self-center">{missing}</span>}
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn-primary" disabled={!canSubmit} onClick={submit}>
            {submitting ? (
              <>
                <Spinner /> Starting…
              </>
            ) : (
              'Start enrichment'
            )}
          </button>
        </>
      }
    >
      {loadError && <ErrorBanner>Could not load providers: {loadError}</ErrorBanner>}
      {!providers && !loadError && (
        <div className="flex items-center gap-2 text-muted">
          <Spinner /> Loading providers…
        </div>
      )}

      {noProviders && (
        <Notice tone="warn">
          No threat intel provider is configured yet. An administrator can add provider API keys on the{' '}
          <Link to="/providers" className="font-semibold underline">
            Sources
          </Link>{' '}
          page.
        </Notice>
      )}

      {providers && !noProviders && (
        <>
          <div>
            <div className="eyebrow mb-2">Which sources should check these?</div>
            <div className="mb-2.5 flex flex-wrap gap-2" role="group" aria-label="Quick choice of sources">
              <Choice active={allChosen} onClick={() => choose(ready.map((p) => p.id))}>
                All sources
              </Choice>
              {ready.length > 1 &&
                ready
                  .filter((p) => ONLY_CHOICES.includes(p.id))
                  .map((p) => (
                    <Choice key={p.id} active={chosen.length === 1 && chosen[0] === p} onClick={() => choose([p.id])}>
                      {p.name} only
                    </Choice>
                  ))}
            </div>
            <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line">
              {plan.map(({ p, ticked, count, reanalysing, minutes, overQuota, remainingToday }) => (
                <li key={p.id}>
                  <label
                    className={`flex cursor-pointer items-center gap-3 px-3.5 py-2.5 transition-colors ${ticked ? 'bg-brand-soft/60' : 'bg-raised/40'}`}
                  >
                    <input type="checkbox" className={CHECKBOX} checked={ticked} onChange={() => toggle(p.id)} />
                    <span
                      className={`flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-4 gap-y-0.5 ${ticked ? '' : 'opacity-60'}`}
                    >
                      <span className="font-semibold">
                        {p.name}
                        {ticked && reanalysing && <span className="ml-2 chip bg-brand !text-[10.5px] text-white">rescan</span>}
                      </span>
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-muted tabular-nums">
                        {p.keyCount !== undefined && <ActiveKeys count={p.keyCount} showLabel={false} />}
                        {count} lookups · {count ? duration(minutes) : 'nothing supported'} ·{' '}
                        {overQuota ? (
                          <span className="text-medium">only {remainingToday} left today</span>
                        ) : (
                          `${p.limits.requestsPerMinute}/min`
                        )}
                      </span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
            {covered > 0 && uncovered > 0 && (
              <p className="mt-2 font-medium text-medium">
                {uncovered} of {eligible.length} indicators will not be checked: {nameList(chosen.map((p) => p.name))}{' '}
                {chosen.length === 1 ? 'does' : 'do'} not support {uncovered === 1 ? 'its type' : 'their type'}.
              </p>
            )}
            {all.some((p) => p.state !== 'ready') && (
              <p className="mt-2 text-muted">
                Not used:{' '}
                {all
                  .filter((p) => p.state !== 'ready')
                  .map((p) => `${p.name} (${p.state})`)
                  .join(', ')}
                .
              </p>
            )}
            <p className="mt-2 text-muted">
              In this batch:{' '}
              {Object.entries(preview.stats.byType)
                .filter(([, n]) => n > 0)
                .map(([t, n]) => `${TYPE_LABELS[t as keyof typeof TYPE_LABELS]} ${n}`)
                .join(', ')}
              . Fresh cached results are reused without new requests
              {reanalysisOn && reanalysisProvider ? `, except ${reanalysisProvider.name}, which rescans` : ''}.
            </p>
          </div>

          {reanalysisProvider && (
            <label
              className={`flex items-start gap-3 rounded-xl border-2 px-3.5 py-3 transition-colors ${
                canReanalyse ? 'cursor-pointer border-brand bg-brand-soft' : 'cursor-not-allowed border-line bg-raised/40 opacity-70'
              }`}
              title={`Asks ${reanalysisProvider.name} to rescan each indicator it already knows and waits for the fresh verdict. Unknown indicators are never submitted. For URLs and domains the rescan makes scanners contact the target, which its operator may notice.`}
            >
              <input
                type="checkbox"
                checked={reanalysisOn}
                disabled={!canReanalyse}
                onChange={(e) => setIncludeReanalysis(e.target.checked)}
                className={`mt-0.5 ${CHECKBOX}`}
              />
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[14px] font-semibold">
                  <RefreshIcon size={16} className={canReanalyse ? 'text-brand' : 'text-muted'} />
                  Include Reanalysis
                  {canReanalyse && <span className="chip bg-brand text-white">{reanalysisOn ? 'On' : "Don't miss this"}</span>}
                </span>
                <span className="mt-0.5 block text-muted">
                  {canReanalyse
                    ? `${reanalysisProvider.name}'s saved result can be old. This asks for a fresh scan. Slower, about 3x the requests.`
                    : `Tick ${reanalysisProvider.name} above to use this.`}
                </span>
              </span>
            </label>
          )}

          <label className="block">
            <span className="mb-1.5 block font-medium">Label (optional)</span>
            <input
              className="input w-full"
              value={label}
              maxLength={120}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="e.g. INC-2041 phishing wave"
            />
          </label>

          <label
            className={`flex cursor-pointer items-start gap-3 rounded-xl border-2 px-3.5 py-3 transition-colors ${
              acknowledged ? 'border-low bg-low-soft' : 'border-medium bg-medium-soft'
            }`}
            title="Confidential means internal hostnames, customer data in URLs or unreleased sample hashes. Private IPs and internal domains are excluded automatically."
          >
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
              className={`mt-0.5 ${CHECKBOX}`}
            />
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[14px] font-semibold">
                <ShieldCheckIcon size={16} className={acknowledged ? 'text-low' : 'text-medium'} />
                Confirm to enrich
                {!acknowledged && <span className="chip bg-medium text-surface">Required</span>}
              </span>
              <span className="mt-0.5 block">
                {covered === 1 ? 'This indicator' : `These ${covered || eligible.length} indicators`} can be sent to{' '}
                {chosen.length ? nameList(chosen.map((p) => p.name)) : 'the ticked sources'}, and{' '}
                {covered === 1 ? 'it is not confidential' : 'none are confidential'}.
              </span>
            </span>
          </label>
        </>
      )}

      {error && <ErrorBanner>{error}</ErrorBanner>}
    </Modal>
  );
}

function Choice({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`rounded-full border px-3 py-1.5 text-[12.5px] font-semibold transition-colors ${
        active ? 'border-brand bg-brand text-white' : 'border-line-strong bg-surface text-ink hover:bg-raised'
      }`}
    >
      {children}
    </button>
  );
}
