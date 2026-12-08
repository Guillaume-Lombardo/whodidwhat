import { BASE, expect, signIn, test } from './helpers';

/**
 * Full path through the real worker: the fake GitLab serves `platform/api` from a real bare
 * repository over HTTPS, the worker clones it with the viewer's token, replays it and publishes;
 * the dashboard then reads it behind the access check.
 */
const PEOPLE = [
  'Alice Martin',
  'Bob Durand',
  'Chloé Petit',
  'David Bernard',
  'Emma Leroy',
  'Farid Haddad',
];

test.describe('analysis and dashboard', () => {
  test('analyze from the picker, follow the progress, open the dashboard', async ({ page }) => {
    test.setTimeout(180_000);
    await signIn(page);
    await page.getByRole('tab', { name: 'Your projects' }).click();
    await page.getByRole('checkbox', { name: 'Select project Platform / api' }).click();
    await expect(page.getByText('To compute', { exact: true })).toBeVisible();

    const launched = page.waitForResponse(
      (r) => r.url().endsWith(`${BASE}/api/analyses`) && r.request().method() === 'POST',
    );
    await page.getByRole('button', { name: 'Analyze', exact: true }).click();
    const response = await launched;
    expect(response.status()).toBe(200);
    expect(['queued', 'running', 'ready']).toContain(
      ((await response.json()) as { state: string }).state,
    );
    // The status is polled until the analysis is published.
    await expect(page.getByRole('link', { name: 'Open dashboard' })).toBeVisible({
      timeout: 150_000,
    });
    await expect(page.getByText('Ready', { exact: true })).toBeVisible();

    await page.getByRole('link', { name: 'Open dashboard' }).click();
    await expect(page).toHaveURL(new RegExp(`${BASE}/dashboard\\?.*p=101%3Amain`));
    await expect(page.getByRole('heading', { name: 'Platform / api' })).toBeVisible();
    const table = page.getByTestId('summary');
    for (const name of PEOPLE) await expect(table.getByText(name, { exact: true })).toBeVisible();
    await expect(page.getByRole('img', { name: /Stacked area chart/ })).toBeVisible();
    await expect(page.getByRole('img', { name: /Diverging bar chart/ })).toBeVisible();

    await page.getByRole('radio', { name: 'Languages' }).click();
    for (const language of ['TypeScript', 'Python', 'Markdown'])
      await expect(table.getByText(language, { exact: true })).toBeVisible();

    await page.getByRole('radio', { name: 'Commits' }).click();
    await expect(page.getByText('Churn is shown on the time axis.')).toBeVisible();
    await page.getByRole('button', { name: 'Switch to time' }).click();
    await expect(page.getByRole('img', { name: /Diverging bar chart/ })).toBeVisible();
  });

  test('a dashboard the token cannot see shows the refusal and no data', async ({ page }) => {
    await signIn(page);
    await page.goto(`${BASE}/dashboard?p=999999:main`);
    await expect(
      page.getByText('This project or branch is not visible with your token.'),
    ).toBeVisible();
    await expect(page.getByTestId('summary')).toHaveCount(0);
  });
});
