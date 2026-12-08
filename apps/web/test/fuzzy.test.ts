import { describe, expect, it } from 'vitest';
import { fuzzyMatch, fuzzyResults } from '../lib/fuzzy';

function highlighted(text: string, search: string) {
  return fuzzyMatch(text, search)?.ranges.map(([start, end]) => text.slice(start, end));
}

describe('fuzzy search', () => {
  it('matches ordered subsequences and returns ranges in the original text', () => {
    expect(highlighted('whodidwhat', 'WDW')).toEqual(['w', 'd', 'w']);
    expect(highlighted('g1lom/whodidwhat', 'g1/who')).toEqual(['g1', '/who']);
    expect(highlighted('Ame\u0301lie / Café', 'ÉL/CAFE')).toEqual(['e\u0301l', '/', 'Café']);
    expect(highlighted('🗺️ Maps', '🗺')).toEqual(['🗺️']);
    expect(highlighted('ΟΣ', 'ΟΣ')).toEqual(['ΟΣ']);
    expect(highlighted('ΟΣ', 'ος')).toEqual(['ΟΣ']);
    expect(fuzzyMatch('whodidwhat', 'zzz')).toBeNull();
    expect(fuzzyMatch('whodidwhat', 'www')).toBeNull();
  });

  it('ranks matches across names and paths, keeping source order for ties and empty searches', () => {
    const entries = [
      ['Whitespace', 'docs/whitespace'],
      ['Who is who', 'people/who-is-who'],
      ['Who', 'example/who'],
      ['Information', 'company/who-works-here'],
      ['Who else', 'people/who-else'],
      ['Ignored', 'company/ignored'],
    ] as const;
    expect(fuzzyResults(entries, 'who', (row) => row).map(({ item }) => item[0])).toEqual([
      'Who',
      'Who is who',
      'Who else',
      'Information',
    ]);
    expect(fuzzyResults(entries, '', (row) => row).map(({ item }) => item)).toEqual(entries);
  });
});
