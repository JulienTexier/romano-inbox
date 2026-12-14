import type { RawStatus } from './posts';

const SOURCE = 'https://api.fxtwitter.com/2/profile/FabrizioRomano/statuses';

export type FetchOptions = {
  fetchImpl?: typeof fetch;
  /** Most requests started in total before giving up. */
  maxRequests?: number;
  /** Most requests in flight at once. */
  parallel?: number;
  /** How long to wait for an answer before starting another request alongside it. */
  hedgeMs?: number;
  /** A single request that takes longer than this is aborted and counts as failed. */
  timeoutMs?: number;
};

// FxTwitter fails at random (404 or 500), and a failure takes ~5 s to arrive, while a success
// takes ~0.3 s. So instead of waiting for each failure before retrying, start another request
// whenever the current ones are slow, keep a few in flight, and take the first good answer.
export function fetchLatest(opts: FetchOptions = {}): Promise<RawStatus[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxRequests = opts.maxRequests ?? 6;
  const parallel = opts.parallel ?? 3;
  const hedgeMs = opts.hedgeMs ?? 800;
  const timeoutMs = opts.timeoutMs ?? 8_000;

  return new Promise((resolve, reject) => {
    const controllers = new Set<AbortController>();
    const hedgeTimers: ReturnType<typeof setTimeout>[] = [];
    let started = 0;
    let failed = 0;
    let settled = false;
    let lastError: unknown = new Error('fetch failed');

    const finish = () => {
      settled = true;
      hedgeTimers.forEach(clearTimeout);
      controllers.forEach((c) => c.abort());
      controllers.clear();
    };

    const launch = () => {
      if (settled || started >= maxRequests || controllers.size >= parallel) return;
      started++;
      const controller = new AbortController();
      controllers.add(controller);
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      attempt(fetchImpl, controller.signal)
        .then((results) => {
          if (settled) return;
          finish();
          resolve(results);
        })
        .catch((e) => {
          if (settled) return;
          lastError = e;
          failed++;
          controllers.delete(controller);
          if (failed >= maxRequests) {
            finish();
            reject(lastError);
          } else {
            launch();
          }
        })
        .finally(() => clearTimeout(timer));
    };

    launch();
    for (let i = 1; i < parallel; i++) hedgeTimers.push(setTimeout(launch, hedgeMs * i));
  });
}

async function attempt(fetchImpl: typeof fetch, signal: AbortSignal): Promise<RawStatus[]> {
  const res = await fetchImpl(SOURCE, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { results?: RawStatus[] };
  return body.results ?? [];
}
