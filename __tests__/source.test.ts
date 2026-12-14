import { fetchLatest, SOURCES } from '../src/source';

const ok = (results: unknown[]) => ({ ok: true, json: async () => ({ results }) });
const bad = (status: number) => ({ ok: false, status });
// A request that never answers until it is aborted.
const stall = (_url: string, init?: { signal?: AbortSignal }) =>
  new Promise<never>((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
  });
// Answers after `ms`, unless aborted first.
const after = <T,>(ms: number, value: T) => (_url: string, init?: { signal?: AbortSignal }) =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => resolve(value), ms);
    init?.signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new Error('aborted'));
    });
  });

test('keeps going after failures', async () => {
  const fetchImpl = jest.fn()
    .mockResolvedValueOnce(bad(404))
    .mockResolvedValueOnce(bad(500))
    .mockResolvedValueOnce(ok([{ id: '1', created_at: '' }]));
  await expect(fetchLatest({ fetchImpl, hedgeMs: 1000 })).resolves.toHaveLength(1);
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});

test('throws the last error once every request has failed', async () => {
  const fetchImpl = jest.fn().mockResolvedValue(bad(404));
  await expect(fetchLatest({ fetchImpl, maxRequests: 4, hedgeMs: 5 })).rejects.toThrow('404');
  expect(fetchImpl).toHaveBeenCalledTimes(4);
});

test('a slow request gets a parallel one, and the first good answer wins', async () => {
  const fetchImpl = jest.fn()
    .mockImplementationOnce(after(1000, bad(500)))
    .mockImplementationOnce(after(5, ok([{ id: 'fast', created_at: '' }])));
  const t0 = Date.now();
  await expect(fetchLatest({ fetchImpl: fetchImpl as unknown as typeof fetch, hedgeMs: 20 })).resolves.toEqual([
    { id: 'fast', created_at: '' },
  ]);
  expect(Date.now() - t0).toBeLessThan(500);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

test('aborts the requests still in flight once one succeeds', async () => {
  const signals: AbortSignal[] = [];
  const fetchImpl = jest.fn((url: string, init?: { signal?: AbortSignal }) => {
    signals.push(init!.signal!);
    return signals.length === 1 ? stall(url, init) : Promise.resolve(ok([]));
  }) as unknown as typeof fetch;
  await fetchLatest({ fetchImpl, hedgeMs: 5 });
  expect(signals[0].aborted).toBe(true);
});

test('never has more than `parallel` requests in flight', async () => {
  let inFlight = 0;
  let peak = 0;
  const fetchImpl = jest.fn((_url: string, init?: { signal?: AbortSignal }) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    return after(30, bad(500))(_url, init).finally(() => inFlight--);
  }) as unknown as typeof fetch;
  await expect(fetchLatest({ fetchImpl, parallel: 2, maxRequests: 6, hedgeMs: 1 })).rejects.toThrow('500');
  expect(peak).toBe(2);
  expect(fetchImpl).toHaveBeenCalledTimes(6);
});

test('a stalled request times out and is replaced', async () => {
  const fetchImpl = jest.fn()
    .mockImplementationOnce(stall)
    .mockResolvedValueOnce(ok([]));
  await expect(fetchLatest({ fetchImpl, parallel: 1, timeoutMs: 30 })).resolves.toEqual([]);
});

test('fails fast when every request errors immediately (offline)', async () => {
  const fetchImpl = jest.fn().mockRejectedValue(new TypeError('Network request failed'));
  const t0 = Date.now();
  await expect(fetchLatest({ fetchImpl })).rejects.toThrow('Network request failed');
  expect(Date.now() - t0).toBeLessThan(200);
});

test('tries the with_replies feed first, then alternates with the plain one', async () => {
  const fetchImpl = jest.fn().mockResolvedValue(bad(500));
  await expect(fetchLatest({ fetchImpl, parallel: 1, maxRequests: 3 })).rejects.toThrow('500');
  expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual([SOURCES[0], SOURCES[1], SOURCES[0]]);
  expect(SOURCES[0]).toMatch(/\?with_replies=1$/);
});
