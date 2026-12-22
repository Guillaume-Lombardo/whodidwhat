import { join } from 'node:path';
import {
  analysisRules,
  DB_FILE,
  DEFAULT_RULES,
  openDatabase,
  rulesHash,
} from '@whodidwhat/core/db';
import { emptyPeopleDoc, groupIdentities } from '../lib/people';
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
    await expect(page.getByRole('link', { name: 'Open dashboard', exact: true })).toBeVisible({
      timeout: 150_000,
    });
    await expect(page.getByText('Ready', { exact: true })).toBeVisible();

    await page.getByRole('link', { name: 'Open dashboard', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${BASE}/dashboard\\?.*p=101%3Amain`));
    await expect(page.getByRole('heading', { name: 'Platform / api' })).toBeVisible();
    await expect(page.getByText('5 lines in excluded files are not counted.')).toBeVisible();
    await page.getByText('Configured file exclusions', { exact: true }).click();
    const footer = page.getByTestId('build-info');
    await expect(footer.locator('code')).toHaveText(['*.csv', '*.pem']);
    await expect(footer.locator('code').first()).toHaveCSS('white-space', 'break-spaces');
    const table = page.getByTestId('summary');
    for (const name of PEOPLE) await expect(table.getByText(name, { exact: true })).toBeVisible();
    await expect(page.getByRole('img', { name: /Stacked area chart/ })).toBeVisible();
    await expect(page.getByRole('img', { name: /Diverging bar chart/ })).toBeVisible();

    const metrics = page.getByTestId('concentration');
    await expect(metrics).toContainText('Backend');
    await expect(metrics.locator('img')).toHaveCount(0);
    for (const endpoint of ['data', 'aggregate']) {
      const response = await page.request.get(
        `${BASE}/api/analyses/${endpoint}?p=101:main&by=component`,
      );
      expect(response.ok()).toBe(true);
      const body = await response.text();
      expect(body).toContain('Backend');
      expect(body).not.toMatch(/hidden-marker|src\/|routes\.ts/);
    }
    const dir = process.env.WDW_SCREENSHOTS_DIR;
    await page.getByRole('radio', { name: 'Components' }).click();
    await expect(table).toContainText('<img src>');
    await expect(table.locator('img')).toHaveCount(0);
    const chart = page.getByRole('img', { name: /Stacked area chart/ });
    await chart.locator('canvas').hover({ position: { x: 200, y: 120 } });
    await expect(chart).toContainText('<img src>');
    await expect(chart.locator('img')).toHaveCount(0);
    await page.mouse.move(0, 0);
    if (dir) {
      await page.screenshot({ path: join(dir, 'components-light.png'), fullPage: true });
      await page.getByRole('button', { name: 'Switch to dark theme' }).click();
      await page.screenshot({ path: join(dir, 'components-dark.png'), fullPage: true });
      await page.getByRole('button', { name: 'Switch to light theme' }).click();
    }
    await page.getByRole('radio', { name: 'Languages' }).click();
    for (const language of ['TypeScript', 'Python', 'Markdown'])
      await expect(table.getByText(language, { exact: true })).toBeVisible();

    await expect(table.getByText('CSV', { exact: true })).toHaveCount(0);

    const reads: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/api/analyses/')) reads.push(request.url());
    });
    await page.getByRole('button', { name: 'Languages', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Python' }).click();
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(table.getByText('Python', { exact: true })).toBeVisible();
    await expect(table.getByText('TypeScript', { exact: true })).toHaveCount(0);
    await page.getByRole('radio', { name: 'People' }).click();
    await expect(table.getByRole('columnheader', { name: 'Commits' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Languages (1)' }).click();
    await page.getByRole('button', { name: 'All', exact: true }).click();
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(table.getByRole('columnheader', { name: 'Commits' })).toBeVisible();
    await page.getByRole('radio', { name: 'Commits' }).click();
    const from = page.getByLabel('From', { exact: true });
    const last = await page.getByLabel('To', { exact: true }).inputValue();
    await from.fill(last);
    await expect(page.getByRole('button', { name: 'Reset period' })).toBeVisible();
    await page.getByRole('button', { name: 'Reset period' }).click();
    expect(reads).toEqual([]);
    await expect(page.getByText('Churn is shown on the time axis.')).toBeVisible();
    await page.getByRole('button', { name: 'Switch to time' }).click();
    await expect(page.getByRole('img', { name: /Diverging bar chart/ })).toBeVisible();

    // Publish a different setting for the first render, then restore the worker's active rules.
    const dataDir = process.env.WDW_E2E_DATA_DIR;
    if (!dataDir) throw new Error('The end-to-end worker data directory is missing.');
    const db = openDatabase(join(dataDir, DB_FILE), { mustExist: true });
    const active = db.select().from(analysisRules).get();
    const excludePaths = ['*.old'];
    const previousHash = rulesHash({ ...DEFAULT_RULES, excludePaths });
    try {
      if (!active) throw new Error('The test worker did not publish its rules.');
      db.update(analysisRules).set({ rulesHash: previousHash, excludePaths }).run();
      await page.reload();
      await expect(footer).toHaveAttribute('data-rules-hash', previousHash);
      await expect(page.getByRole('button', { name: 'Analyze', exact: true })).toBeVisible();
    } finally {
      if (active) db.update(analysisRules).set(active).run();
      db.$client.close();
    }

    const documentStart = await page.evaluate(() => performance.timeOrigin);
    await page.getByRole('link', { name: /Selection/ }).click();
    await expect(footer).toHaveAttribute('data-rules-hash', previousHash);
    await page.getByRole('link', { name: 'Open dashboard', exact: true }).click();
    await expect(page.getByTestId('summary')).toBeVisible();
    await expect(footer).toHaveAttribute('data-rules-hash', active.rulesHash);
    await page.getByText('Configured file exclusions', { exact: true }).click();
    await expect(footer.locator('code')).toHaveText(['*.csv', '*.pem']);
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart);
  });

  test('confirms one full refresh from the dashboard and from the home list', async ({
    page,
  }, info) => {
    test.setTimeout(180_000);
    await signIn(page);
    await page.goto(`${BASE}/dashboard?p=101:main`);
    const summary = page.getByTestId('summary');
    const analyze = page.getByRole('button', { name: 'Analyze', exact: true });
    await expect(summary.or(analyze)).toBeVisible();
    if (await analyze.isVisible()) await analyze.click();
    await expect(summary).toBeVisible({ timeout: 120_000 });

    const dir = process.env.WDW_E2E_DATA_DIR;
    if (!dir) throw new Error('Missing test database');
    const reader = openDatabase(join(dir, DB_FILE), { readonly: true });
    const ready = () =>
      reader.$client
        .prepare(
          `select id,sha,published_at from analyses
      where state='ready' and project_id=101 and branch='main'`,
        )
        .get() as { id: number; sha: string; published_at: number };
    const force = page.getByRole('button', {
      name: /Force refresh for platform *\/ *api \(main\)/i,
    });
    const progress = page.getByRole('progressbar', { name: 'Analysis progress' });
    const requests: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/api/analyses'))
        requests.push(request.postData() ?? '');
    });
    try {
      const first = ready();
      await page.getByRole('button', { name: 'Compare dates' }).click();
      await page.getByLabel('Date A').fill('2024-02-01');
      await page.getByLabel('Date B').fill('2024-03-01');
      await page.getByRole('button', { name: 'Compare', exact: true }).click();
      const comparison = await page.getByTestId('comparison').innerText();
      const totals = await summary.innerText();
      page.once('dialog', (dialog) => dialog.dismiss());
      await force.click();
      expect(requests).toEqual([]);
      page.once('dialog', (dialog) => dialog.accept());
      await force.click();
      await expect(progress).toBeVisible();
      await expect(summary).toBeVisible();
      await expect(page.getByRole('img', { name: /Stacked area chart/ })).toBeVisible();
      await page.screenshot({ path: info.outputPath('refresh-light.png') });
      await expect(progress).toBeHidden({ timeout: 60_000 });
      await expect(summary).toHaveText(totals, { useInnerText: true });
      const refreshed = ready();
      await expect(page.getByLabel('Date A')).toHaveValue('2024-02-01');
      await expect(page.getByLabel('Date B')).toHaveValue('2024-03-01');
      await expect(page.getByTestId('comparison')).toHaveText(comparison, { useInnerText: true });
      expect(refreshed.id).toBeGreaterThan(first.id);
      expect(refreshed.sha).toBe(first.sha);
      expect(refreshed.published_at).toBeGreaterThan(first.published_at);

      await page.getByRole('button', { name: 'Switch to dark theme' }).click();
      await page.goto(BASE);
      await expect(force).toBeVisible();
      await page.screenshot({ path: info.outputPath('refresh-list.png') });
      page.once('dialog', (dialog) => dialog.accept());
      await force.click();
      await expect(page).toHaveURL(/dashboard\?.*p=101%3Amain/);
      await expect(summary).toBeVisible();
      await expect(progress).toBeHidden({ timeout: 60_000 });
      await expect(summary).toHaveText(totals, { useInnerText: true });
      await page.screenshot({ path: info.outputPath('refresh-dark.png') });
      expect(ready().id).toBeGreaterThan(refreshed.id);
      expect(requests).toHaveLength(2);
      for (const body of requests)
        expect(JSON.parse(body)).toMatchObject({ force: true, projectId: 101, branch: 'main' });

      // Simulate a moved head with no published data and a failed refresh. Only the
      // already open dashboard can retain the previous charts, labelled with their sha.
      const sha = 'a'.repeat(40);
      await page.route('**/api/analyses', (route) =>
        route.fulfill({
          json: { state: 'queued', sha, phase: 'queued', done: 0, total: 0, startedAt: null },
        }),
      );
      await page.route('**/api/analyses/data?*', (route) =>
        route.fulfill({
          json: {
            status: { state: 'failed', sha, code: 'timeout', message: 'Timed out.' },
            data: null,
          },
        }),
      );
      page.once('dialog', (dialog) => dialog.accept());
      await force.click();
      await expect(page.getByText('Timed out.', { exact: false })).toBeVisible();
      await expect(summary).toHaveText(totals, { useInnerText: true });
      await expect(page.getByText(first.sha.slice(0, 12), { exact: true })).toBeVisible();
    } finally {
      reader.$client.close();
    }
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

test('the right edge of ownership stops on the selected day', async ({ page }) => {
  await signIn(page);
  const identities = [{ id: 0, name: 'Alice', email: 'alice@example.com' }];
  const days = [0, 1, 2].map((i) => Date.parse('2025-01-01') / 86_400_000 + i);
  const analysis = {
    projectId: 101,
    branch: 'main',
    sha: 'a'.repeat(40),
    publishedAt: 0,
    commits: 3,
    durationMs: 1,
  };
  const hash = await page.locator('footer').getAttribute('data-rules-hash');
  const data = {
    analysis,
    identities,
    languages: ['Python'],
    groups: groupIdentities(identities, emptyPeopleDoc()),
    commits: {
      time: days.map((d) => d * 86_400),
      sha: ['a', 'b', 'c'],
      author: [0, 0, 0],
      merge: [0, 0, 0],
    },
    deltas: days.map((_, i) => [i, 0, 0, 1]),
    churn: days.map((d) => [d, 0, 0, 1, 0]),
    excludedLines: 0,
  };
  await page.route('**/api/analyses/data?**', (route) =>
    route.fulfill({ json: { status: { state: 'ready', ...analysis, rulesHash: hash }, data } }),
  );
  await page.goto(`${BASE}/dashboard?p=101:main`);
  const chart = page.getByRole('img', { name: /Stacked area chart/ });
  const canvas = chart.locator('canvas');
  await expect(canvas).toBeVisible();
  const reads: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/api/analyses/')) reads.push(r.url());
  });
  const width = await canvas.evaluate((el) => el.clientWidth);
  for (const day of ['2', '1']) {
    await page.getByLabel('To', { exact: true }).fill(`2025-01-0${day}`);
    await expect(page.getByTestId('summary').locator('tfoot td').nth(1)).toHaveText(day);
    await canvas.hover({ position: { x: width - 18, y: 120 } });
    await expect(chart).toContainText('Total shown');
    await expect(chart).toContainText(`End of Jan ${day}, 2025`);
    await expect(chart.getByText('Total shown').locator('..')).toHaveText(`Total shown${day}`);
  }

  // Move the one-day bar a little less than one day.
  const y = await canvas.evaluate((el) => el.clientHeight - 18);
  await canvas.dragTo(canvas, {
    sourcePosition: { x: width * 0.18, y },
    targetPosition: { x: width * 0.46, y },
  });
  await expect(page.getByLabel('From', { exact: true })).toHaveValue('2025-01-02');
  await expect(page.getByLabel('To', { exact: true })).toHaveValue('2025-01-02');
  await canvas.hover({ position: { x: width - 18, y: 120 } });
  await expect(chart).toContainText('End of Jan 2, 2025');
  await expect(chart.getByText('Total shown').locator('..')).toHaveText('Total shown2');
  expect(reads).toEqual([]);
});
