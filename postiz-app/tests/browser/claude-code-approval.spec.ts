import { test, expect, openApp } from './fixtures';

test.skip(process.env.EP_CLAUDE_BROWSER !== '1', 'isolated Claude Code fixture only');

test('Consent matches the validated client and requested scopes', async ({ page }) => {
  await page.route('**/backend-api/oauth/authorize?*', route => {
    const params = new URL(route.request().url()).searchParams;
    return route.fulfill({ json: { app: {
      name: 'Test client', clientId: params.get('client_id'), redirectUrl: params.get('redirect_uri'),
    } } });
  });
  for (const [client, scope, redirect, library, upload] of [
    ['pcc_fixture', 'posts:write', 'http://localhost:48167/callback', true, false],
    ['pcl_fixture', 'posts:write', 'https://claude.ai/api/mcp/auth_callback', true, false],
    ['pcg_fixture', 'posts:write', 'https://www.cursor.com/agents/mcp/oauth/callback', true, false],
    ['pcg_fixture', 'posts:write', 'http://localhost:8787/callback', true, false],
    ['chatgpt_fixture', 'posts:write', 'https://chatgpt.com/connector_platform_oauth_redirect', false, true],
    ['pcc_fixture', 'accounts:read', 'http://localhost:48167/callback', false, false],
  ] as const) {
    const params = new URLSearchParams({ response_type: 'code', client_id: client, scope, redirect_uri: redirect });
    await page.goto('/oauth/authorize?' + params);
    await expect(page.getByRole('button', { name: 'Authorize', exact: true })).toBeVisible();
    await expect(page.getByText(new URL(redirect).host, { exact: true })).toBeVisible();
    await expect(page.getByText(/List filenames, IDs and file types/)).toHaveCount(Number(library));
    await expect(page.getByText(/approve each batch/)).toHaveCount(Number(library));
    await expect(page.getByText(/Upload media and publish/)).toHaveCount(Number(upload));
    await expect(page.getByText('Read your connected social accounts')).toHaveCount(Number(scope === 'accounts:read'));
  }
});

