'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export interface PagedState<T> {
  items: T[];
  loading: boolean;
  /** null when every page is loaded. */
  nextPage: number | null;
  error: unknown;
  loadMore: () => void;
}

/** Offset-paginated list loaded page by page ("Load more"). */
export function usePaged<T>(
  fetchPage: (page: number) => Promise<{ items: T[]; nextPage: number | null }>,
  enabled = true,
): PagedState<T> {
  const [items, setItems] = useState<T[]>([]);
  const [loading, setLoading] = useState(enabled);
  const [nextPage, setNextPage] = useState<number | null>(1);
  const [error, setError] = useState<unknown>(null);
  const inFlight = useRef(false);
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;

  const load = useCallback((page: number) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    setError(null);
    fetchRef
      .current(page)
      .then((result) => {
        setItems((prev) => (page === 1 ? result.items : [...prev, ...result.items]));
        setNextPage(result.nextPage);
      })
      .catch((err: unknown) => setError(err))
      .finally(() => {
        inFlight.current = false;
        setLoading(false);
      });
  }, []);

  useEffect(() => {
    if (enabled) load(1);
  }, [enabled, load]);

  return {
    items,
    loading,
    nextPage,
    error,
    loadMore: () => {
      if (nextPage !== null) load(nextPage);
    },
  };
}
