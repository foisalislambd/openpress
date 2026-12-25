import { expect, test, type Page } from '@playwright/test';

const API = 'http://localhost:4000';

async function login(page: Page) {
  await page.goto('/admin/login');
  await page.locator('#email').fill('admin@openpress.local');
  await page.locator('#password').fill('admin12345');
  await page.getByRole('button', { name: 'Log In' }).click();
  await expect(page.getByText('Howdy, Admin')).toBeVisible();
}

async function headers(page: Page) {
  // CSRF token is memory-only in the web app; fetch a fresh one bound to
  // this browser context's cookies instead of reading web storage.
  const res = await page.request.get(`${API}/api/auth/csrf`, {
    headers: { 'X-OpenPress-Client': 'web' },
  });
  const csrf = ((await res.json()) as { csrfToken?: string }).csrfToken;
  return {
    'Content-Type': 'application/json',
    'X-OpenPress-Client': 'web',
    'X-OpenPress-CSRF': csrf ?? '',
  };
}

test('block styles, details, customizer preview, widget order, and hooks', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page);
  const csrf = await headers(page);

  const reset = await page.request.put(`${API}/api/settings`, {
    headers: csrf,
    data: { activeTheme: 'default', themeMods: { accent: '#112233', background: '#f7f7f7', font: 'serif' } },
  });
  expect(reset.status(), await reset.text()).toBeLessThan(300);

  const title = `Parity ${Date.now()}`;
  const created = await page.request.post(`${API}/api/content`, {
    headers: csrf,
    data: {
      title,
      type: 'POST',
      status: 'PUBLISHED',
      blocks: [
        {
          id: 'p1',
          type: 'paragraph',
          props: { textColor: '#112233', backgroundColor: '#f0f0f0', fontSize: '20px', padding: '8px', borderRadius: '4px' },
          content: [{ type: 'text', text: 'Styled paragraph' }],
        },
        {
          id: 'd1',
          type: 'details',
          props: { summary: 'More about the tide' },
          children: [{ id: 'd1p', type: 'paragraph', content: [{ type: 'text', text: 'Hidden harbor note' }], children: [] }],
        },
        {
          id: 'c1',
          type: 'columns',
          children: [
            { id: 'col1', type: 'column', children: [{ id: 'col1p', type: 'paragraph', content: [{ type: 'text', text: 'Left column' }], children: [] }] },
            { id: 'col2', type: 'column', children: [{ id: 'col2p', type: 'paragraph', content: [{ type: 'text', text: 'Right column' }], children: [] }] },
          ],
        },
        { id: 't1', type: 'table', props: { rows: '[["Port","Starboard"],["Aft","Bow"]]' } },
      ],
    },
  });
  expect(created.status(), await created.text()).toBeLessThan(300);
  const post = (await created.json()) as { slug: string; id: string };

  await page.goto(`/${post.slug}`);
  await expect(page.getByText('Styled paragraph')).toBeVisible();
  await expect(page.locator('.op-block-style').first()).toHaveCSS('color', 'rgb(17, 34, 51)');
  await page.getByText('More about the tide').click();
  await expect(page.getByText('Hidden harbor note')).toBeVisible();
  await expect(page.getByText('Left column')).toBeVisible();
  await expect(page.getByText('Starboard')).toBeVisible();

  await page.goto(`/admin/posts/${post.id}`);
  await page.getByText('Styled paragraph').click();
  await page.getByRole('button', { name: 'Block', exact: true }).click();
  await expect(page.getByText('Styles', { exact: true })).toBeVisible();
  await page.getByLabel('Text color').fill('#445566');
  await page.getByRole('banner').getByRole('button', { name: 'Update' }).click();
  await expect(page.getByText('Updated.')).toBeVisible();

  await page.goto('/admin/posts/new');
  await page.getByLabel('Add title').fill(`Slash ${Date.now()}`);
  await page.getByRole('button', { name: 'Type / to choose a block' }).click();
  await page.getByPlaceholder('Type / to choose a block').fill('/details');
  await page.getByPlaceholder('Type / to choose a block').press('Enter');
  await expect(page.getByLabel('Summary')).toBeVisible();

  await page.goto('/admin/appearance/customize');
  await expect(page.getByTitle('Site preview')).toBeVisible();
  await page.locator('label', { hasText: 'Accent color' }).locator('xpath=following-sibling::input[1]').fill('#aa3344');
  const preview = page.frameLocator('iframe[title="Site preview"]');
  await expect(preview.locator('body')).toBeVisible();
  await expect
    .poll(async () => preview.locator('html').evaluate((node) => getComputedStyle(node).getPropertyValue('--op-accent').trim()).catch(() => ''))
    .toBe('#aa3344');
  // Exact label: the customizer also has a "Background image URL" field.
  await page.getByRole('textbox', { name: 'Background', exact: true }).fill('#ddeeff');
  await expect
    .poll(async () => preview.locator('.op-site').evaluate((node) => getComputedStyle(node).backgroundColor).catch(() => ''))
    .toBe('rgb(221, 238, 255)');

  await page.goto('/admin/appearance/widgets');
  await page.getByRole('button', { name: 'Add' }).nth(0).click();
  await page.getByRole('button', { name: 'Add' }).nth(3).click();
  await page.reload();
  const search = page.locator('.op-postbox[draggable="true"]').filter({ hasText: 'Search' }).first();
  const categories = page.locator('.op-postbox[draggable="true"]').filter({ hasText: 'Categories' }).first();
  await expect(search).toBeVisible();
  await expect(categories).toBeVisible();
  await search.dragTo(categories);
  await expect(page.getByText('Widgets saved.')).toBeVisible();

  const seo = await page.request.get(`${API}/api/plugins`, { headers: csrf });
  const plugins = (await seo.json()) as { id: string; enabled: boolean }[];
  const row = plugins.find((plugin) => plugin.id === 'seo');
  if (row && !row.enabled) {
    const toggled = await page.request.patch(`${API}/api/plugins/seo/toggle`, { headers: csrf });
    expect(toggled.status()).toBeLessThan(300);
  }

  await page.goto('/admin/tools/hooks');
  await expect(page.getByRole('heading', { name: 'Hooks' })).toBeVisible();
  await expect(page.getByText('the_content')).toBeVisible();
  await expect(page.getByText('save_post')).toBeVisible();
  await expect(page.getByText('Isolated process').first()).toBeVisible();
  await page.getByPlaceholder('Search hooks').fill('document_title');
  await expect(page.getByText('document_title')).toBeVisible();
  await expect(page.getByRole('cell', { name: 'seo (10)' })).toBeVisible();
});
