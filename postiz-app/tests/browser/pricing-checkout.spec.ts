import { expect, openApp, test } from './fixtures';

// The real auth redirect, login form, SWR and Stripe CheckoutProvider run against
// local synthetic responses. Stop at Stripe.js initialization, before card entry.
test.skip(process.env.EP_WALLET_BROWSER !== '1', 'Requires the isolated billing-enabled app fixture');

test('a signed-out visitor returns to the selected annual plan and hands its session to Stripe', async ({ page, context }) => {
  const target = '/billing?plan=pro&period=yearly';
  await context.clearCookies();
  await page.route('**/backend-api/auth/login', route => route.fulfill({
    json: {}, headers: { auth: 'synthetic-playwright-session', reload: 'true' },
  }));
  await page.route('**/backend-api/user/self', async route => {
    const user = await (await route.fetch()).json();
    await route.fulfill({ json: { ...user, tier: 'FREE' } });
  });
  const requests: { billing: string; launchOffer: string; period: string }[] = [];
  await page.route('**/backend-api/billing/embedded', route => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: { client_secret: 'synthetic_pro_yearly_session' } });
  });
  await page.route('https://js.stripe.com/**', route => route.fulfill({
    contentType: 'application/javascript',
    body: `window.Stripe = function () {
      return {
        elements() {}, createToken() {}, createPaymentMethod() {}, confirmCardPayment() {},
        _registerWrapper() {}, registerAppInfo() {},
        initCheckout(options) {
          document.documentElement.dataset.syntheticCheckout = options.clientSecret;
          return { loadActions: () => new Promise(() => {}) };
        }
      };
    };`,
  }));

  await page.goto(target);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('returnUrl'))).toBe(target);
  await page.getByRole('link', { name: 'Login instead' }).click();
  await page.getByPlaceholder('Email Address', { exact: true }).fill('buyer@example.test');
  await page.getByPlaceholder('Password', { exact: true }).fill('synthetic-fixture-password');
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(url => url.pathname === '/billing' && url.search === '?plan=pro&period=yearly');
  await expect(page.locator('html')).toHaveAttribute('data-synthetic-checkout', 'synthetic_pro_yearly_session', { timeout: 60000 });
  await expect(page.getByRole('button', { name: /Pro.*460/ })).toHaveAttribute('aria-pressed', 'true');
  expect(requests.length).toBeGreaterThan(0);
  for (const request of requests) {
    expect(request).toMatchObject({ billing: 'LAUNCH_V1', launchOffer: 'LAUNCH_PRO', period: 'YEARLY' });
  }
});

test('an existing subscriber opening a pricing link stays in account billing', async ({ page }) => {
  const checkouts: string[] = [];
  await page.route('**/backend-api/billing/embedded', route => {
    checkouts.push(route.request().method());
    return route.fulfill({ status: 409, json: {} });
  });
  await openApp(page, '/billing?plan=ultimate&period=yearly');
  await expect(page.getByRole('region', { name: 'Prepaid AI balance' })).toBeVisible();
  expect(checkouts).toEqual([]);
});