test('Consent blocks a callback that differs from the validated destination', async ({ page }) => {
  await page.route('**/backend-api/oauth/authorize?*', route => route.fulfill({ json: {
    app: { name: 'Grok Bot', clientId: 'pcg_fixture', redirectUrl: 'https://www.cursor.com/agents/mcp/oauth/callback' },
  } }));
  const params = new URLSearchParams({
    response_type: 'code', client_id: 'pcg_fixture', scope: 'posts:write', redirect_uri: 'http://localhost:8787/callback',
  });
  await page.goto('/oauth/authorize?' + params);
  await expect(page.getByText('Authorization Error')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Authorize', exact: true })).toHaveCount(0);
});

test('Approved Apps distinguishes same-day Claude grants and revokes only the chosen workspace', async ({ page, isMobile }) => {
  const removed: string[] = [];
  const grants = ['North', 'South'].map(name => ({
    id: 'grant-' + name, createdAt: '2026-10-01T12:00:00Z', oauthApp: { name: 'Claude Code' },
    workspace: { id: 'id-' + name, name },
  }));
  await page.route('**/backend-api/user/approved-apps', route =>
    route.fulfill({ json: grants.filter(g => !removed.includes(g.id)) }));
  await page.route('**/backend-api/user/approved-apps/*', route => {
    if (route.request().method() === 'DELETE') removed.push(route.request().url().split('/').pop()!);
    return route.fulfill({ json: { success: true } });
  });
  await openApp(page, '/settings');
  if (isMobile) await page.locator('.settings-navigation select').selectOption('approved_apps');
  else await page.getByRole('navigation', { name: 'Settings', exact: true }).getByRole('button', { name: 'Approved Apps' }).click();
  const label = 'Claude Code — South (id-South)';
  const south = page.getByText(label, { exact: true });
  await expect(south).toBeVisible();
  await page.getByRole('button', { name: 'Revoke', exact: true }).nth(1).click();
  await expect(page.getByText('Are you sure you want to revoke access for ' + label + '?')).toBeVisible();
  expect(removed).toEqual([]);
  await page.getByRole('button', { name: 'Yes, delete it!' }).click();
  await expect(south).toHaveCount(0);
  await expect(page.getByText('Claude Code — North (id-North)', { exact: true })).toBeVisible();
  expect(removed).toEqual(['grant-South']);
});

test('Signing in returns to the exact approval link without approving the post', async ({ page, context }) => {
  const id = '9a0c9811-14a2-4b0e-a61b-017df3cc555d';
  await context.clearCookies();
  const requests: string[] = [];
  await page.route('**/backend-api/oauth/claude-review/' + id, route => {
    requests.push(route.request().method());
    return route.fulfill({ json: { preview: { type: 'now', posts: [] }, destinations: [] } });
  });
  await page.route('**/backend-api/auth/login', route => route.fulfill({
    headers: { reload: 'true', auth: 'synthetic-playwright-session' }, json: {},
  }));
  await page.goto('/auth/login');
  await page.evaluate(() => localStorage.setItem('returnUrl', '/settings'));
  await page.goto('/oauth/approve-post#' + id);
  expect(new URL(page.url()).searchParams.get('returnUrl')).toBe('/oauth/approve-post');
  expect(await page.evaluate(() => localStorage.getItem('returnUrl'))).toBeNull();
  await page.getByRole('link', { name: 'Login instead' }).click();
  await page.locator('input[name=email]').fill('test@example.invalid');
  await page.locator('input[name=password]').fill('synthetic-fixture-only');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Approve this batch' })).toBeVisible();
  expect(new URL(page.url()).hash).toBe('#' + id);
  expect(new URL(page.url()).pathname).toBe('/oauth/approve-post');
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.every(method => method === 'GET')).toBe(true);
  expect(await page.evaluate(() => sessionStorage.getItem('oauthPostApprovalFragment'))).toBeNull();
  expect(await page.evaluate(() => localStorage.getItem('returnUrl'))).toBeNull();
});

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
  await expect(page.getByRole('heading', { name: 'Review post' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Test channel (youtube)' })).toBeVisible();
  await expect(page.getByText('First caption')).toBeVisible();
  await expect(page.getByText('Second caption')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open attachment 1' })).toHaveAttribute('href', /uploads\/example.mp4$/);
  expect(approvals).toBe(0);
  await page.getByRole('button', { name: 'Approve this batch' }).click();
  await expect(page.getByRole('status')).toContainText('Approved. Return to the assistant');
  expect(approvals).toBe(1);
});


test('Claude Code: admin setup creates credentials on demand and keeps the secret out of the command', async ({ page, isMobile }) => {
  let issued = 0;
  const requests: string[] = [];
  await page.route('**/backend-api/user/oauth-app/claude-code*', async (route) => {
    const request = route.request();
    requests.push(request.method() + ' ' + new URL(request.url()).searchParams.get('workspaceId'));
    if (request.method() === 'PUT') {
      return route.fulfill({ status: 409, json: { message: 'Workspace changed' } });
    }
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
  expect(requests).toContain('GET synthetic-org');
  expect(requests).toContain('POST synthetic-org');
  await page.context().addCookies([{ name: 'showorg', value: 'other-workspace', url: page.url() }]);
  await page.getByRole('button', { name: 'Replace credentials' }).click();
  await page.getByRole('dialog', { name: 'Replace Claude Code credentials?' })
    .getByRole('button', { name: 'Replace credentials' }).click();
  await expect.poll(() => requests).toContain('PUT synthetic-org');
  await expect(page.getByRole('button', { name: 'Client secret' })).toHaveCount(0);
});

test('Claude connector: admin setup shows the hosted callback and keeps the secret out of the page text', async ({ page, isMobile }) => {
  await page.route('**/backend-api/user/oauth-app/claude-connector*', async (route) => {
    if (route.request().method() === 'POST') {
      return route.fulfill({ json: {
        clientId: 'pcl_fixture', redirectUri: 'https://claude.ai/api/mcp/auth_callback',
        clientSecret: 'claude-connector-secret',
      } });
    }
    return route.fulfill({ json: { configured: false } });
  });
  await openApp(page, '/settings');
  if (isMobile) await page.locator('.settings-navigation select').selectOption('claude');
  else await page.getByRole('navigation', { name: 'Settings', exact: true }).getByRole('button', { name: 'Claude', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Claude', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Set up Claude' }).click();
  await expect(page.getByText('Redirect URI: https://claude.ai/api/mcp/auth_callback')).toBeVisible();
  await expect(page.getByText('pcl_fixture')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Client secret' })).toBeVisible();
  await expect(page.getByText('claude-connector-secret', { exact: true })).toHaveCount(0);
});

test('Grok Bot: admin setup shows both registered redirects and keeps the secret out of the page text', async ({ page, isMobile }) => {
  await page.route('**/backend-api/user/oauth-app/grok-bot*', async (route) => {
    if (route.request().method() === 'POST') {
      return route.fulfill({ json: {
        clientId: 'pcg_fixture',
        redirectUris: ['https://www.cursor.com/agents/mcp/oauth/callback', 'http://localhost:8787/callback'],
        clientSecret: 'grok-bot-secret',
      } });
    }
    return route.fulfill({ json: { configured: false } });
  });
  await openApp(page, '/settings');
  if (isMobile) await page.locator('.settings-navigation select').selectOption('grok_bot');
  else await page.getByRole('navigation', { name: 'Settings', exact: true }).getByRole('button', { name: 'Grok Bot' }).click();
  await expect(page.getByRole('heading', { name: 'Grok Bot' })).toBeVisible();
  await page.getByRole('button', { name: 'Set up Grok Bot' }).click();
  await expect(page.getByText('Redirect URI: https://www.cursor.com/agents/mcp/oauth/callback')).toBeVisible();
  await expect(page.getByText('Redirect URI: http://localhost:8787/callback')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Client secret' })).toBeVisible();
  await expect(page.getByText('grok-bot-secret', { exact: true })).toHaveCount(0);
});
