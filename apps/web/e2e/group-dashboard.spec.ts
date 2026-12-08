import { BASE, expect, signIn, test } from './helpers';

/**
 * Several projects through the real worker: "Analyze selection" starts the missing ones within
 * the per-user limit, the panel counts them, and the combined dashboard shows the ready ones and
 * lists the one that cannot be analysed (`platform/web`: its repository refuses the viewer).
 */
test.describe('combined dashboard', () => {
  test('analyze a selection, then combine the ready projects', async ({ page }) => {
    test.setTimeout(300_000);
    await signIn(page);
    await page.getByRole('tab', { name: 'Your projects' }).click();
    for (const name of ['Platform / api', 'Platform / Tools / cli', 'Platform / web'])
      await page.getByRole('checkbox', { name: `Select project ${name}` }).click();
    await expect(page.getByText('3 projects', { exact: true })).toBeVisible();

    const ready = page.getByTestId('selection-ready');
    await expect(ready).toContainText('/3');
    const analyze = page.getByRole('button', { name: /^Analyze selection/ });
    await expect(analyze).toBeEnabled({ timeout: 30_000 });
    await analyze.click();
    // Both analysable projects end ready; the refused one is listed with its reason.
    await expect(ready).toHaveText('2/3 ready', { timeout: 240_000 });
    const problems = page.getByRole('list', { name: 'Problems' });
    await expect(problems.getByText('Platform / web')).toBeVisible({ timeout: 60_000 });

    await page.getByRole('link', { name: 'Open combined dashboard' }).click();
    await expect(page).toHaveURL(new RegExp(`${BASE}/dashboard\\?.*p=111%3Adevelop`));
    await expect(page.getByRole('heading', { name: '3 projects combined' })).toBeVisible();
    await expect(page.getByTestId('coverage')).toContainText('2/3 projects in the charts');
    const left = page.getByRole('list', { name: 'Projects left out' });
    await expect(left.getByText('Platform / web')).toBeVisible();

    const table = page.getByTestId('summary');
    for (const name of ['Alice Martin', 'Bob Durand'])
      await expect(table.getByText(name, { exact: true })).toBeVisible();
    await expect(page.getByRole('img', { name: /Stacked area chart/ })).toBeVisible();
    await expect(page.getByRole('img', { name: /Diverging bar chart/ })).toBeVisible();

    await page.getByRole('radio', { name: 'Projects' }).click();
    await expect(table.getByText('platform/api', { exact: true })).toBeVisible();
    await expect(table.getByText('platform/tools/cli', { exact: true })).toBeVisible();
    await page.getByRole('radio', { name: 'Groups' }).click();
    await expect(table.getByText('platform', { exact: true })).toBeVisible();
    await expect(table.getByText('platform/tools', { exact: true })).toBeVisible();

    // Cross filter: only the cli project.
    await page.getByRole('button', { name: 'Projects', exact: true }).click();
    await page.getByRole('checkbox', { name: 'platform/tools/cli' }).click();
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(table.getByText('platform', { exact: true })).toHaveCount(0);
    await expect(table.getByText('platform/tools', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(table.getByText('platform', { exact: true })).toBeVisible();

    await page.getByRole('radio', { name: 'Month' }).click();
    await expect(page.getByText('per month', { exact: true })).toBeVisible();
  });

  test('keeps the theme chosen before hydration', async ({ page }) => {
    // A hydration mismatch makes React render the whole document again, dropping `data-theme`.
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await page.emulateMedia({ colorScheme: 'dark' });
    await signIn(page);
    for (let i = 0; i < 3; i++) {
      await page.goto(`${BASE}/dashboard?p=101:main&p=102:main`);
      await expect(page.getByRole('heading', { name: '2 projects combined' })).toBeVisible();
      // The toggle reads the theme once mounted, i.e. after hydration.
      await expect(page.getByRole('button', { name: 'Switch to light theme' })).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    }
    expect(errors).toEqual([]);
  });
});
