import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { emptyState, markRead, mergeFetched, type InboxState } from './inbox';
import type { Post } from './posts';
import { fetchLatest as defaultFetchLatest } from './source';
import { loadState, saveState } from './storage';

export type UseInbox = {
  posts: Post[]; // newest first
  status: string;
  refreshing: boolean;
  loaded: boolean; // saved state has been read
  everChecked: boolean; // a fetch has succeeded at least once
  maybeGap: boolean;
  refresh(): Promise<void>;
  read(ids: string[]): void;
};

// After a failed check, try again by itself while the app is open: the source's outages are usually short.
const RETRY_DELAYS_MS = [15_000, 45_000, 120_000, 300_000];

function clock(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function useInbox(
  deps: { fetchLatest?: typeof defaultFetchLatest; retryDelaysMs?: number[] } = {},
): UseInbox {
  const fetchLatest = deps.fetchLatest ?? defaultFetchLatest;
  const fetchRef = useRef(fetchLatest);
  fetchRef.current = fetchLatest;
  const delaysRef = useRef(deps.retryDelaysMs ?? RETRY_DELAYS_MS);
  delaysRef.current = deps.retryDelaysMs ?? RETRY_DELAYS_MS;
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const failures = useRef(0);

  const stateRef = useRef<InboxState>(emptyState());
  const loadedRef = useRef(false);
  const runningRef = useRef(false);
  const saveChain = useRef<Promise<void>>(Promise.resolve());
  const [state, setState] = useState<InboxState>(emptyState());
  const [status, setStatus] = useState('Loading…');
  const [refreshing, setRefreshing] = useState(false);
  const [loaded, setLoaded] = useState(false);

  const commit = useCallback((next: InboxState) => {
    stateRef.current = next;
    setState(next);
    // Saves run one after another so an older snapshot never lands last.
    saveChain.current = saveChain.current
      .then(() => saveState(next))
      .catch((e) => console.warn('Could not save the inbox', e));
  }, []);

  const clearRetry = useCallback(() => {
    if (retryTimer.current) clearTimeout(retryTimer.current);
    retryTimer.current = null;
  }, []);

  // `quiet` checks (automatic retries) update the status line but don't show the pull-to-refresh spinner.
  const check = useCallback(
    async (quiet: boolean) => {
      if (runningRef.current || !loadedRef.current) return;
      clearRetry();
      runningRef.current = true;
      if (quiet) setStatus('Checking again…');
      else setRefreshing(true);
      try {
        const fetched = await fetchRef.current();
        const nowSec = Math.floor(Date.now() / 1000);
        // Merge into the latest state: posts read while fetching stay read.
        const { state: next, added } = mergeFetched(stateRef.current, fetched, nowSec);
        commit(next);
        failures.current = 0;
        setStatus(added > 0 ? `${added} new just now` : `Up to date · ${clock(new Date())}`);
      } catch {
        const delays = delaysRef.current;
        const delay = delays[Math.min(failures.current, delays.length - 1)];
        failures.current++;
        setStatus("Couldn't check · trying again soon");
        if (AppState.currentState !== 'background') {
          retryTimer.current = setTimeout(() => void checkRef.current(true), delay);
        }
      } finally {
        runningRef.current = false;
        setRefreshing(false);
      }
    },
    [commit, clearRetry],
  );
  const checkRef = useRef(check);
  checkRef.current = check;

  const refresh = useCallback(() => check(false), [check]);

  const read = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) return;
      commit(markRead(stateRef.current, ids));
    },
    [commit],
  );

  useEffect(() => {
    let cancelled = false;
    loadState().then((saved) => {
      if (cancelled) return;
      stateRef.current = saved;
      loadedRef.current = true;
      setState(saved);
      setLoaded(true);
      void refresh();
    });
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') void refresh();
      else if (s === 'background') clearRetry();
    });
    return () => {
      cancelled = true;
      sub.remove();
      clearRetry();
    };
  }, [refresh, clearRetry]);

  const posts = [...state.inbox].reverse();
  return { posts, status, refreshing, loaded, everChecked: state.lastChecked !== null, maybeGap: state.maybeGap, refresh, read };
}
