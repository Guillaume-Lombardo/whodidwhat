import { BASE, expect, signIn, test } from './helpers';

/**
 * People & teams through the real worker and the fake GitLab: the identities of the analysed
 * projects, a suggestion accepted in one click, a manual merge, a team, undo, export and import,
 * and the dashboards grouping by person and by team.
 */
const COMBINED = `${BASE}/dashboard?p=101:main&p=111:develop`;

test.describe('people & teams', () => {
  test('merge identities, assign a team, and see it in the dashboards', async ({ page }) => {
    test.setTimeout(300_000);
    await signIn(page);
    // Both projects analysed (by group-dashboard.spec.ts, or here when run alone).
    await page.goto(COMBINED);
    const coverage = page.getByTestId('coverage');
    await expect(coverage).toBeVisible({ timeout: 30_000 });
    const missing = page.getByRole('button', { name: /^Analyze missing/ });
    if (await missing.isVisible()) await missing.click();
    await expect(coverage).toContainText('2/2 projects in the charts', { timeout: 240_000 });

    await page.getByRole('link', { name: 'People & teams' }).click();
    await expect(page).toHaveURL(`${BASE}/people`);
    await expect(page.getByRole('heading', { name: 'People & teams' })).toBeVisible();
    // Start from an empty configuration (the spec may run again on the same data).
    await page.request.post(
      `${BASE}/api/people/import?mode=replace&${await ownerAndRevision(page)}`,
      {
        data: { format: 'whodidwhat-people', version: 1, teams: [], people: [] },
        headers: { origin: new URL(page.url()).origin },
      },
    );
    await page.reload();
    await expect(page.getByTestId('coverage')).toContainText(/Identities of \d+ analysed branches/);
    const list = page.getByTestId('people-list');
    await expect(list.getByText('<alice@example.com>')).toBeVisible();

    // Same name ignoring case: one click merges them.
    const suggestions = page.getByTestId('suggestions');
    await suggestions.getByRole('button', { name: /^Merge into bob durand: /i }).click();
    await expect(page.getByRole('status').getByText(/Merged into/)).toBeVisible();
    const bob = page.getByRole('checkbox', { name: /^Select person bob durand$/i });
    await expect(bob).toBeVisible();
    await expect(
      list.getByRole('button', { name: /^Detach bob durand <bob\.durand@corp\.example> from /i }),
    ).toBeVisible();

    // Manual merge of the two Alice identities under another name.
    await page.getByRole('checkbox', { name: 'Select Alice Martin <alice@example.com>' }).click();
    await page.getByRole('checkbox', { name: 'Select Alice MARTIN <alice@corp.example>' }).click();
    await page.getByRole('button', { name: 'Merge into one person' }).click();
    await page.getByRole('textbox', { name: 'Name of the person' }).fill('Alice M.');
    await page.getByRole('button', { name: 'Merge', exact: true }).click();
    await expect(list.getByText('Alice M.', { exact: true })).toBeVisible();

    // Both people into a new team.
    await page.getByRole('checkbox', { name: 'Select person Alice M.' }).click();
    await bob.click();
    await page.getByRole('button', { name: 'Assign to team…' }).click();
    await page.getByRole('combobox', { name: /^Team/ }).fill('Core');
    await page.getByRole('button', { name: 'Assign', exact: true }).click();
    const teams = page.getByTestId('teams');
    await expect(teams.getByText('2 people')).toBeVisible();

    // Undo the assignment, then do it again.
    await page.getByRole('button', { name: 'Undo last change' }).click();
    await expect(teams.getByText('No teams yet')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Undo last change' })).toBeDisabled();
    await page.getByRole('checkbox', { name: 'Select person Alice M.' }).click();
    await bob.click();
    await page.getByRole('button', { name: 'Assign to team…' }).click();
    await page.getByRole('combobox', { name: /^Team/ }).fill('Core');
    await page.getByRole('button', { name: 'Assign', exact: true }).click();
    await expect(teams.getByText('2 people')).toBeVisible();

    // Search ignores accents and case.
    await page.getByRole('searchbox', { name: 'Search people and identities' }).fill('chloe');
    await expect(list.getByText('Chloé Petit')).toBeVisible();
    await expect(list.getByText('Alice M.', { exact: true })).toHaveCount(0);
    await page.getByRole('searchbox', { name: 'Search people and identities' }).fill('');

    // Export (explicit download), then import it back merged: nothing new, no conflict.
    const download = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Export JSON' }).click();
    const file = await (await download).path();
    await page.getByRole('button', { name: 'Import JSON…' }).click();
    await page.getByLabel('JSON file to import').setInputFiles(file);
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(page.getByTestId('import-report')).toContainText(
      'Imported: 0 teams added, 0 people added, 0 updated, 0 identities. Nothing changed.',
    );
    await expect(page.getByRole('button', { name: 'Undo last change' })).toBeEnabled();
    // An invalid file is refused with the reason.
    await page.getByRole('button', { name: 'Import JSON…' }).click();
    await page.getByLabel('JSON file to import').setInputFiles({
      name: 'bad.json',
      mimeType: 'application/json',
      buffer: Buffer.from('{"format":"whodidwhat-people","version":9,"teams":[],"people":[]}'),
    });
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(page.getByText('version: must be 1 or 2')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();

    await page.getByRole('button', { name: 'New team' }).click();
    await page.getByRole('textbox', { name: 'Team name' }).fill('Engineering');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.getByRole('button', { name: 'Add sub-team to Engineering' }).click();
    await page.getByRole('button', { name: 'Undo last change' }).click();
    await expect(page.getByRole('combobox', { name: 'Parent team' })).toHaveCount(0);
    await page.getByRole('button', { name: 'New team' }).click();
    await page.getByRole('textbox', { name: 'Team name' }).fill('Engineering');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.getByRole('button', { name: 'Add sub-team to Engineering' }).click();
    await expect(page.getByRole('combobox', { name: 'Parent team' })).toHaveValue('Engineering');
    await page.getByRole('textbox', { name: 'Team name' }).fill('Frontend');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    const engineering = teams.locator(':scope > li').filter({ hasText: 'Engineering' });
    await expect(engineering.getByText('Frontend', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Move team Core', exact: true }).click();
    await page.getByRole('combobox', { name: 'New parent for Core' }).selectOption('Engineering');
    await page.getByRole('button', { name: 'Move team', exact: true }).click();
    await expect(engineering.getByText('Core', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Move team Engineering', exact: true }).click();
    await page.getByRole('combobox', { name: 'New parent for Engineering' }).selectOption('Core');
    await page.getByRole('button', { name: 'Move team', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'parent cycle' })).toBeVisible();
    await expect(engineering.getByText('Core', { exact: true })).toBeVisible();

    await page.getByRole('checkbox', { name: 'Select person Alice M.' }).click();
    await page.getByRole('button', { name: 'Assign to team…' }).click();
    await page.getByRole('combobox', { name: /^Team/ }).fill('Frontend');
    await page.getByRole('button', { name: 'Assign', exact: true }).click();
    await expect(list.getByText('Frontend · main')).toBeVisible();

    // Combined dashboard: by person (aliases applied) and by team.
    await page.goto(COMBINED);
    const table = page.getByTestId('summary');
    await expect(table.getByText('Alice M.', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(table.getByText('Alice MARTIN', { exact: true })).toHaveCount(0);
    const total = await table.locator('tfoot td').nth(1).textContent();
    await page.getByRole('radio', { name: 'Teams' }).click();
    await expect(table.getByText('Engineering', { exact: true })).toBeVisible();
    await page.getByRole('combobox', { name: 'Team level' }).selectOption({ label: 'Engineering' });
    await expect(table.getByText('Core', { exact: true })).toBeVisible();
    await expect(table.getByText('Frontend', { exact: true })).toBeVisible();
    await expect(table.getByText('Unassigned', { exact: true })).toBeVisible();
    await expect(table.locator('tfoot td').nth(1)).toHaveText(total ?? '');
    await page
      .getByRole('combobox', { name: 'Filter by team' })
      .selectOption({ label: 'Engineering' });
    await expect(table.getByText('Unassigned', { exact: true })).toHaveCount(0);
    await expect(table.getByText('Frontend', { exact: true })).toBeVisible();
    await page.getByRole('radio', { name: 'Identities' }).click();
    await expect(table.getByText('Alice MARTIN', { exact: true })).toBeVisible();

    // A changed configuration can remove the selected team while the dashboard is open.
    await page.getByRole('radio', { name: 'Teams' }).click();
    await expect(table.getByText('Frontend', { exact: true })).toBeVisible();
    const rename = async (team: string, name: string) => {
      const current = await page.request.get(`${BASE}/api/people`);
      const { owner, revision } = (await current.json()) as { owner: string; revision: number };
      const response = await page.request.post(`${BASE}/api/people`, {
        headers: { origin: new URL(page.url()).origin },
        data: { owner, revision, op: 'renameTeam', team, name },
      });
      expect(response.ok()).toBe(true);
    };
    await rename('Engineering', 'Platform');
    await page.getByRole('radio', { name: 'Week', exact: true }).click();
    await expect(page.getByRole('combobox', { name: 'Filter by team' })).toHaveValue('');
    await expect(page.getByRole('combobox', { name: 'Team level' })).toHaveValue('');
    await expect(table.getByText('Platform', { exact: true })).toBeVisible();
    await expect(table.locator('tfoot td').nth(1)).toHaveText(total ?? '');
    await rename('Platform', 'Engineering');

    // Single-project dashboard too.
    await page.goto(`${BASE}/dashboard?p=111:develop`);
    await page.getByRole('radio', { name: 'Teams' }).click();
    await expect(table.getByText('Engineering', { exact: true })).toBeVisible();
    await page.getByRole('combobox', { name: 'Team level' }).selectOption({ label: 'Engineering' });
    await expect(table.getByText('Frontend', { exact: true })).toBeVisible();

    // Reopening a saved view uses the viewer's hierarchy and merged identities.
    await page
      .getByRole('combobox', { name: 'Filter by team' })
      .selectOption({ label: 'Engineering' });
    await page.getByRole('button', { name: 'Save selection' }).click();
    await page.getByLabel('Selection name').fill('Engineering branches');
    await page.getByLabel('Selection name').press('Enter');
    await expect(page.getByText('Saved to your personal space')).toBeVisible();
    await page.goto(BASE);
    const saved = page.getByRole('link', { name: 'Engineering branches' });
    await saved.click();
    await page.getByRole('button', { name: 'Compare dates' }).click();
    await page.getByRole('button', { name: 'Compare', exact: true }).click();
    const compared = page.getByTestId('comparison');
    await expect(compared).toContainText('Frontend');
    await expect(compared).not.toContainText('Unassigned');
    await page.getByRole('radio', { name: 'People', exact: true }).click();
    await expect(compared).toContainText('Alice M.');
    await page.goto(BASE);
    page.once('dialog', (d) => d.accept());
    await page
      .getByRole('listitem')
      .filter({ has: saved })
      .getByRole('button', { name: 'Delete' })
      .click();
    await expect(saved).toHaveCount(0);
  });
});

/** The query a page sends with an import (whose configuration, at which revision). */
async function ownerAndRevision(page: import('@playwright/test').Page): Promise<string> {
  const res = await page.request.get(`${BASE}/api/people`);
  const { owner, revision } = (await res.json()) as { owner: string; revision: number };
  return `owner=${encodeURIComponent(owner)}&revision=${String(revision)}`;
}
