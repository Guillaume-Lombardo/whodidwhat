import { timeWindow, type AggregateData } from '@/lib/aggregate';

// A project filter can shorten the timeline. Limit only the displayed range.
export function visiblePeriod(
  period: AggregateData['period'],
  timeline: AggregateData['timeline'],
): AggregateData['period'] {
  if (!period || !timeline) return null;
  const clamp = (ms: number) => Math.max(timeline[0], Math.min(ms, timeline[1]));
  return [clamp(period[0]), clamp(period[1])];
}

export function zoomPeriod(
  xs: readonly number[],
  timeline: [number, number],
  requested: AggregateData['period'],
  start: number,
  end: number,
): AggregateData['period'] {
  const [from, to] = requested ?? [-Infinity, Infinity];
  let [left, right] = timeWindow(xs, timeline[0], start, end);
  // Keep a date on or beyond the edge. Moving an interior handle to the edge opens that side.
  if (start <= 0) left = from <= timeline[0] ? from : -Infinity;
  if (end >= 100) right = to >= timeline[1] ? to : Infinity;
  return left === -Infinity && right === Infinity ? null : [left, right];
}
