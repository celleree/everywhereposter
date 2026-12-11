import { test, expect, openApp } from './fixtures';

test.skip(process.env.EP_CLAUDE_BROWSER !== '1', 'isolated Claude Code fixture only');

test('Claude Code: shows the exact batch, and only approves on click', async ({ page }) => {
  const id = '89b8b702-2770-4e27-a9fb-84982f964c5f';
  let approvals = 0;
  await page.route('**/backend-api/oauth/claude-review/' + id, async (route) => {
    if (route.request().method() === 'POST') {
      approvals++;
      return route.fulfill({ json: { approved: true } });
    }
    return route.fulfill({ json: {
      preview: { type: 'schedule', date: '2035-01-01T18:00:00Z', posts: [
        { integrationId: 'one', content: 'First caption', settings: { visibility: 'public' } },
        { integrationId: 'two', content: 'Second caption', settings: {} },
      ] },
      destinations: [
        { id: 'one', name: 'Test channel', platform: 'youtube', attachments: [{ id: 'a', path: '/uploads/example.mp4' }] },
        { id: 'two', name: 'Test profile', platform: 'linkedin', attachments: [] },
      ],
    } });
  });

  await page.goto('/oauth/approve-post#' + id);
  await expect(page.getByRole('heading', { name: 'Review Claude Code post' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Test channel (youtube)' })).toBeVisible();
  await expect(page.getByText('First caption')).toBeVisible();
  await expect(page.getByText('Second caption')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open attachment 1' })).toHaveAttribute('href', /uploads\/example.mp4$/);
  expect(approvals).toBe(0);
  await page.getByRole('button', { name: 'Approve this batch' }).click();
  await expect(page.getByRole('status')).toContainText('Approved. Return to Claude Code');
  expect(approvals).toBe(1);
});


test('Claude Code: admin setup creates credentials on demand and keeps the secret out of the command', async ({ page, isMobile }) => {
  let issued = 0;
  await page.route('**/backend-api/user/oauth-app/claude-code', async (route) => {
    if (route.request().method() === 'POST') {
      issued++;
      return route.fulfill({ json: { clientId: 'pcc_fixture', callbackPort: 48167, clientSecret: 'only-in-the-clipboard' } });
    }
    return route.fulfill({ json: { configured: false } });
  });
  await openApp(page, '/settings');
  if (isMobile) await page.locator('.settings-navigation select').selectOption('claude_code');
  else await page.getByRole('navigation', { name: 'Settings', exact: true }).getByRole('button', { name: 'Claude Code' }).click();
  await expect(page.getByRole('heading', { name: 'Claude Code' })).toBeVisible();
  expect(issued).toBe(0);
  await page.getByRole('button', { name: 'Set up Claude Code' }).click();
  await expect(page.getByText(/claude mcp add --transport http/)).toContainText('/backend-api/mcp-oauth');
  await expect(page.getByRole('button', { name: 'Client secret' })).toBeVisible();
  await expect(page.getByText('only-in-the-clipboard', { exact: true })).toHaveCount(0);
  expect(issued).toBe(1);
});
