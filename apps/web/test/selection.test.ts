import { describe, expect, it } from 'vitest';
import { parseEntry, parseSelection, selectionSearch } from '../lib/selection';

describe('selection in the URL', () => {
  it('parses ids and branches', () => {
    expect(parseEntry('101')).toEqual({ id: 101, branch: null });
    expect(parseEntry('101:release/1.0')).toEqual({ id: 101, branch: 'release/1.0' });
    expect(parseEntry('101:a,b')).toEqual({ id: 101, branch: 'a,b' });
  });
  it.each(['', '0', '-1', 'abc', '1e3', '101:', '101:a b', '101:a:b', `1:${'x'.repeat(256)}`])(
    'drops %j',
    (v) => {
      expect(parseEntry(v)).toBeNull();
    },
  );
  it('deduplicates and caps', () => {
    expect(parseSelection(['1:main', '2', '1:dev', 'x', '3'], 2)).toEqual([
      { id: 1, branch: 'main' },
      { id: 2, branch: null },
    ]);
  });
  it('round-trips through the query string, keeping other parameters', () => {
    const entries = [
      { id: 101, branch: 'release/1.0' },
      { id: 102, branch: 'feat&x=1' },
      { id: 103, branch: null },
    ];
    const qs = selectionSearch('?tab=x&p=9', entries);
    const params = new URLSearchParams(qs);
    expect(params.get('tab')).toBe('x');
    expect(parseSelection(params.getAll('p'), 10)).toEqual(entries);
    expect(selectionSearch('', [])).toBe('');
  });
});
