import { createHash } from 'node:crypto';
import { test as base, expect, type Page } from '@playwright/test';

/**
 * Each test is its own client for the sign-in rate limit: the app trusts one proxy hop
 * (WDW_TRUSTED_PROXY_HOPS=1) and every test sends its own X-Forwarded-For.
 */
export const test = base.extend({
  // eslint-disable-next-line no-empty-pattern
  extraHTTPHeaders: async ({}, use, testInfo) => {
    const [a = 0, b = 0, c = 0] = createHash('sha256').update(testInfo.testId).digest();
    await use({ 'x-forwarded-for': `10.${String(a)}.${String(b)}.${String(c)}` });
  },
});
export { expect };

export const BASE = '/whodidwhat';
export const GOOD_TOKEN = 'glpat-good-token-0001';

export async function signIn(
  page: Page,
  token = GOOD_TOKEN,
  query = '',
  openPicker = true,
): Promise<void> {
  await page.goto(`${BASE}${query}`);
  await page.getByLabel('Access token').fill(token);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Analysed projects' })).toBeVisible();
  await expect(page.getByText('Checking analysed projects…')).toBeHidden();
  const toggle = page.getByRole('button', { name: 'Choose projects to analyse', expanded: false });
  if (openPicker && (await toggle.isVisible())) await toggle.click();
}

export function selectionParams(page: Page): string[] {
  return new URL(page.url()).searchParams.getAll('p');
}
