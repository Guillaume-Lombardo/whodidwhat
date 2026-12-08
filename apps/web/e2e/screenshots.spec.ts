import { join } from 'node:path';
import { BASE, expect, signIn, test } from './helpers';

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

    // Dashboard of platform/api (analysed by analysis.spec.ts, or here when run alone).
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1280, height: 1400 });
    await page.goto(`${BASE}/dashboard?p=101:main`);
    const analyze = page.getByRole('button', { name: 'Analyze', exact: true });
    const table = page.getByTestId('summary');
    await expect(analyze.or(table)).toBeVisible();
    if (await analyze.isVisible()) await analyze.click();
    await expect(table).toBeVisible({ timeout: 150_000 });
    const chart = page.getByRole('img', { name: /Stacked area chart/ });
    await chart.hover({ position: { x: 760, y: 200 } });
    await page.waitForTimeout(300); // tooltip fade-in
    await page.screenshot({ path: join(out, `dashboard-${scheme}.png`), fullPage: true });

    // Combined dashboard (projects analysed by group-dashboard.spec.ts; otherwise shown as left out).
    await page.goto(`${BASE}/dashboard?p=101:main&p=111:develop&p=102:main`);
    await expect(page.getByTestId('coverage')).toBeVisible({ timeout: 30_000 });
    const combined = page.getByRole('img', { name: /Stacked area chart/ });
    if (await combined.isVisible()) {
      await combined.hover({ position: { x: 760, y: 200 } });
      await page.waitForTimeout(300);
    }
    await page.screenshot({ path: join(out, `group-dashboard-${scheme}.png`), fullPage: true });

    // People & teams (set up by people.spec.ts), and the combined dashboard by team.
    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.goto(`${BASE}/people`);
    await expect(page.getByTestId('people-list')).toBeVisible({ timeout: 30_000 });
    await page.screenshot({ path: join(out, `people-${scheme}.png`), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 1400 });
    await page.goto(`${BASE}/dashboard?p=101:main&p=111:develop`);
    await expect(page.getByTestId('coverage')).toBeVisible({ timeout: 30_000 });
    await page.getByRole('radio', { name: 'Teams' }).click();
    await expect(
      page.getByTestId('summary').getByText('Engineering', { exact: true }),
    ).toBeVisible();
    await page.getByRole('combobox', { name: 'Team level' }).selectOption({ label: 'Engineering' });
    await expect(page.getByTestId('summary').getByText('Frontend', { exact: true })).toBeVisible();
    await page.screenshot({ path: join(out, `team-dashboard-${scheme}.png`), fullPage: true });
  });
}
