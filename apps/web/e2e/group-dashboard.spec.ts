import type { Page } from '@playwright/test';
import { BASE, expect, signIn, test } from './helpers';

async function openCombinedDashboard(page: Page) {
  await signIn(page, undefined, '', false);
  // Make both analyses available even when this test runs on its own.
  await page.goto(`${BASE}/dashboard?p=101:main&p=111:develop`);
  const coverage = page.getByTestId('coverage');
  await expect(coverage).toBeVisible();
  const missing = page.getByRole('button', { name: /^Analyze missing/ });
  if (await missing.isVisible()) await missing.click();
  await expect(coverage).toContainText('2/2 projects in the charts', { timeout: 150_000 });

  return coverage;
}

async function filterCli(page: Page) {
  await page.getByRole('button', { name: 'Projects', exact: true }).click();
  await page.getByRole('checkbox', { name: 'platform/tools/cli' }).click();
  await page.getByRole('button', { name: 'Apply' }).click();
}

const aggregate = '**/api/analyses/aggregate?**';

async function holdNextAggregate(page: Page) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    aggregate,
    async (route) => {
      const response = await route.fetch();
      await held;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  return release;
}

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
    await filterCli(page);
    await expect(table.getByText('platform', { exact: true })).toHaveCount(0);
    await expect(table.getByText('platform/tools', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(table.getByText('platform', { exact: true })).toBeVisible();

    // Keep the dragged window in place while the aggregate still describes January.
    await page.getByRole('radio', { name: 'Day', exact: true }).click();
    await expect(page.getByText('per day', { exact: true })).toBeVisible();
    const to = page.getByLabel('To', { exact: true });
    await to.fill('2024-01-31');
    await expect(page.getByTestId('period')).toContainText('Jan 31, 2024');
    const resume = await holdNextAggregate(page);
    const chart = page.getByRole('img', { name: /Stacked area chart/ });
    const canvas = chart.locator('canvas');
    const y = await canvas.evaluate((el) => el.clientHeight - 18);
    try {
      await canvas.dragTo(canvas, { sourcePosition: { x: 65, y }, targetPosition: { x: 450, y } });
      await expect(page.getByText('Updating…')).toBeVisible();
      await expect(to).not.toHaveValue('2024-01-31');
      await canvas.hover({ position: { x: 500, y: 120 } });
      await expect(chart).toContainText(/End of (?!Jan )/);
    } finally {
      resume();
    }
    await expect(page.getByTestId('period')).not.toContainText('Jan 31, 2024');

    await page.getByRole('radio', { name: 'Month' }).click();
    await expect(page.getByText('per month', { exact: true })).toBeVisible();
  });

  test('keeps the latest period across overlapping requests and retries', async ({ page }) => {
    test.setTimeout(180_000);
    await openCombinedDashboard(page);
    const from = page.getByLabel('From', { exact: true });
    const to = page.getByLabel('To', { exact: true });
    const period = page.getByTestId('period');
    const full = await period.innerText();

    // By default, release the first response after the next selection has rendered.
    async function overlap(
      first: () => Promise<void>,
      second: (release: () => void) => Promise<void>,
      expected: [string | null, string | null],
    ) {
      const release = await holdNextAggregate(page);
      const [old] = await Promise.all([page.waitForRequest(aggregate), first()]);
      try {
        const [latest] = await Promise.all([page.waitForRequest(aggregate), second(release)]);
        const params = new URL(latest.url()).searchParams;
        expect([params.get('from'), params.get('to')]).toEqual(expected);
        await expect(page.getByText('Updating…')).toBeHidden();
      } finally {
        release();
      }
      const late = await old.response();
      expect(late?.ok()).toBe(true);
      await late?.finished();
      // Give the browser a paint after processing the stale response.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
    }

    await overlap(
      () => from.fill('2024-02-01'),
      () => to.fill('2024-10-30'),
      ['2024-02-01', '2024-10-30'],
    );
    await expect(from).toHaveValue('2024-02-01');
    await expect(to).toHaveValue('2024-10-30');
    await expect(period).toHaveText('Feb 1, 2024 – Oct 30, 2024');

    await overlap(
      () => to.fill('2024-08-31'),
      async () => {
        await page.getByRole('button', { name: 'Compare dates' }).click();
        await expect(page.getByLabel('Date B')).toHaveValue('2024-08-31');
        await from.fill('2024-03-01');
      },
      ['2024-03-01', '2024-08-31'],
    );
    await expect(period).toHaveText('Mar 1, 2024 – Aug 31, 2024');

    await overlap(
      () => to.fill('2024-04-01'),
      () => from.fill('2024-05-01'),
      ['2024-05-01', '2024-05-01'],
    );
    await expect(period).toHaveText('May 1, 2024 – May 1, 2024');

    await overlap(
      () => from.fill('2024-02-01'),
      () => page.getByRole('button', { name: 'Reset period' }).click(),
      [null, null],
    );
    await expect(period).toHaveText(full);

    const clear = () => page.getByRole('button', { name: 'Clear filters' }).click();
    await filterCli(page);
    await expect(to).toHaveValue('2024-02-07');
    await overlap(clear, () => from.fill('2024-01-15'), ['2024-01-15', null]);
    await page.getByRole('button', { name: 'Reset period' }).click();
    await expect(period).toHaveText(full);

    await overlap(
      () => to.fill('2024-10-30'),
      () => filterCli(page),
      [null, '2024-10-30'],
    );
    const canvas = page.getByRole('img', { name: /Stacked area chart/ }).locator('canvas');
    await overlap(clear, async () => {
      const y = await canvas.evaluate((el) => el.clientHeight - 18);
      await canvas.dragTo(canvas, { sourcePosition: { x: 43, y }, targetPosition: { x: 294, y } });
    }, ['2024-01-15', '2024-10-30']);
    await expect(period).toHaveText('Jan 15, 2024 – Oct 30, 2024');
    // The filter response arrives between movements of the left handle. Taking it all
    // the way to the edge must still preserve the hidden right bound.
    await filterCli(page);
    await expect(to).toHaveValue('2024-02-07');
    await overlap(
      clear,
      async (release) => {
        const y = await canvas.evaluate((el) => el.clientHeight - 18);
        await canvas.hover({ position: { x: 275, y } });
        await page.mouse.down();
        await canvas.hover({ position: { x: 300, y } });
        release();
        await expect(page.getByText('Updating…')).toBeHidden();
        await canvas.hover({ position: { x: 20, y } });
        await page.mouse.up();
      },
      [null, '2024-10-30'],
    );
    await expect(period).toHaveText('Jan 8, 2024 – Oct 30, 2024');

    await filterCli(page);
    // The shorter project limits the controls without discarding the original request.
    await expect(to).toHaveValue('2024-02-07');
    await overlap(clear, () => from.fill('2024-01-16'), ['2024-01-16', '2024-10-30']);
    await expect(period).toHaveText('Jan 16, 2024 – Oct 30, 2024');

    await page.route(aggregate, (route) => route.fulfill({ status: 503 }), { times: 1 });
    await to.fill('2024-06-30');
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(period).toHaveText('Jan 16, 2024 – Jun 30, 2024');
  });

  test('keeps an explicit date at either edge until its own handle moves', async ({ page }) => {
    test.setTimeout(180_000);
    await openCombinedDashboard(page);
    const from = page.getByLabel('From', { exact: true });
    const to = page.getByLabel('To', { exact: true });
    const period = page.getByTestId('period');
    const full = await period.innerText();
    const canvas = page.getByRole('img', { name: /Stacked area chart/ }).locator('canvas');
    const drag = async (x: number, target: number) => {
      const y = await canvas.evaluate((el) => el.clientHeight - 18);
      const [request] = await Promise.all([
        page.waitForRequest(aggregate, { timeout: 5000 }),
        canvas.dragTo(canvas, { sourcePosition: { x, y }, targetPosition: { x: target, y } }),
      ]);
      const params = new URL(request.url()).searchParams;
      return [params.get('from'), params.get('to')];
    };

    await to.fill('2024-02-07');
    await expect(period).toHaveText('Jan 8, 2024 – Feb 7, 2024');
    await filterCli(page);
    await expect(to).toHaveAttribute('max', '2024-02-07');
    expect(await drag(43, 294)).toEqual(['2024-01-15', '2024-02-07']);
    await expect(period).toHaveText('Jan 15, 2024 – Feb 7, 2024');
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(to).toHaveAttribute('max', '2025-01-17');
    await expect(to).toHaveValue('2024-02-07');

    await filterCli(page);
    await expect(to).toHaveAttribute('max', '2024-02-07');
    await from.fill('2024-01-08');
    await expect(period).toHaveText('Jan 8, 2024 – Feb 7, 2024');
    expect(await drag(1071, 825)).toEqual(['2024-01-08', '2024-01-31']);
    await expect(period).toHaveText('Jan 8, 2024 – Jan 31, 2024');
    expect(await drag(839, 1080)).toEqual(['2024-01-08', null]);
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(period).toHaveText(full);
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

test('home opens analysed projects, a selected dashboard, and a group with its subgroups', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const coverage = await openCombinedDashboard(page);

  const dashboard = (path: string, branch: string) =>
    page.getByRole('link', { name: `Open dashboard for ${path} (${branch})`, exact: true });
  const home = async () => {
    await page.goto(BASE);
    await expect(dashboard('platform/api', 'main')).toBeVisible();
  };
  await home();
  const toggle = page.getByRole('button', { name: 'Choose projects to analyse' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('tab', { name: 'Groups' })).toHaveCount(0);

  await dashboard('platform/api', 'main').click();
  await expect(page.getByRole('heading', { name: 'Platform / api' })).toBeVisible();
  await expect(page.getByTestId('summary')).toBeVisible();

  await home();
  const search = page.getByRole('searchbox', { name: 'Search analysed projects' });
  await search.fill('PL/CL');
  await expect(dashboard('platform/api', 'main')).toHaveCount(0);
  await expect(dashboard('platform/tools/cli', 'develop')).toBeVisible();
  await expect(page.locator('mark').filter({ hasText: 'cl' }).first()).toBeVisible();
  const selectAll = page.getByRole('checkbox', { name: 'Select all matching projects' });
  await selectAll.click();
  await expect(
    page.getByRole('checkbox', { name: 'Select platform/tools/cli (develop)' }),
  ).toBeChecked();
  await search.clear();
  await page.getByRole('checkbox', { name: 'Select platform/api (main)' }).click();
  await page.getByRole('link', { name: 'Open combined dashboard' }).click();
  await expect(coverage).toContainText('2/2 projects in the charts');

  await home();
  // Group links still include all readable projects when the display is filtered.
  await search.fill('PL/AP');
  await page.getByRole('link', { name: 'Open group dashboard for platform', exact: true }).click();
  await expect(coverage).toContainText('2/2 projects in the charts');

  await home();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const tree = page.getByRole('tree', { name: 'Groups' });
  await expect(tree).toBeVisible();
  await page.getByRole('button', { name: 'Expand Platform', exact: true }).click();
  await expect(tree.getByRole('button', { name: 'Expand Platform / Tools' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0);

  await page.goto(`${BASE}?p=101:main`);
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('button', { name: 'Branch of Platform / api: main' })).toBeVisible();
});
