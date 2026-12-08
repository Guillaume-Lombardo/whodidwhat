import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { BASE, signIn } from './helpers';

/** Screenshots for documentation and reviews: `WDW_SCREENSHOTS_DIR=<dir> pnpm test:e2e`. */
const dir = process.env.WDW_SCREENSHOTS_DIR;

for (const scheme of ['light', 'dark'] as const) {
  test(`screenshots (${scheme})`, async ({ page }) => {
    test.skip(!dir, 'WDW_SCREENSHOTS_DIR not set');
    const out = dir ?? '';
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto(BASE);
    await expect(page.getByRole('heading', { name: 'Sign in with a GitLab token' })).toBeVisible();
    await page.screenshot({ path: join(out, `login-${scheme}.png`) });

    await signIn(page);
    await page.getByRole('button', { name: 'Expand Platform' }).click();
    await page.getByRole('button', { name: 'Expand Platform / Tools' }).click();
    await page.getByRole('checkbox', { name: 'Select all projects of Platform / Tools' }).click();
    await page.getByRole('checkbox', { name: 'Select project Platform / api' }).click();
    await expect(page.getByText('3 projects', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Branch of Platform / api: main' }).click();
    await expect(page.getByRole('option', { name: 'release/1.0' })).toBeVisible();
    await page.screenshot({ path: join(out, `picker-${scheme}.png`) });
  });
}
