'use client';

import { useEffect, useRef, useState } from 'react';

interface Page<T, Cursor> {
  items: T[];
  nextPage: Cursor | null;
}

interface PagedState<T, Cursor> extends Page<T, Cursor> {
  key: string | null;
  loading: boolean;
  error: unknown;
}

export type FetchPage<T, Cursor> = (
  search: string,
  cursor: Cursor,
  signal: AbortSignal,
) => Promise<Page<T, Cursor>>;

function start<T, Cursor>(key: string | null): PagedState<T, Cursor> {
  return { key, items: [], nextPage: null, loading: key !== null, error: null };
}

/** Keeps the current list while its next batch loads and discards results for an old search. */
function usePaged<T, Cursor>(fetchPage: FetchPage<T, Cursor>, key: string | null, initial: Cursor) {
  const [stored, setStored] = useState<PagedState<T, Cursor>>(() => start(key));
  const state = stored.key === key ? stored : start<T, Cursor>(key);
  const request = useRef<AbortController | null>(null);
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;

  function load(search: string, page: Cursor, previous: T[]) {
    const controller = new AbortController();
    request.current = controller;
    setStored((prev) => ({
      ...(prev.key === search ? prev : start<T, Cursor>(search)),
      loading: true,
      error: null,
    }));
    void fetchRef.current(search, page, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        request.current = null;
        setStored({
          key: search,
          items: [...previous, ...result.items],
          nextPage: result.nextPage,
          loading: false,
          error: null,
        });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        request.current = null;
        setStored((prev) => ({ ...prev, loading: false, error }));
      },
    );
  }

  useEffect(() => {
    if (key !== null) load(key, initial, []);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [key, initial]);

  return {
    ...state,
    loadMore: () => {
      if (!request.current && key !== null && state.nextPage !== null) {
        load(key, state.nextPage, state.items);
      }
    },
  };
}

/** Fuzzy search always uses the initial batch; GitLab search covers results past its limit. */
export function usePickerList<T, Cursor>(
  fetchPage: FetchPage<T, Cursor>,
  initial: Cursor,
  query: string,
  search: string,
  keyOf: (item: T) => string | number,
  onError: (err: unknown) => void,
  restartSearch?: (continuation: Cursor) => Cursor,
) {
  const base = usePaged(fetchPage, '', initial);
  // Once a list goes past the first batch, keep the server fallback available even if the
  // reader has manually loaded its remaining unfiltered batches.
  const [searchFrom, setSearchFrom] = useState<Cursor | null>(null);
  const continuation = base.nextPage;
  useEffect(() => {
    if (continuation !== null && searchFrom === null) {
      setSearchFrom(restartSearch?.(continuation) ?? initial);
    }
  }, [continuation, initial, restartSearch, searchFrom]);
  const overflow = searchFrom !== null;
  const remote = usePaged(
    fetchPage,
    overflow && search !== '' ? search : null,
    searchFrom ?? initial,
  );
  const currentRemote = search === query ? remote.items : [];
  const items = [
    ...new Map([...base.items, ...currentRemote].map((item) => [keyOf(item), item])).values(),
  ];
  const serverMatches = new Set(currentRemote.map(keyOf));

  useEffect(() => {
    if (base.error) onError(base.error);
    if (remote.error) onError(remote.error);
  }, [base.error, remote.error, onError]);

  const active = query ? remote : base;
  return {
    items,
    serverMatches,
    overflow,
    loading: base.loading || (overflow && query !== '' && (query !== search || remote.loading)),
    error: base.error ?? active.error,
    more: query === search && active.nextPage !== null,
    loadMore: active.loadMore,
  };
}
