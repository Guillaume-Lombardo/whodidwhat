import { describe, expect, it } from 'vitest';
import {
  InstanceError,
  normalizeInstanceUrl,
  parseAllowlist,
  resolveInstance,
} from '../lib/instance';

const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof InstanceError) return err.code;
    throw err;
  }
  return 'ok';
};

describe('normalizeInstanceUrl', () => {
  it.each([
    ['gitlab.example.com', 'https://gitlab.example.com'],
    ['https://GitLab.Example.com/', 'https://gitlab.example.com'],
    ['https://gitlab.example.com:443', 'https://gitlab.example.com'],
    ['https://gitlab.example.com:8443/', 'https://gitlab.example.com:8443'],
    ['https://example.com/gitlab/', 'https://example.com/gitlab'],
    ['  https://example.com/tools/gitlab  ', 'https://example.com/tools/gitlab'],
  ])('%j → %j', (input, expected) => {
    expect(normalizeInstanceUrl(input, false)).toBe(expected);
  });

  it('refuses http:// without the development flag', () => {
    expect(code(() => normalizeInstanceUrl('http://gitlab.example.com', false))).toBe(
      'insecure_instance',
    );
    expect(normalizeInstanceUrl('http://127.0.0.1:4010/gitlab', true)).toBe(
      'http://127.0.0.1:4010/gitlab',
    );
  });

  it.each([
    '',
    'ftp://gitlab.example.com',
    'https://user:pw@gitlab.example.com',
    'https://gitlab.example.com/?x=1',
    'https://gitlab.example.com/#frag',
    'https://gitlab.example.com?',
    'https://example.com/a//b',
    'https://',
    'javascript:alert(1)',
  ])('rejects %j', (input) => {
    expect(code(() => normalizeInstanceUrl(input, true))).not.toBe('ok');
  });
});

describe('parseAllowlist', () => {
  it('defaults to the default instance', () => {
    expect(parseAllowlist(undefined, 'https://a.example', false)).toEqual(['https://a.example']);
    expect(parseAllowlist('  ', 'https://a.example', false)).toEqual(['https://a.example']);
  });
  it('accepts hosts and base URLs, comma or space separated, deduplicated', () => {
    expect(
      parseAllowlist(
        'a.example, https://b.example/gitlab  https://A.example/',
        'https://a.example',
        false,
      ),
    ).toEqual(['https://a.example', 'https://b.example/gitlab']);
  });
  it('requires the default instance in the list', () => {
    expect(code(() => parseAllowlist('b.example', 'https://a.example', false))).toBe(
      'instance_not_allowed',
    );
  });
  it('refuses http entries without the flag', () => {
    expect(code(() => parseAllowlist('http://a.example', 'https://a.example', false))).toBe(
      'insecure_instance',
    );
  });
});

describe('resolveInstance', () => {
  const allowed = ['https://gitlab.example.com', 'https://example.com/gitlab'];
  it('accepts allowed instances in any equivalent spelling', () => {
    expect(resolveInstance('https://GITLAB.example.com/', allowed, false)).toBe(
      'https://gitlab.example.com',
    );
    expect(resolveInstance('example.com/gitlab', allowed, false)).toBe(
      'https://example.com/gitlab',
    );
  });
  it.each([
    'https://evil.example.com',
    'https://gitlab.example.com.evil.com',
    'https://gitlab.example.com/other',
    'https://example.com',
    'https://example.com/gitlab/sub',
    'https://gitlab.example.com:8443',
  ])('refuses %j (not in the list)', (input) => {
    expect(code(() => resolveInstance(input, allowed, false))).toBe('instance_not_allowed');
  });
  it('refuses http even when the host is allowed', () => {
    expect(code(() => resolveInstance('http://gitlab.example.com', allowed, false))).toBe(
      'insecure_instance',
    );
    // With the flag, http://host is a different instance than https://host.
    expect(code(() => resolveInstance('http://gitlab.example.com', allowed, true))).toBe(
      'instance_not_allowed',
    );
  });
});
