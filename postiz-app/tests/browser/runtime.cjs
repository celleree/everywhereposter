const http = require('node:http');
const { createHash } = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const frontendPort = Number(process.env.BROWSER_FRONTEND_PORT || 4217);
const apiPort = Number(process.env.BROWSER_API_PORT || 4218);
if (![frontendPort, apiPort].every(port => Number.isInteger(port) && port > 1024 && port < 65536) || frontendPort === apiPort) throw new Error('Invalid owned fixture ports');
const origin = `http://127.0.0.1:${frontendPort}`;
if (['EP_FACEBOOK_BROWSER', 'EP_DISCOVERY_BROWSER', 'EP_VIDEO_EDITOR_BROWSER', 'EP_COOKED_BROWSER', 'EP_WALLET_BROWSER', 'EP_STUDIO_BROWSER', 'EP_TUTORIAL_BROWSER', 'EP_TUTORIAL_BILLING_BROWSER', 'EP_CLAUDE_BROWSER'].filter(key => process.env[key] === '1').length > 1) throw new Error('Select only one isolated browser fixture mode per process');
const claudeMode = process.env.EP_CLAUDE_BROWSER === '1';
const walletMode = process.env.EP_WALLET_BROWSER === '1';
const tutorialBillingMode = process.env.EP_TUTORIAL_BILLING_BROWSER === '1';
const facebook = process.env.EP_FACEBOOK_BROWSER === '1' ? require('./facebook-runtime.cjs')() : undefined;
const branding = path.join(root, 'apps/frontend/public/branding');
const brandingSource = path.resolve(root, '../site/branding');
// Refuse accidental execution inside a checkout carrying live environment files.
for (const dir of [root, path.dirname(root), path.join(root, 'apps/frontend')]) {
  for (const name of fs.readdirSync(dir)) {
    if (/^\.env($|\.)/.test(name) && !['.env.example', '.env.sample'].includes(name)) {
      throw new Error('Isolated browser runtime refuses environment files: ' + dir);
    }
  }
}
const discovery = process.env.EP_DISCOVERY_BROWSER === '1' ? require('./discovery-runtime.cjs')() : undefined;
const videoEditor = process.env.EP_VIDEO_EDITOR_BROWSER === '1' || process.env.EP_COOKED_BROWSER === '1' ? require('./video-editor-runtime.cjs')({ cooked: process.env.EP_COOKED_BROWSER === '1' }) : undefined;
const studio = process.env.EP_STUDIO_BROWSER === '1' ? require('./studio-browser-runtime.cjs')() : undefined;
const token = studio?.token || videoEditor?.token || 'synthetic-playwright-session';
const user = { id: studio?.user.id || 'synthetic-user', orgId: studio?.user.orgId || 'synthetic-org', email: 'fixture@example.test', name: 'Synthetic Creator', role: 'ADMIN', tier: tutorialBillingMode ? 'FREE' : walletMode ? 'LAUNCH_V1' : 'STANDARD', publicApi: '', totalChannels: 0, admin: false, allowTrial: false, isTrailing: false, impersonate: false, streakSince: null };
const posts = Array.from({ length: 18 }, (_, index) => ({ id: `synthetic-post-${index}`, group: `synthetic-group-${index}`, state: 'QUEUE', content: `Synthetic scheduled post ${index + 1}: a long caption for responsive scrolling and reachability checks.`, publishDate: '2035-01-01T18:00:00.000Z', tags: [], intervalInDays: null, integration: { id: 'synthetic-channel', name: 'Synthetic channel', providerIdentifier: 'x', picture: '/icons/platforms/x.png' } }));
const values = {
  '/user/self': user,
  '/user/organizations': [{ id: 'synthetic-org', name: 'Synthetic workspace' }],
  '/integrations/list': { integrations: [] },
  '/integrations': [],
  '/announcements': [],
  '/notifications': { total: 0 },
  '/notifications/list': { notifications: [], total: 0 },
  '/media': { pages: 0, results: [] },
  '/media/cooked/status': { enabled: false },
  '/media/post-attached': { pages: 0, results: [] },
  '/posts/list': { posts, total: posts.length, page: 0, limit: 100, hasMore: false },
  '/posts': { posts },
  '/tags': [],
  '/customers': [],
  '/settings': {},
  '/settings/shortlink': { shortlink: 'ASK' },
  '/signatures/default': {},
  '/third-party': [],
  '/media/video-options': [],
  '/posts/tags': [],
  '/sets': [],
  '/posts/find-slot': { date: '2035-01-01T18:00:00.000Z' },
  '/billing/check': {},
  '/auth/can-register': { register: false },
};
if (walletMode) Object.assign(values, {
  '/user/subscription/tiers': {}, '/user/subscription': { subscription: null },
  '/billing/ai-wallet/offers': [{ id: 'usd_5', amountCents: 500 }, { id: 'usd_10', amountCents: 1000 },
    { id: 'usd_25', amountCents: 2500 }],
  '/billing/ai-wallet': { organizationId: user.orgId, currency: 'usd', status: 'ACTIVE',
    balanceNanos: '1230000000', heldNanos: '5000000', availableNanos: '1225000000',
    operations: [{ id: 'pending', provider: 'openai', model: 'synthetic-model', state: 'UNKNOWN',
      ceilingNanos: '5000000', chargedNanos: null, createdAt: '2035-01-01T00:00:00Z' },
      { id: 'settled', provider: 'openai', model: 'synthetic-model', state: 'SETTLED',
      ceilingNanos: '10000', chargedNanos: '1', createdAt: '2035-01-01T00:00:00Z' }],
    entries: [{ id: 'usage', kind: 'USAGE', amountNanos: '1', createdAt: '2035-01-01T00:00:00Z' }] },
});
let frontend;
let ready = false;
let stopping = false;
let createdBranding = false;
// Passive completion evidence only: finish means data handed to the OS, not browser receipt.
const responseDiagnosticLimit = 512;
let responseDiagnosticSequence = 0, responseRequestSequence = 0, responseDiagnosticDropped = 0;
function responseDiagnostic(value) {
  try {
    const seq = ++responseDiagnosticSequence;
    if (seq <= responseDiagnosticLimit) console.log('BROWSER_API_COMPLETION ' + JSON.stringify({ at: new Date().toISOString(), seq, ...value }));
    else if (++responseDiagnosticDropped === 1) console.log('BROWSER_API_COMPLETION ' + JSON.stringify({ type: 'truncated', dropped: responseDiagnosticDropped }));
  } catch { /* Diagnostics must not change fixture responses. */ }
}
process.once('exit', () => {
  try { if (responseDiagnosticDropped) console.log('BROWSER_API_COMPLETION ' + JSON.stringify({ type: 'truncated', dropped: responseDiagnosticDropped })); } catch { /* Passive reporting. */ }
});
function observeResponseCompletion(req, res, url) {
  try {
    const pathname = url.pathname.replace(/^\/backend-api(?=\/)/, '');
    const routeFamily = /^\/posts\/[^/]+\/facebook-published$/.test(pathname) ? 'facebook-published' : /^\/posts\/group\/[^/]+$/.test(pathname) ? 'post-group' : null;
    if (req.method !== 'GET' || !routeFamily) return;
    const requestSeq = ++responseRequestSequence;
    const pathHash = createHash('sha256').update(pathname).digest('hex');
    const started = process.hrtime.bigint();
    const record = type => {
      try { responseDiagnostic({ type, requestSeq, routeFamily, pathHash, elapsedMs: Number(process.hrtime.bigint() - started) / 1e6, status: type === 'ingress' ? null : res.statusCode, writableEnded: res.writableEnded, writableFinished: res.writableFinished }); } catch { /* Passive reporting. */ }
    };
    res.once('finish', () => record('finish'));
    res.once('close', () => record('close'));
    record('ingress');
  } catch { /* Diagnostics must not change fixture routing. */ }
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${apiPort}`);
  observeResponseCompletion(req, res, url);
  if (studio && await studio.handle(req, res, url)) return;
  if (discovery && await discovery.handle(req, res, url, token)) return;
  if (videoEditor && await videoEditor.handle(req, res, url, token)) return;
  if (facebook) {
    try { if (await facebook.handle(req, res, url, token)) return; }
    catch (error) { res.writeHead(error.getStatus?.() || 500, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ message: error.getStatus ? error.message : 'Fixture adapter failure' })); }
  }
  if (req.method !== 'GET') { res.writeHead(405); return res.end('Fixture mutations are disabled'); }
  if (url.pathname === '/__ready') { res.writeHead(ready ? 200 : 503); return res.end('synthetic fixture readiness'); }
  const auth = req.headers.auth || /(?:^|;\s*)auth=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  if (url.pathname !== '/auth/can-register' && auth !== token) { res.writeHead(401); return res.end('{}'); }
  if (!Object.hasOwn(values, url.pathname)) { console.log('UNHANDLED_FIXTURE_GET ' + url.pathname); res.writeHead(404); return res.end('{}'); }
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(values[url.pathname]));
});
// Reserve the frontend port before starting or sending synthetic cookies.
const reservation = net.createServer();
reservation.once('error', error => { console.error('Frontend port unavailable: ' + error.code); process.exitCode = 1; });
server.once('error', error => { reservation.close(); console.error('Fixture API port unavailable: ' + error.code); process.exitCode = 1; });
reservation.listen(frontendPort, '127.0.0.1', () => {
  if (stopping) { reservation.close(); return; }
  server.listen(apiPort, '127.0.0.1', () => reservation.close(startFrontend));
});
function startFrontend() {
  if (stopping) { server.close(); return; }
  if (!fs.existsSync(branding)) fs.symlinkSync(brandingSource, branding, 'dir');
  // Recover only our exact link after an interrupted prior run in this owned worktree.
  createdBranding = fs.lstatSync(branding).isSymbolicLink() && fs.readlinkSync(branding) === brandingSource;
  // No .env loader, real API credentials, DB URL, workers, or migrations.
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME,
    BROWSER_FRONTEND_PORT: String(frontendPort), BROWSER_API_PORT: String(apiPort),
    NODE_ENV: 'development', NEXT_TELEMETRY_DISABLED: '1',
    ...(claudeMode ? { IS_GENERAL: 'true' } : {}),
    ...(walletMode ? { BILLING_ENABLED: 'true', STRIPE_SECRET_KEY: 'sk_test_synthetic_fixture_not_a_credential' } : {}),
    ...(tutorialBillingMode ? { BILLING_ENABLED: 'true', IS_GENERAL: 'true', STRIPE_PUBLISHABLE_KEY: 'pk_test_synthetic_fixture_not_a_credential' } : {}),
    FRONTEND_URL: origin, MAIN_URL: origin, NOT_SECURED: 'true',
    BACKEND_INTERNAL_URL: `http://127.0.0.1:${apiPort}`, NEXT_PUBLIC_BACKEND_URL: '/backend-api',
    DISABLE_REGISTRATION: 'true', STORAGE_PROVIDER: 'local',
    NEXT_PUBLIC_GUIDED_COMPOSER_SHELL: 'true',
    UPLOAD_DIRECTORY: studio ? process.env.UPLOAD_DIRECTORY : undefined,
    NEXT_FONT_GOOGLE_MOCKED_RESPONSES: path.join(__dirname, 'fonts.cjs'),
    NODE_OPTIONS: '--require=' + path.join(__dirname, 'network-guard.cjs'),
  };
  frontend = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'dev', '--webpack', '--hostname', '127.0.0.1', '--port', String(frontendPort)], { cwd: path.join(root, 'apps/frontend'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let startup = '';
  let warming = false;
  frontend.stdout.on('data', data => {
    process.stdout.write(data);
    startup = (startup + data.toString()).slice(-8192);
    // Wait for Next to confirm its own listener before any authenticated warm-up.
    if (!warming && /Ready in/.test(startup)) {
      warming = true;
      warmRoutes().catch(error => { console.error(error.message); stop(); process.exitCode = 1; });
    }
  });
  frontend.stderr.on('data', data => process.stderr.write(data));
  frontend.on('exit', code => { stopping = true; cleanupEditor(); cleanupBranding(); server.close(); process.exitCode = process.exitCode || code || 0; });
}
async function warmRoutes() {
  await studio?.ready;
  const deadline = Date.now() + 330_000;
  for (const route of (claudeMode ? ['/oauth/approve-post', '/settings'] : process.env.EP_TUTORIAL_BROWSER === '1' || tutorialBillingMode ? ['/auth/login', '/launches'] : process.env.EP_TRANSFER_BROWSER === '1' ? ['/auth/login', '/create'] : walletMode ? ['/auth/login', '/billing'] : discovery ? ['/auth/login', '/analytics'] : videoEditor || studio ? ['/auth/login', '/video-editor', '/create'] : ['/auth/login', '/media', '/launches', '/create', '/settings', '/video-editor'])) {
    let loaded = false;
    while (!stopping && !loaded && Date.now() < deadline) {
      try {
        loaded = await new Promise((resolve, reject) => {
          const req = http.get(origin + route, { headers: route === '/auth/login' ? {} : { cookie: `auth=${token}` } }, response => {
            response.resume();
            response.on('end', () => resolve(response.statusCode === 200));
          });
          req.setTimeout(120_000, () => req.destroy(new Error('Route warm-up timeout')));
          req.on('error', reject);
        });
      } catch { /* Frontend may still be starting. */ }
      if (!loaded) await new Promise(resolve => setTimeout(resolve, 500));
    }
    if (stopping) return;
    if (!loaded) throw new Error('Isolated frontend did not become ready: ' + route);
  }
  ready = true;
  console.log('ISOLATED_FRONTEND_READY ' + origin);
}
function cleanupBranding() {
  if (createdBranding && fs.existsSync(branding) && fs.lstatSync(branding).isSymbolicLink() && fs.readlinkSync(branding) === brandingSource) {
    fs.unlinkSync(branding); createdBranding = false;
  }
}
let editorCleaned = false;
function cleanupEditor() { studio?.cleanup(); if (videoEditor && !editorCleaned) { try { videoEditor.cleanup(); editorCleaned = true; } catch (error) { console.error(error.message); } } }
function stop() { cleanupEditor(); stopping = true; ready = false; if (reservation.listening) reservation.close(); frontend?.kill('SIGTERM'); cleanupBranding(); server.close(); }
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
