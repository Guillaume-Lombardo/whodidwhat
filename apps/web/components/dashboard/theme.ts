'use client';

import { useEffect, useState } from 'react';

/**
 * Chart colors, chosen per theme (dark uses its own steps, not an automatic flip). Categorical
 * slots follow the entity in a fixed order and were checked for colour-vision deficiencies
 * (adjacent pairs) and against each surface; light slots under 3:1 contrast are backed by the
 * legend and the summary table. Additions/deletions use a blue/red diverging pair.
 */
export interface ChartTheme {
  mode: 'light' | 'dark';
  slots: readonly string[];
  others: string;
  added: string;
  removed: string;
  surface: string;
  text: string;
  muted: string;
  grid: string;
  zoomFill: string;
}

export const LIGHT: ChartTheme = {
  mode: 'light',
  slots: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'],
  others: '#a1a1aa',
  added: '#257de0',
  removed: '#ec4647',
  surface: '#ffffff',
  text: '#3f3f46',
  muted: '#71717a',
  grid: '#e4e4e7',
  zoomFill: 'rgba(99,102,241,0.12)',
};

export const DARK: ChartTheme = {
  mode: 'dark',
  slots: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'],
  others: '#71717a',
  added: '#338ced',
  removed: '#eb6263',
  surface: '#18181b',
  text: '#d4d4d8',
  muted: '#a1a1aa',
  grid: '#27272a',
  zoomFill: 'rgba(129,140,248,0.18)',
};

export function slotColor(theme: ChartTheme, slot: number | null): string {
  return slot === null ? theme.others : (theme.slots[slot] ?? theme.others);
}

/** Follows the theme toggle (`<html data-theme>`). */
export function useChartTheme(): ChartTheme {
  const [theme, setTheme] = useState<ChartTheme>(LIGHT);
  useEffect(() => {
    const root = document.documentElement;
    const read = () => setTheme(root.dataset.theme === 'dark' ? DARK : LIGHT);
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, []);
  return theme;
}
