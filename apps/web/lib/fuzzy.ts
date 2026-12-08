export interface FuzzyMatch {
  score: number;
  /** Half-open UTF-16 ranges in the original text. */
  ranges: [start: number, end: number][];
}

function fold(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('ς', 'σ');
}

/** Case- and accent-insensitive subsequence search. Prefer exact, prefix and compact matches. */
export function fuzzyMatch(text: string, query: string): FuzzyMatch | null {
  const needle = fold(query.trim()).slice(0, 100);
  if (!needle) return { score: 0, ranges: [] };

  let haystack = '';
  const offsets: FuzzyMatch['ranges'] = [];
  for (const part of text.matchAll(/\P{M}\p{M}*|\p{M}+/gu)) {
    const chars = fold(part[0]);
    haystack += chars;
    for (let i = 0; i < chars.length; i++) offsets.push([part.index, part.index + part[0].length]);
  }

  const indices: number[] = [];
  const exact = haystack.indexOf(needle);
  let score: number;
  if (exact >= 0) {
    for (let i = 0; i < needle.length; i++) indices.push(exact + i);
    score = haystack === needle ? 400 : exact === 0 ? 300 : 200 - Math.min(exact, 99);
  } else {
    let pos = 0;
    for (let i = 0; i < needle.length; i++) {
      const match = haystack.indexOf(needle[i] ?? '', pos);
      if (match < 0) return null;
      indices.push(match);
      pos = match + 1;
    }
    const first = indices[0] ?? 0;
    const gaps = pos - first - needle.length;
    score = 100 - Math.min(gaps, 80) - Math.min(first, 20);
  }

  const ranges: FuzzyMatch['ranges'] = [];
  for (const index of indices) {
    const offset = offsets[index];
    if (!offset) continue;
    const last = ranges.at(-1);
    if (last && last[1] >= offset[0]) last[1] = offset[1];
    else ranges.push([...offset]);
  }
  return { score, ranges };
}

export interface FuzzyResult<T> {
  item: T;
  nameMatch: FuzzyMatch | null;
  pathMatch: FuzzyMatch | null;
}

export function fuzzyResults<T>(
  items: readonly T[],
  search: string,
  fields: (item: T) => readonly [name: string, path: string],
  include: (item: T) => boolean = () => false,
): FuzzyResult<T>[] {
  return items
    .flatMap((item) => {
      const [name, path] = fields(item);
      const nameMatch = fuzzyMatch(name, search);
      const pathMatch = fuzzyMatch(path, search);
      if (!nameMatch && !pathMatch && !include(item)) return [];
      return [{ item, nameMatch, pathMatch }];
    })
    .sort((a, b) => score(b) - score(a));
}

const score = (result: FuzzyResult<unknown>) =>
  Math.max(result.nameMatch?.score ?? -1, result.pathMatch?.score ?? -1);
