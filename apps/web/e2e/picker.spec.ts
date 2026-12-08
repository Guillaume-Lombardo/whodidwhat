import { BASE, expect, selectionParams, signIn, test } from './helpers';

test.describe('project picker', () => {
  test('checking a group selects all its projects, in the URL', async ({ page }) => {
    await signIn(page);
    const tree = page.getByRole('tree', { name: 'Groups' });
    await expect(tree.getByText('Platform', { exact: true })).toBeVisible();
    await expect(tree.getByText('Data', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Expand Platform' }).click();
    await expect(tree.getByText('Tools', { exact: true })).toBeVisible();
    await expect(tree.getByText('api', { exact: true })).toBeVisible();

    await page
      .getByRole('checkbox', { name: 'Select all projects of Platform', exact: true })
      .click();
    await expect(page.getByText('5 projects', { exact: true })).toBeVisible();
    await expect
      .poll(() => selectionParams(page).sort())
      .toEqual(['101:main', '102:main', '111:develop', '112:main', '121:main'].sort());
    await expect(page.getByText('To compute').first()).toBeVisible();

    // Unchecking one project makes the group indeterminate.
    await page.getByRole('checkbox', { name: 'Select project Platform / api' }).click();
    await expect(page.getByText('4 projects', { exact: true })).toBeVisible();
    await expect(
      page.getByRole('checkbox', { name: 'Select all projects of Platform', exact: true }),
    ).toHaveAttribute('data-state', 'indeterminate');
  });

  test('a partly selected group shows an indeterminate box', async ({ page }) => {
    await signIn(page);
    await page.getByRole('button', { name: 'Expand Platform' }).click();
    await page.getByRole('button', { name: 'Expand Platform / Tools' }).click();
    await page.getByRole('checkbox', { name: 'Select all projects of Platform / Tools' }).click();
    await expect(page.getByText('2 projects', { exact: true })).toBeVisible();
    await expect(
      page.getByRole('checkbox', { name: 'Select all projects of Platform / Tools' }),
    ).toHaveAttribute('data-state', 'checked');
    await expect(
      page.getByRole('checkbox', { name: 'Select all projects of Platform', exact: true }),
    ).toHaveAttribute('data-state', 'indeterminate');
  });

  test('empty repositories cannot be selected', async ({ page }) => {
    await signIn(page);
    await page.getByRole('button', { name: 'Expand Data' }).click();
    await expect(
      page.getByRole('checkbox', { name: 'Select project Data / warehouse' }),
    ).toBeDisabled();
    await page.getByRole('checkbox', { name: 'Select all projects of Data', exact: true }).click();
    await expect(page.getByText('1 project', { exact: true })).toBeVisible();
    await expect.poll(() => selectionParams(page)).toEqual(['201:main']);
  });

  test('fuzzy search for groups and projects, with highlights and no pagination', async ({
    page,
  }) => {
    await signIn(page);
    await page.getByLabel('Search groups').fill('PL/TLS');
    const tree = page.getByRole('tree', { name: 'Groups' });
    await expect(tree.getByText('platform/tools')).toBeVisible();
    await expect(tree.locator('mark').filter({ hasText: '/t' })).toBeVisible();
    await expect(tree.getByText('Data', { exact: true })).toHaveCount(0);
    await page.getByLabel('Search groups').fill('zzz');
    await expect(page.getByText('No group matches “zzz”.')).toBeVisible();

    await page.getByRole('tab', { name: 'Your projects' }).click();
    await page.getByLabel('Search projects').fill('AL/DTF');
    await expect(page.getByText('alice/dotfiles')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0);
    await page.getByRole('checkbox', { name: 'Select project Alice Martin / dotfiles' }).click();
    await expect.poll(() => selectionParams(page)).toEqual(['401:main']);
  });

  test('branch selector: default preselected, server-side search', async ({ page }) => {
    await signIn(page);
    await page.getByRole('tab', { name: 'Your projects' }).click();
    await page.getByRole('checkbox', { name: 'Select project Platform / api' }).click();
    const trigger = page.getByRole('button', { name: 'Branch of Platform / api: main' });
    await expect(trigger).toBeVisible();
    await trigger.click();
    await expect(page.getByRole('option', { name: /main\s*default/ })).toBeVisible();
    await page.getByLabel('Search branches').fill('release');
    await expect(page.getByRole('option')).toHaveCount(2);
    await page.getByRole('option', { name: 'release/2.0' }).getByRole('button').click();
    await expect(
      page.getByRole('button', { name: 'Branch of Platform / api: release/2.0' }),
    ).toBeVisible();
    await expect.poll(() => selectionParams(page)).toEqual(['101:release/2.0']);
  });

  test('a shared link is re-read with the viewer token', async ({ page }) => {
    const shared = '?p=101:develop&p=102:gone&p=301:main&p=111';
    // Not signed in yet: the selection survives the sign-in.
    await page.goto(`${BASE}${shared}`);
    await expect(
      page.getByText('Sign in to open the shared selection of 4 projects.'),
    ).toBeVisible();
    await page.getByLabel('Access token').fill('glpat-good-token-0001');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText('4 projects', { exact: true })).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Branch of Platform / api: develop' }),
    ).toBeVisible();
    await expect(page.getByText('Branch not found', { exact: true })).toBeVisible();
    await expect(page.getByText('Not accessible with your token', { exact: true })).toBeVisible();
    // A bare id gets its default branch pinned in the link.
    await expect
      .poll(() => selectionParams(page))
      .toEqual(['101:develop', '102:gone', '301:main', '111:develop']);
    // The link names the instance its project ids belong to.
    expect(new URL(page.url()).searchParams.get('i')).toBe('https://127.0.0.1:4010/gitlab');
    await page.getByRole('button', { name: 'Remove Project #301' }).click();
    await expect(page.getByText('3 projects', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Clear' }).click();
    await expect(page.getByText('No project selected yet.')).toBeVisible();
    await expect.poll(() => selectionParams(page)).toEqual([]);
  });

  test('a link made on another instance is not opened', async ({ page }) => {
    // Signed out, the sign-in form preselects the link's instance when it is allowed.
    const link = '?i=https%3A%2F%2F127.0.0.1%3A4010%2Fmoved&p=101:main';
    await page.goto(`${BASE}${link}`);
    await expect(page.getByLabel('GitLab instance')).toHaveValue('https://127.0.0.1:4010/moved');
    // Signed in elsewhere, an allowed instance is named so the viewer knows where to sign in.
    await signIn(page);
    await page.goto(`${BASE}${link}`);
    await expect(
      page.getByText('This link selects projects on https://127.0.0.1:4010/moved', {
        exact: false,
      }),
    ).toBeVisible();
    await expect(page.getByText('No project selected yet.')).toBeVisible();
    // Any other value is never echoed.
    await page.goto(`${BASE}?i=evil.example%20sign%20in%20here&p=101:main`);
    await expect(
      page.getByText('This link selects projects on a GitLab instance this server does not allow.'),
    ).toBeVisible();
    await expect(page.getByText('evil.example')).toHaveCount(0);
    await expect(page.getByText('No project selected yet.')).toBeVisible();
  });
});

test('overflow uses GitLab search and continues only the large list in an expanded group', async ({
  page,
}) => {
  const calls: { groups: string | null; projects: string | null; search: string | null }[] = [];
  const project = (id: number, name: string) => ({
    id,
    name,
    pathWithNamespace: `platform/${name}`,
    nameWithNamespace: `Platform / ${name}`,
    defaultBranch: 'main',
    webUrl: null,
    archived: false,
  });
  await page.route('**/api/gitlab/groups/10/children?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const search = params.get('search');
    const groups = params.get('groups');
    const projects = params.get('projects');
    calls.push({ groups, projects, search });
    return route.fulfill({
      json: {
        groups: { items: [], nextPage: null },
        projects: {
          items: !search
            ? Array.from({ length: 500 }, (_, i) => project(3000 + i, `seed-${String(i)}`))
            : projects === '1'
              ? [project(4001, 'extra-one')]
              : [project(4002, 'extra-two')],
          nextPage: projects === '1' ? 6 : null,
        },
      },
    });
  });
  await signIn(page);
  await page.getByRole('button', { name: 'Expand Platform', exact: true }).click();
  await expect(
    page.getByText('More than 500 subgroups or projects.', { exact: false }),
  ).toBeVisible();
  await page.getByLabel('Search groups').fill('extra');
  await expect(
    page.getByRole('checkbox', { name: 'Select project Platform / extra-one' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(
    page.getByRole('checkbox', { name: 'Select project Platform / extra-two' }),
  ).toBeVisible();
  expect(calls).toEqual([
    { groups: '1', projects: '1', search: '' },
    { groups: '0', projects: '1', search: 'extra' },
    { groups: '0', projects: '6', search: 'extra' },
  ]);
});
