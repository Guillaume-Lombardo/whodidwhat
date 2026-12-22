import { join } from 'node:path';
import { BASE, expect, signIn, test } from './helpers';

test('scheduled analysis is visible to an authorised viewer without launching it', async ({
  page,
}) => {
  await signIn(page);
  const url = BASE + '/api/analyses/data?p=201:main';
  await expect
    .poll(
      async () => {
        const response = await page.request.get(url);
        const body = await response.text();
        expect(body.includes('glpat-project-bot-tok')).toBe(false);
        return (JSON.parse(body) as { schedule?: { state: string } }).schedule?.state;
      },
      { timeout: 60_000 },
    )
    .toBe('updated');
  await page.goto(BASE + '/dashboard?p=201:main');
  const info = page.getByRole('region', { name: 'Scheduled refresh' });
  await expect(info).toContainText(/Updated.*Last check.*Next check/);
  await expect(page.getByTestId('summary')).toBeVisible();
  await expect(page.getByTestId('concentration')).toContainText('Backend');
  const dir = process.env.WDW_SCHEDULE_SHOTS;
  if (dir) {
    for (const theme of ['light', 'dark']) {
      if (theme === 'dark')
        await page.getByRole('button', { name: 'Switch to dark theme' }).click();
      await page.screenshot({
        path: join(dir, 'schedule-' + theme + '.png'),
        animations: 'disabled',
      });
    }
    await page.goto(BASE + '/dashboard?p=111:develop');
    await expect(info).toHaveCount(0);
    await expect(page.getByRole('heading', { name: /Tools.*cli/ })).toBeVisible();
    await page.screenshot({ path: join(dir, 'unscheduled.png') });
  }
});
