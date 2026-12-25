import { expect, request, test } from '@playwright/test';

const API = 'http://localhost:4000';

test('admin cookie session can publish, render, rotate, and log out', async ({ page }) => {
  const title = `Smoke ${Date.now()}`;
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  const anonymousLogin = await page.request.post(`${API}/api/auth/login`, {
    headers: { 'Content-Type': 'application/json', 'X-OpenPress-Client': 'web' },
    data: { email: 'admin@openpress.local', password: 'admin12345' },
  });
  expect(anonymousLogin.status()).toBe(403);

  await page.goto('/admin/login');
  await page.locator('#email').fill('admin@openpress.local');
  await page.locator('#password').fill('admin12345');
  await page.getByRole('button', { name: 'Log In' }).click();
  await expect(page.getByText('Howdy, Admin')).toBeVisible();

  const issued = (await page.context().cookies(API)).find((cookie) => cookie.name === 'op_refresh');
  expect(issued?.value).toBeTruthy();

  await page.goto('/admin/posts/new');
  await page.getByLabel('Add title').fill(title);
  await page.getByRole('banner').getByRole('button', { name: 'Publish' }).click();
  await page.waitForURL(/\/admin\/posts\/(?!new(?:\?|$))[^/?#]+/);
  await page.goto(`/${slug}`);
  await expect(page.getByRole('heading', { name: title })).toBeVisible();

  const rotate = () =>
    page.evaluate(async (api) => {
      const csrfRes = await fetch(`${api}/api/auth/csrf`, {
        credentials: 'include',
        headers: { 'X-OpenPress-Client': 'web' },
      });
      const csrf = ((await csrfRes.json()) as { csrfToken?: string }).csrfToken;
      const res = await fetch(`${api}/api/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-OpenPress-Client': 'web',
          'X-OpenPress-CSRF': csrf ?? '',
        },
        body: '{}',
      });
      const data = (await res.json()) as { csrfToken?: string };
      return { status: res.status, csrfToken: data.csrfToken ?? csrf };
    }, API);
  const refreshCookie = async () =>
    (await page.context().cookies(API)).find((cookie) => cookie.name === 'op_refresh')?.value;

  const rotation = await rotate();
  expect(rotation.status).toBeLessThan(300);
  // The CSRF token must not be persisted in web storage.
  expect(await page.evaluate(() => sessionStorage.getItem('op_csrf'))).toBeNull();
  const second = await refreshCookie();
  expect(second).toBeTruthy();
  expect(second).not.toBe(issued?.value);

  // Rotate a second time. The first token is now two generations old:
  // outside the 30s concurrent-tab grace that only covers the immediately
  // previous token, so replaying it is reuse and must be rejected.
  const rotation2 = await rotate();
  expect(rotation2.status).toBeLessThan(300);
  const csrf = rotation2.csrfToken;
  expect(csrf).toBeTruthy();
  const current = await refreshCookie();
  expect(current).toBeTruthy();
  expect(current).not.toBe(second);
  expect(current).not.toBe(issued?.value);

  const isolated = await request.newContext();
  const reused = await isolated.post(`${API}/api/auth/refresh`, {
    headers: {
      'Content-Type': 'application/json',
      Cookie: `op_refresh=${issued?.value}; op_csrf=${csrf}`,
      'X-OpenPress-CSRF': csrf as string,
    },
    data: {},
  });
  expect(reused.status()).toBe(401);

  // Reuse revokes the whole session family: even the current token dies.
  const familyRevoked = await isolated.post(`${API}/api/auth/refresh`, {
    headers: {
      'Content-Type': 'application/json',
      Cookie: `op_refresh=${current}; op_csrf=${csrf}`,
      'X-OpenPress-CSRF': csrf as string,
    },
    data: {},
  });
  expect(familyRevoked.status()).toBe(401);

  // Sign in again to exercise the logout flow on a live session.
  await page.goto('/admin/login');
  await page.locator('#email').fill('admin@openpress.local');
  await page.locator('#password').fill('admin12345');
  await page.getByRole('button', { name: 'Log In' }).click();
  await expect(page.getByText('Howdy, Admin')).toBeVisible();
  const live = await refreshCookie();
  expect(live).toBeTruthy();
  expect(live).not.toBe(current);

  await page.goto('/admin');
  await page.getByText('Howdy, Admin').hover();
  await page.getByRole('menuitem', { name: 'Log Out' }).click();
  await page.waitForURL(/\/admin\/login/);

  const afterLogout = await page.request.get(`${API}/api/auth/me`);
  expect(afterLogout.status()).toBe(401);
  const revoked = await isolated.post(`${API}/api/auth/refresh`, {
    headers: {
      'Content-Type': 'application/json',
      Cookie: `op_refresh=${live}; op_csrf=${csrf}`,
      'X-OpenPress-CSRF': csrf as string,
    },
    data: {},
  });
  expect(revoked.status()).toBe(401);
  await isolated.dispose();
});
