import { describe, expect, it } from 'vitest';
import {
  fitsInUrl,
  isValidBranchName,
  MAX_SELECTION_QUERY_LENGTH,
  parseEntry,
  parseSelection,
  selectionSearch,
} from '../lib/selection';

describe('selection in the URL', () => {
  it('parses ids and branches', () => {
    expect(parseEntry('101')).toEqual({ id: 101, branch: null });
    expect(parseEntry('101:release/1.0')).toEqual({ id: 101, branch: 'release/1.0' });
    expect(parseEntry('101:a,b')).toEqual({ id: 101, branch: 'a,b' });
  });
  it.each([
    '',
    '0',
    '-1',
    'abc',
    '1e3',
    '101:',
    '101:a b',
    '101:a:b',
    `1:${'x'.repeat(256)}`,
    '1:-x',
    '1:--upload-pack=x',
    '1:a..b',
    '1:HEAD@{1}',
    '1:@',
    '1:a.lock',
    '1:.hidden',
    '1:a/.b',
    '1:a//b',
    '1:a/',
    '1:a~1',
    '1:a^',
    '1:a\\b',
    '1:a\u0000',
    '1:a\u007f',
  ])('drops %j', (v) => {
    expect(parseEntry(v)).toBeNull();
  });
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
    const qs = selectionSearch('?tab=x&p=9&i=old', entries, 'https://gitlab.example.com');
    const params = new URLSearchParams(qs);
    expect(params.get('tab')).toBe('x');
    expect(params.get('i')).toBe('https://gitlab.example.com');
    expect(parseSelection(params.getAll('p'), 10)).toEqual(entries);
    // An empty selection drops the instance too.
    expect(selectionSearch('?i=x&p=1', [], 'https://gitlab.example.com')).toBe('');
  });
  it('accepts real branch names', () => {
    for (const b of ['main', 'release/1.0', 'feat/x-y_z', 'v1.2.3', 'a@b', 'user/a.b']) {
      expect(isValidBranchName(b)).toBe(true);
    }
  });
  it('keeps the selection within a shareable URL', () => {
    const instance = 'https://gitlab.example.com';
    const long = 'b'.repeat(250);
    const entries = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, branch: long }));
    expect(fitsInUrl(entries.slice(0, 20), instance)).toBe(true);
    expect(selectionSearch('', entries, instance).length).toBeGreaterThan(
      MAX_SELECTION_QUERY_LENGTH,
    );
    expect(fitsInUrl(entries, instance)).toBe(false);
  });
});
