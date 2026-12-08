import { expect, type Page } from '@playwright/test';

export const BASE = '/whodidwhat';
export const GOOD_TOKEN = 'glpat-good-token-0001';

export async function signIn(page: Page, token = GOOD_TOKEN, query = ''): Promise<void> {
  await page.goto(`${BASE}${query}`);
  await page.getByLabel('Access token').fill(token);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Choose projects' })).toBeVisible();
}

export function selectionParams(page: Page): string[] {
  return new URL(page.url()).searchParams.getAll('p');
}
