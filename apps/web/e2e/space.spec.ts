import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BASE, expect, signIn, test } from './helpers';

test('private selections, favourite branches and shareable UTC comparisons', async ({ page }) => {
  test.setTimeout(180_000);
  const dir = process.env.WDW_SCREENSHOTS_DIR;
  const shot = async (name: string) => {
    if (dir)
      await page.screenshot({
        path: join(dir, name + '.png'),
        fullPage: true,
        animations: 'disabled',
      });
  };
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const link = (name: string) => page.getByRole('link', { name, exact: true });
  const title = 'Équipe 🌊 <img src=x onerror=alert(1)>';
  const renamed = 'Release watch';
  const comparison = page.getByTestId('comparison');
  const save = async (name: string) => {
    await button('Save selection').click();
    await page.getByLabel('Selection name').fill(name);
    await page.getByLabel('Selection name').press('Enter');
    await expect(page.getByText('Saved to your personal space')).toBeVisible();
  };
  await signIn(page);
  await page.goto(BASE + '/dashboard?p=101:main&p=111:develop&p=201:gone');
  await expect(page.getByTestId('coverage')).toBeVisible();
  const missing = page.getByRole('button', { name: /^Analyze missing/ });
  if (await missing.isVisible()) await missing.click();
  await expect(page.getByTestId('coverage')).toContainText('2/3 projects', { timeout: 120_000 });
  await page.getByRole('radio', { name: 'Projects' }).click();
  await page.getByRole('radio', { name: 'Week', exact: true }).click();
  await page.getByRole('radio', { name: 'Top 3' }).click();
  await expect(page.getByTestId('summary')).toContainText('platform/api');
  await save(title);
  await page.goto(BASE + '/dashboard?p=101:main');
  await page.getByRole('radio', { name: 'Languages' }).click();
  await button('Save selection').click();
  await page.getByLabel('Selection name').fill('API languages');
  await button('Compare dates').press('Enter');
  await page.getByLabel('Date A').fill('2023-12-01');
  await page.getByLabel('Date B').fill('2024-02-14');
  await button('Compare').press('Enter');
  await expect(page.getByText(/Dates limited to the timeline/)).toBeVisible();
  await expect(comparison).toContainText('TypeScript');
  await expect(comparison).not.toContainText('Infinity');
  // A concurrent edit must not lose the draft, grouping or comparison on retry.
  const second = await page.context().newPage();
  await second.goto(page.url());
  await second.getByRole('button', { name: '☆ Pin branch' }).click();
  await expect(second.getByRole('button', { name: '★ Unpin branch' })).toBeVisible();
  await second.close();
  await button('Save').click();
  await expect(page.getByText(/changed elsewhere/)).toBeVisible();
  await expect(button('★ Unpin branch')).toBeVisible();
  await expect(page.getByLabel('Selection name')).toHaveValue('API languages');
  await expect(page.getByLabel('Date B')).toHaveValue('2024-02-14');
  await expect(comparison).toContainText('TypeScript');
  await button('Save').click();
  await expect(page.getByText('Saved to your personal space')).toBeVisible();
  await shot('compare-light');
  await button('Sign out').click();
  await expect(page.getByLabel('Access token')).toBeVisible();
  await signIn(page, undefined, '', false);
  await expect(link(title)).toBeVisible();
  await expect(page.getByRole('region', { name: 'Personal space' }).locator('img')).toHaveCount(0);
  await page
    .getByRole('listitem')
    .filter({ hasText: title })
    .getByRole('button', { name: 'Rename' })
    .click();
  await page.getByLabel('New name').fill(renamed);
  await page.getByLabel('New name').press('Enter');
  await expect(link(renamed)).toBeVisible();
  await shot('space-light');
  const exported = page.waitForEvent('download');
  await button('Export personal data').click();
  const download = await exported;
  expect(download.suggestedFilename()).toBe('personal-space.json');
  const payload = await readFile(await download.path(), 'utf8');
  expect(JSON.parse(payload)).toContainEqual(expect.objectContaining({ name: renamed }));
  expect(payload).not.toContain('platform/api');
  await link('★ #101 · main').click();
  await expect(page.getByTestId('summary')).toBeVisible();
  await button('★ Unpin branch').click();
  await expect(button('☆ Pin branch')).toBeVisible();
  await page.goto(BASE);
  await link('API languages').click();
  await expect(page.getByRole('radio', { name: 'Languages' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await page.goto(BASE);
  await link(renamed).press('Enter');
  await expect(page.getByText('#201 · gone')).toBeVisible();
  await expect(page.getByTestId('coverage')).toContainText('2/2 projects');
  for (const name of ['Projects', 'Week', 'Top 3'])
    await expect(page.getByRole('radio', { name, exact: true })).toHaveAttribute(
      'aria-checked',
      'true',
    );
  await page.getByRole('radio', { name: 'Month' }).click();
  await button('Save selection').click();
  page.once('dialog', (d) => d.accept());
  await button('Update').click();
  await expect(page.getByText('Saved to your personal space')).toBeVisible();
  await page.reload();
  await expect(page.getByText('#201 · gone')).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Month' })).toHaveAttribute('aria-checked', 'true');
  await button('Compare dates').click();
  await page.getByLabel('Date A').fill('2024-03-01');
  await page.getByLabel('Date B').fill('2024-03-01');
  await expect(button('Compare')).toBeDisabled();
  await page.getByLabel('Date B').fill('2024-04-15');
  await button('Compare').click();
  await expect(comparison).toContainText('platform/tools/cli');
  const share = link('Share projects and dates');
  await expect(share).toHaveAttribute('href', /p=111%3Adevelop&a=2024-03-01&b=2024-04-15$/);
  await expect(share).not.toHaveAttribute('href', /saved|gone|Release/);
  await button('Switch to dark theme').click();
  await shot('combined-dark');
  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole('region', { name: 'Comparison results' }).focus();
  await page.keyboard.press('ArrowRight');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await shot('narrow-dark');
  await share.click();
  await expect(comparison).toBeVisible();
  await expect(page.getByLabel('Date A')).toHaveValue('2024-03-01');
  // A partially specified link still uses combined controls with one named branch.
  await page.goto(BASE + '/dashboard?p=101:main&p=111');
  await page.getByRole('radio', { name: 'Projects' }).click();
  await expect(page.getByTestId('summary')).toContainText('platform/api');
  await page.getByRole('radio', { name: 'Components' }).click();
  await button('Components').click();
  await page.getByRole('checkbox', { name: 'Backend' }).click();
  await button('Apply').click();
  await expect(page.getByTestId('summary')).toContainText('Backend');
  await save('One explicit branch');
  await page.goto(BASE);
  await link('One explicit branch').click();
  await expect(button('Components (1)')).toBeVisible();
  await expect(page.getByTestId('concentration').locator('tbody tr')).toHaveCount(1);
  await expect(page.getByRole('radio', { name: 'Components' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await page.goto(BASE);
  await expect(link(renamed)).toBeVisible();
  await shot('space-dark');
  page.once('dialog', (d) => d.accept());
  await page
    .getByRole('listitem')
    .filter({ hasText: renamed })
    .getByRole('button', { name: 'Delete' })
    .click();
  await expect(link(renamed)).toHaveCount(0);
  page.once('dialog', (d) => d.accept());
  await button('Delete personal space').click();
  await expect(link('API languages')).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Analysed projects' })).toBeVisible();
  await expect(link('API languages')).toHaveCount(0);
});
