import { join } from 'node:path';
import { BASE, expect, signIn, test } from './helpers';

/** Screenshots for documentation and reviews: `WDW_SCREENSHOTS_DIR=<absolute dir> pnpm test:e2e`. */
const dir = process.env.WDW_SCREENSHOTS_DIR;
const combined = `${BASE}/dashboard?p=101:main&p=111:develop&p=201:main`;

const people = {
  format: 'whodidwhat-people',
  version: 2,
  teams: [
    { name: 'Engineering', parent: null },
    { name: 'Backend', parent: 'Engineering' },
    { name: 'Frontend', parent: 'Engineering' },
    { name: 'Design', parent: null },
  ],
  people: [
    {
      name: 'Alice Martin',
      teams: ['Backend'],
      identities: [{ name: 'Alice Martin', email: 'alice@example.com' }],
    },
    {
      name: 'Bob Durand',
      teams: ['Frontend'],
      identities: [
        { name: 'Bob Durand', email: 'bob@example.com' },
        { name: 'bob durand', email: 'bob.durand@corp.example' },
      ],
    },
    {
      name: 'Chloé Petit',
      teams: ['Engineering'],
      identities: [{ name: 'Chloé Petit', email: 'chloe@example.com' }],
    },
    {
      name: 'Emma Leroy',
      teams: ['Design'],
      identities: [{ name: 'Emma Leroy', email: 'emma@example.com' }],
    },
  ],
};

for (const scheme of ['light', 'dark'] as const) {
  test(`screenshots (${scheme})`, async ({ page }) => {
    test.skip(!dir, 'WDW_SCREENSHOTS_DIR not set');
    test.setTimeout(180_000);
    const shot = (name: string, fullPage = false) =>
      page.screenshot({
        path: join(dir ?? '', `${name}-${scheme}.png`),
        fullPage,
        animations: 'disabled',
      });
    const chart = page.getByRole('img', { name: /Stacked area chart/ }).locator('canvas');
    const summary = page.getByTestId('summary');
    const toggle = page.getByRole('button', { name: 'Choose projects to analyse' });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto(BASE);
    await expect(page.getByRole('heading', { name: 'Sign in with a GitLab token' })).toBeVisible();
    await expect(page.getByLabel('Access token')).toBeEmpty();
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled();
    await shot('login');

    // Publish the demo analyses even when this spec runs by itself.
    await signIn(page, undefined, '', false);
    await page.goto(combined);
    const coverage = page.getByTestId('coverage');
    await expect(coverage).toBeVisible();
    const missing = page.getByRole('button', { name: /^Analyze missing/ });
    if (await missing.isVisible()) await missing.click();
    await expect(coverage).toHaveText('3/3 projects in the charts', { timeout: 150_000 });

    await page.goto(BASE);
    for (const name of ['platform/api (main)', 'platform/tools/cli (develop)']) {
      const checkbox = page.getByRole('checkbox', { name: `Select ${name}` });
      await checkbox.check();
      await expect(checkbox).toBeChecked();
    }
    await expect(page.getByRole('checkbox', { name: 'Select data/pipeline (main)' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open combined dashboard' })).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await shot('home');

    await toggle.click();
    await page.getByRole('tab', { name: 'Your projects' }).click();
    const search = page.getByRole('searchbox', { name: 'Search projects' });
    await search.fill('PL/CL');
    const cli = page.getByRole('checkbox', { name: 'Select project Platform / Tools / cli' });
    await cli.check();
    await expect(
      page.getByRole('tabpanel', { name: 'Your projects' }).locator('mark').first(),
    ).toBeVisible();
    await expect(page.getByTestId('selection-ready')).toHaveText('1/1 ready');
    await page.setViewportSize({ width: 1280, height: 1000 });
    await shot('picker', true);

    // Replace any configuration left by an earlier People & teams test or screenshot.
    const current = await page.request.get(`${BASE}/api/people`);
    expect(current.ok()).toBe(true);
    const { owner, revision } = (await current.json()) as { owner: string; revision: number };
    const imported = await page.request.post(
      `${BASE}/api/people/import?mode=replace&owner=${encodeURIComponent(owner)}&revision=${String(revision)}`,
      { data: people, headers: { origin: new URL(page.url()).origin } },
    );
    expect(imported.ok()).toBe(true);

    await page.goto(`${BASE}/people`);
    const engineering = page
      .getByTestId('teams')
      .locator(':scope > li')
      .filter({ hasText: 'Engineering' });
    await expect(engineering.getByText('Backend', { exact: true })).toBeVisible();
    await expect(engineering.getByText('Frontend', { exact: true })).toBeVisible();
    await expect(page.getByTestId('suggestions')).toContainText(/alice martin/i);
    await expect(page.getByTestId('people-list').getByText('Backend · main')).toBeVisible();
    await shot('people', true);

    await page.setViewportSize({ width: 1280, height: 1400 });
    await page.goto(`${BASE}/dashboard?p=101:main`);
    await expect(summary.getByText('Alice Martin', { exact: true })).toBeVisible();
    await expect(chart).toBeVisible();
    await shot('dashboard', true);

    await page.goto(combined);
    await expect(coverage).toHaveText('3/3 projects in the charts');
    await expect(summary.getByText('Bob Durand', { exact: true })).toBeVisible();
    await expect(chart).toBeVisible();
    await shot('group-dashboard', true);

    await page.getByRole('radio', { name: 'Teams' }).click();
    const teamLevel = page.getByRole('combobox', { name: 'Team level' });
    await expect(teamLevel).toHaveValue('');
    await expect(summary.getByText('Engineering', { exact: true })).toBeVisible();
    await expect(summary.getByText('Design', { exact: true })).toBeVisible();
    await shot('team-dashboard-root', true);

    await teamLevel.selectOption({ label: 'Engineering' });
    for (const name of ['Backend', 'Frontend', 'Engineering (direct)'])
      await expect(summary.getByText(name, { exact: true })).toBeVisible();
    await shot('team-dashboard', true);
  });
}
