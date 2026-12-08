import { BASE, expect, GOOD_TOKEN, signIn, test } from './helpers';

test.describe('sign in', () => {
  test('is served under the base path only, never framed', async ({ page, request }) => {
    expect((await request.get('/')).status()).toBe(404);
    const home = await request.get(BASE);
    expect(home.headers()['x-frame-options']).toBe('DENY');
    expect(home.headers()['content-security-policy']).toBe("frame-ancestors 'none'");
    await page.goto(BASE);
    await expect(page.getByRole('heading', { name: 'Sign in with a GitLab token' })).toBeVisible();
    await expect(page.getByTestId('build-info')).toContainText('Analyses are not purged by age');
    await expect(page.getByRole('link', { name: 'Create one' })).toHaveAttribute(
      'href',
      /\/gitlab\/-\/user_settings\/personal_access_tokens\?name=whodidwhat&scopes=read_api,read_repository$/,
    );
  });

  test('refuses a token without read_repository, with the reason', async ({ page, context }) => {
    await page.goto(BASE);
    await page.getByLabel('Access token').fill('glpat-no-repo-token-1');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.locator('form').getByRole('alert')).toHaveText(
      'This token is missing the read_repository (to download the code) scope. Create a token with read_api and read_repository.',
    );
    expect(await context.cookies()).toEqual([]);
    expect(page.url()).not.toContain('glpat'); // never submitted as a query string
  });

  test('refuses an instance that redirects', async ({ page }) => {
    await page.goto(BASE);
    await page.getByLabel('GitLab instance').selectOption({ label: '127.0.0.1:4010/moved' });
    await page.getByLabel('Access token').fill(GOOD_TOKEN);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.locator('form').getByRole('alert')).toContainText(
      'Redirects are not followed',
    );
  });

  test('refuses an invalid token', async ({ page }) => {
    await page.goto(BASE);
    await page.getByLabel('Access token').fill('glpat-not-a-real-token');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.locator('form').getByRole('alert')).toContainText(
      'invalid, expired or revoked',
    );
  });

  test('sets an HttpOnly, SameSite=Lax session cookie scoped to the base path', async ({
    page,
    context,
  }) => {
    await signIn(page);
    await expect(page.getByText('@alice')).toBeVisible();
    await expect(page.getByText('read_api, read_repository')).toBeVisible();
    const cookies = await context.cookies();
    expect(cookies).toHaveLength(1);
    const [cookie] = cookies;
    expect(cookie).toMatchObject({
      name: 'wdw_session',
      path: BASE,
      httpOnly: true,
      sameSite: 'Lax',
      // Secure is dropped only because this run sets WDW_INSECURE_COOKIE (served over http).
      secure: false,
    });
    const ttl = (cookie?.expires ?? 0) - Date.now() / 1000;
    expect(ttl).toBeGreaterThan(8 * 3600 - 120);
    expect(ttl).toBeLessThanOrEqual(8 * 3600);
    expect(cookie?.value).not.toContain(GOOD_TOKEN);
    expect(await page.evaluate(() => document.cookie)).toBe('');
  });

  test('refuses mutations without a same-origin Origin', async ({ page, request }) => {
    await signIn(page);
    const cookie = (await page.context().cookies())[0];
    const headers = { cookie: `wdw_session=${cookie?.value ?? ''}` };
    const evil = await request.delete(`${BASE}/api/session`, {
      headers: { ...headers, origin: 'https://evil.example' },
    });
    expect(evil.status()).toBe(403);
    const none = await request.post(`${BASE}/api/session`, {
      headers: { 'content-type': 'application/json' },
      data: { token: GOOD_TOKEN },
    });
    expect(none.status()).toBe(403);
    // Still signed in.
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Choose projects to analyse' })).toBeVisible();
  });

  test('signs out', async ({ page, context }) => {
    await signIn(page);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('heading', { name: 'Sign in with a GitLab token' })).toBeVisible();
    expect(await context.cookies()).toEqual([]);
  });

  test('switches between light and dark themes', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto(BASE);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.getByRole('button', { name: 'Switch to dark theme' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  });
});
