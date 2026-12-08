import type { FuzzyMatch } from '@/lib/fuzzy';

export function Highlighted({ text, match }: { text: string; match?: FuzzyMatch | null }) {
  if (!match?.ranges.length) return text;

  const parts: React.ReactNode[] = [];
  let previous = 0;
  for (const [start, end] of match.ranges) {
    parts.push(
      text.slice(previous, start),
      <mark
        key={start}
        className="rounded-sm bg-amber-200 font-semibold text-inherit dark:bg-amber-900"
      >
        {text.slice(start, end)}
      </mark>,
    );
    previous = end;
  }
  return <>{[...parts, text.slice(previous)]}</>;
}
