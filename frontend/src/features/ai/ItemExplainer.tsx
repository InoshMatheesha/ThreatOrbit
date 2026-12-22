import { ChevronDownIcon, RefreshIcon } from '../../components/icons';
import { ErrorBanner, Skeleton, Spinner } from '../../components/ui';
import { api } from '../../lib/api';
import { AiDisclaimer } from './BatchExplainer';
import { useExplanation } from './explain';

const CONFIDENCE: Record<'low' | 'medium' | 'high', string> = {
  low: 'Evidence: limited',
  medium: 'Evidence: moderate',
  high: 'Evidence: strong',
};

interface Props {
  batchId: string;
  index: number;
  /** Evidence that could not be read yet because of request limits. */
  notRead: string[];
  /** Writing an explanation also reads more evidence, which the panel below shows. */
  onExplained: () => void;
}

/** What one indicator is and why it was flagged: plain text first, the technical detail one click away. */
export function ItemExplainer({ batchId, index, notRead, onExplained }: Props) {
  const ai = useExplanation(
    {
      load: () => api.getItemExplanation(batchId, index),
      generate: async (refresh) => {
        const result = await api.explainItem(batchId, index, refresh);
        onExplained();
        return result;
      },
    },
    [batchId, index],
  );

  if (ai.loading) return <Skeleton className="h-24 w-full" />;
  if (!ai.enabled) return null;
  const x = ai.data?.explanation;

  if (!x) {
    return (
      <section className="space-y-3 rounded-2xl border border-line bg-raised/50 p-4">
        <div>
          <h3 className="text-[14px] font-semibold">Analysis</h3>
          <p className="mt-0.5 text-muted">Why it was flagged, what was reported about it, and what to do.</p>
        </div>
        {ai.error && <ErrorBanner>{ai.error}</ErrorBanner>}
        <button type="button" className="btn-primary" disabled={ai.busy} onClick={() => void ai.generate()}>
          {ai.busy ? (
            <>
              <Spinner /> Reading the evidence…
            </>
          ) : (
            'Analyse this indicator'
          )}
        </button>
      </section>
    );
  }

  return (
    <section className="overflow-hidden rounded-2xl border border-line bg-raised/50">
      <div className="space-y-4 p-4">
        <div className="flex items-center justify-between gap-2">
          <span className="eyebrow">AI analysis</span>
          <button
            type="button"
            className="btn-ghost !min-h-8 !px-2"
            disabled={ai.busy}
            onClick={() => void ai.generate(true)}
            aria-label="Update analysis"
            title="Update analysis"
          >
            {ai.busy ? <Spinner /> : <RefreshIcon size={15} />}
          </button>
        </div>
        {ai.data!.stale && <p className="text-medium">There is newer evidence. Update the analysis to include it.</p>}
        {ai.error && <ErrorBanner>{ai.error}</ErrorBanner>}

        <div className="space-y-2 text-[14px] leading-relaxed">
          <h3 className="text-[17px] leading-snug font-semibold tracking-tight">{x.headline}</h3>
          <p>{x.whatIsIt}</p>
          <p>{x.whyItMatters}</p>
        </div>

        {x.nextSteps.length > 0 && (
          <div>
            <div className="eyebrow mb-1.5">What to do</div>
            <ul className="list-disc space-y-1 pl-5">
              {x.nextSteps.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
          </div>
        )}
        <p className="text-[12px] text-muted">{CONFIDENCE[x.confidence]}</p>
      </div>

      {x.technical.length > 0 && (
        <details className="group border-t border-line">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 font-semibold hover:bg-raised [&::-webkit-details-marker]:hidden">
            Technical details
            <ChevronDownIcon size={16} className="text-muted transition group-open:rotate-180" />
          </summary>
          <div className="space-y-5 px-4 pt-1 pb-4">
            {x.technical.map((t) => (
              <div key={t.source}>
                <h4 className="font-semibold">{t.source}</h4>
                <p className="mt-1 leading-relaxed">{t.explanation}</p>
                {t.facts.length > 0 && (
                  <ul className="mt-2 space-y-1 border-l-2 border-line-strong pl-3 text-muted">
                    {t.facts.map((f) => (
                      <li key={f} className="break-words">
                        {f}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
            {notRead.length > 0 && (
              <p className="text-[12px] text-muted">Not included yet: {notRead.join(', ')}. Update the analysis in a minute to add it.</p>
            )}
          </div>
        </details>
      )}

      <div className="border-t border-line px-4 py-3">
        <AiDisclaimer provider={ai.status?.providerName} />
      </div>
    </section>
  );
}
