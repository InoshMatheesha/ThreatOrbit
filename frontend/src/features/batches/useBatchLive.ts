import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type Batch } from '../../lib/api';

const REFRESH_MS = 1500;
/** Safety net when the event stream is cut by a proxy (e.g. hosting platform limits). */
const POLL_MS = 5000;
/** Pause between queue ticks in serverless mode (each tick itself runs for several seconds). */
const TICK_GAP_MS = 1500;

/** Each refresh re-reads every lookup on the server, so a batch of thousands refreshes less often (at most 15 s apart). */
const refreshEvery = (lookups: number) => Math.min(15_000, Math.max(REFRESH_MS, lookups * 1.5));

/**
 * Loads a batch and follows it until it is terminal. `version` increments whenever
 * results may have changed, so tables can refetch.
 *
 * - Servers with background workers (BullMQ / in-process): Server-Sent Events plus a slow poll.
 * - Serverless hosting (database queue): there are no background workers, so while the
 *   batch is open this page advances the queue itself, one tick at a time.
 */
export function useBatchLive(id: string) {
  const [batch, setBatch] = useState<Batch | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const pending = useRef<number | null>(null);
  const interval = refreshEvery(batch?.counters.total ?? 0);

  const reload = useCallback(async () => {
    try {
      setBatch(await api.getBatch(id));
      setVersion((v) => v + 1);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [id]);

  const scheduleReload = useCallback(() => {
    if (pending.current !== null) return;
    pending.current = window.setTimeout(() => {
      pending.current = null;
      void reload();
    }, interval);
  }, [reload, interval]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const terminal = batch?.terminal ?? false;
  useEffect(() => {
    if (!batch || terminal) return;
    let stopped = false;
    let source: EventSource | null = null;
    let poll: number | undefined;

    const followWithEvents = () => {
      source = new EventSource(`/api/batches/${id}/events`);
      source.addEventListener('progress', scheduleReload);
      source.addEventListener('done', () => {
        source?.close();
        void reload();
      });
      source.addEventListener('deleted', () => {
        source?.close();
        setError('This batch was deleted');
      });
      poll = window.setInterval(() => void reload(), Math.max(POLL_MS, interval));
    };

    const driveQueue = async () => {
      let refreshedAt = Date.now();
      while (!stopped) {
        try {
          const result = await api.tickQueue();
          if (result.mode !== 'database') {
            if (!stopped) followWithEvents();
            return;
          }
          if (result.pending === 0 || Date.now() - refreshedAt >= interval) {
            await reload();
            refreshedAt = Date.now();
          }
        } catch {
          // Transient (e.g. cold start); keep going.
        }
        await new Promise((r) => setTimeout(r, TICK_GAP_MS));
      }
    };
    void driveQueue();

    return () => {
      stopped = true;
      source?.close();
      if (poll !== undefined) clearInterval(poll);
    };
    // Re-subscribe only when the batch switches between active and terminal (e.g. after a retry).
  }, [id, terminal, Boolean(batch)]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(
    () => () => {
      if (pending.current !== null) clearTimeout(pending.current);
    },
    [],
  );

  return { batch, error, version, reload };
}
