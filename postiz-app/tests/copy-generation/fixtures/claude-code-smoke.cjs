// Optional real Claude Code OAuth interoperability check (no Anthropic or social credentials).
const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { resolve, join } = require('node:path');
const { promisify } = require('node:util');
const realDelivery = Boolean(process.env.EP_LOCAL_TEST_DB || process.env.EP_LOCAL_TEST_REDIS || process.env.EP_LOCAL_TEST_TEMPORAL);
if (realDelivery && !(
  /^postgresql:\/\/isolated:[^@]+@127\.0\.0\.1:\d+\/isolated$/.test(process.env.EP_LOCAL_TEST_DB || '') &&
  /^redis:\/\/127\.0\.0\.1:\d+$/.test(process.env.EP_LOCAL_TEST_REDIS || '') &&
  /^127\.0\.0\.1:\d+$/.test(process.env.EP_LOCAL_TEST_TEMPORAL || '') &&
  process.env.EP_TEST_PRISMA
)) throw new Error('Full delivery mode requires explicitly isolated loopback services and a generated test client');

const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (name, ...args) {
  if (name === 'bcrypt') return {};
  if (realDelivery && name === '@prisma/client') return originalLoad.call(this, process.env.EP_TEST_PRISMA, ...args);
  if (name === '@gitroom/nestjs-libraries/chat/mastra.service') return { MastraService: class MastraService {} };
  return originalLoad.call(this, name, ...args);
};
Object.assign(process.env, { REDIS_URL: realDelivery ? process.env.EP_LOCAL_TEST_REDIS : '', DATABASE_URL: '', BILLING_ENABLED: 'false',
  TS_NODE_PROJECT: 'tsconfig.base.json', TS_NODE_COMPILER_OPTIONS: '{"module":"commonjs"}' });
require('ts-node/register/transpile-only');
require('tsconfig-paths/register');
const express = require('express');
const { OAuthService, CLAUDE_REDIRECT_URI, CLAUDE_CALLBACK_PORT } = require('../../../libraries/nestjs-libraries/src/database/prisma/oauth/oauth.service.ts');
const { OAuthAuthorizedController, OAuthController } = require('../../../apps/backend/src/api/routes/oauth.controller.ts');
const { startMcp } = require('../../../libraries/nestjs-libraries/src/chat/start.mcp.ts');

async function main() {
  const bin = process.env.EP_CLAUDE_BIN;
  if (!bin) throw new Error('Set EP_CLAUDE_BIN to an installed Claude Code executable');
  const scratch = await mkdtemp(join(tmpdir(), 'ep-claude-smoke-'));
  const env = { HOME: scratch, CLAUDE_CONFIG_DIR: scratch, PATH: process.env.PATH,
    DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
  const run = (args, extra = {}) => promisify(execFile)(resolve(bin), args,
    { cwd: scratch, env: { ...env, ...extra }, timeout: 20000 });
  const app = express();
  app.use(express.json(), express.urlencoded({ extended: false }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((done) => server.once('listening', done));
  const base = 'http://127.0.0.1:' + server.address().port;
  process.env.NEXT_PUBLIC_BACKEND_URL = base;
  process.env.FRONTEND_URL = base;
  process.env.JWT_SECRET = 'isolated-fixture';
  const sandbox = realDelivery ? await require('./claude-code-delivery.cjs').createSandbox(app, base) : null;
  const org = sandbox?.org || { id: 'fixture-workspace' };
  const user = sandbox?.user || { id: 'fixture-user', activated: true, organizations: [{ organizationId: org.id, disabled: false }] };
  let client, grant, accessToken, calls = 0;
  const suppressCredentials = (e) => e?.getResponse?.()?.error || e?.getStatus?.() || 'fixture error';
  const service = sandbox?.service || new OAuthService({
    createApp: async (organizationId, data) => (client = { ...data, id: 'fixture-app', organizationId }),
    getAppByClientId: async (id) => id === client.clientId ? client : null,
    createAuthorization: async (data) => { grant = { ...data, id: 'fixture-grant', user, oauthApp: client, organization: org }; },
    findByCode: async (code) => code === grant?.authorizationCode ? grant : null,
    exchangeCodeForToken: async (_, __, accessToken, tokenExpiresAt) => {
      grant = { ...grant, accessToken, tokenExpiresAt, authorizationCode: null };
      return { count: 1 };
    },
    findByAccessToken: async (token) => token === grant?.accessToken ? grant : null,
  });
  const credentials = await service.createClaudeCredential(org.id, false);
  const browser = new OAuthAuthorizedController(service);
  const tokenRoute = new OAuthController(service);
  const auth = require('@gitroom/helpers/auth/auth.service').AuthService;
  const browserSession = auth.signJWT({ id: user.id });
  if (sandbox) {
    for (const method of ['get', 'post']) app[method]('/oauth/claude-review/:id', async (req, res) => {
      let identity;
      try { identity = auth.verifyJWT(req.headers.auth || ''); } catch { return res.sendStatus(401); }
      try {
        const viewer = { id: identity.id };
        const out = method === 'get'
          ? await browser.readReview(req.params.id, viewer, org)
          : await browser.approveReview(req.params.id, req.headers.origin, viewer, org);
        return res.json(out);
      } catch (error) { return res.sendStatus(error.getStatus?.() || 500); }
    });
  }
  let authFailure, tokenFailure;
  app.get('/oauth/authorize', async (request, response) => {
    try {
      const { redirect } = await browser.approveOrDeny({ ...request.query, action: 'approve' }, user, org);
      assert.equal(redirect.split('?')[0], CLAUDE_REDIRECT_URI);
      response.redirect(302, redirect);
    } catch (error) {
      authFailure = { reason: suppressCredentials(error), scope: request.query.scope,
        hasResource: Boolean(request.query.resource), redirect: request.query.redirect_uri };
      response.sendStatus(400);
    }
  });
  app.post('/oauth/token', async (request, response) => {
    try {
      const token = await tokenRoute.token(request.body);
      accessToken = token.access_token;
      response.json(token);
    } catch (error) {
      tokenFailure = { reason: suppressCredentials(error), hasResource: Boolean(request.body.resource),
        hasSecret: Boolean(request.body.client_secret) };
      response.status(400).json({ error: 'invalid_request' });
    }
  });
  app.use('/mcp-oauth', (req, _, next) => {
    if (req.headers.authorization && req.body?.method === 'initialize') calls++;
    next();
  });
  await startMcp({
    get: (provider) => {
      if (provider.name === 'MastraService') return { mastra: async () => ({ getAgent: () => ({ listTools: async () => ({}) }) }) };
      return sandbox ? sandbox.resolveService(provider.name) : provider.name === 'OAuthService' ? service : {};
    },
    use: app.use.bind(app),
  });
  try {
    await run(['mcp', 'add', '--transport', 'http', '--scope', 'user', '--client-id', credentials.clientId,
      '--client-secret', '--callback-port', String(CLAUDE_CALLBACK_PORT), 'everywhereposter', base + '/mcp-oauth'],
      { MCP_CLIENT_SECRET: credentials.clientSecret });
    const quote = (s) => "'" + s.replace(/'/g, "'\\''") + "'";
    const login = spawn('script', ['-qefc', quote(resolve(bin)) + ' mcp login everywhereposter --no-browser', '/dev/null'],
      { cwd: scratch, env, stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000 });
    const exited = new Promise((resolve, reject) => {
      login.on('error', reject);
      login.on('close', (code) => resolve(code));
    });
    let transcript = '';
    let handled;
    const collect = (chunk) => {
      transcript += chunk.toString().replace(/\u001b\[[0-9;]*m/g, '');
      const url = transcript.match(/http:\/\/127\.0\.0\.1:\d+\/oauth\/authorize\?[A-Za-z0-9%&=+._~:/?-]+(?=[\x1b\r\n])/);
      if (url && !handled) {
        handled = (async () => {
          const response = await fetch(url[0].trim(), { redirect: 'manual' });
          assert.equal(response.status, 302, JSON.stringify(authFailure));
          login.stdin.write(response.headers.get('location') + '\n');
        })().catch((error) => { login.kill(); return error; });
      }
    };
    login.stdout.on('data', collect);
    login.stderr.on('data', collect);
    const code = await exited;
    const callbackError = await handled;
    if (callbackError) throw callbackError;
    assert.equal(code, 0, JSON.stringify(tokenFailure) || transcript.replace(/https?:\/\/[^\s]+/g, '[URL]').replace(/p(?:cc|cs|os|or)_[A-Za-z0-9_-]+/g, '[credential]'));
    const { stdout } = await run(['mcp', 'list']);
    assert.match(stdout, /everywhereposter[^\n]+Connected/);
    assert.ok(calls > 0, 'Claude Code must initialize with the OAuth access token');
    assert.equal((sandbox ? await service.getOrgByOAuthToken(accessToken, base + '/mcp-oauth') : grant).scope, 'accounts:read posts:write');
    const rpc = async (method, params, session) => {
      const result = await fetch(base + '/mcp-oauth', { method: 'POST', headers: {
        authorization: 'Bearer ' + accessToken, accept: 'application/json, text/event-stream',
        'content-type': 'application/json', ...(session ? { 'mcp-session-id': session } : {}),
      }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      assert.equal(result.status, 200);
      return { session: result.headers.get('mcp-session-id'), body: await result.json() };
    };
    const { session } = await rpc('initialize', {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'smoke', version: '1' },
    });
    const { body } = await rpc('tools/list', {}, session);
    const tools = body.result.tools.map(({ name }) => name);
    for (const name of ['list_connected_accounts', 'list_recent_media', 'prepare_post', 'publish_post']) {
      assert.ok(tools.includes(name), name);
    }
    assert.ok(!tools.some((name) => /ingest_chatgpt_file|agent|generate/.test(name)));
    console.log('Claude Code OAuth discovery, PKCE/code exchange, HTTP initialize and scoped tool discovery passed.');
    if (sandbox) {
      const call = async (name, args) => (await rpc('tools/call', { name, arguments: args }, session)).body.result;
      const payload = (result) => {
        assert.ok(!result.isError, JSON.stringify(result));
        return result.structuredContent || JSON.parse(result.content[0].text);
      };
      const accountIds = payload(await call('list_connected_accounts', {})).accounts.map((account) => account.id).sort();
      assert.deepEqual(accountIds, sandbox.accounts.map((account) => account.id).sort());
      const listedMedia = payload(await call('list_recent_media', { page: 1 }));
      assert.deepEqual(listedMedia.items, [{ id: sandbox.asset.id, name: 'Fixture video.mp4', type: 'video' }]);
      const submit = async (type, date, accounts, mediaIds = []) => {
        const posts = accounts.map((account) => ({
          integrationId: account.id, content: 'Test caption for ' + account.name, mediaIds, settings: {},
        }));
        const prepared = payload(await call('prepare_post', { type, date, posts }));
        const args = { confirmationId: prepared.confirmationId, preview: prepared.preview, confirmed: true };
        const reviewId = new URL(prepared.approvalUrl).hash.slice(1);
        const url = base + '/oauth/claude-review/' + reviewId;
        assert.equal((await fetch(url, { method: 'POST', headers: { auth: accessToken, origin: base } })).status, 401);
        const sessionHeaders = { auth: browserSession };
        const review = await fetch(url, { headers: sessionHeaders });
        assert.equal(review.status, 200);
        assert.deepEqual((await review.json()).preview.posts, posts);
        assert.equal((await fetch(url, { method: 'POST', headers: { ...sessionHeaders, origin: 'https://wrong.example' } })).status, 403);
        const savedLogger = console.error;
        try {
          console.error = (...fields) => {
            if (fields[0] !== 'Tool execution failed') savedLogger(...fields);
          };
          assert.equal((await call('publish_post', args)).isError, true);
        } finally {
          console.error = savedLogger;
        }
        const approved = await fetch(url, { method: 'POST', headers: { ...sessionHeaders, origin: base } });
        assert.equal(approved.status, 200);
        const result = payload(await call('publish_post', args));
        assert.equal(result.status, type === 'schedule' ? 'scheduled' : 'queued');
        assert.deepEqual(payload(await call('publish_post', args)), result);
        for (const { postId } of result.posts) {
          const workflowId = 'post_' + postId;
          const handle = sandbox.client.workflow.getHandle(workflowId);
          if (type === 'schedule') {
            const current = await sandbox.prisma.post.findUniqueOrThrow({ where: { id: postId } });
            assert.equal(current.state, 'QUEUE');
            assert.equal(current.publishDate.toISOString(), date);
          }
          let complete = false;
          const deadline = Date.now() + 25000;
          while (!complete && Date.now() < deadline) {
            try { complete = (await handle.describe()).status.name === 'COMPLETED'; } catch {}
            if (!complete) await new Promise((done) => setTimeout(done, 250));
          }
          assert.ok(complete, 'The persisted publishing workflow did not complete in time');
          const published = await sandbox.prisma.post.findUniqueOrThrow({ where: { id: postId } });
          assert.equal(published.state, 'PUBLISHED', JSON.stringify({ content: published.content, error: published.error }));
          const receipt = sandbox.received.find(({ id }) => id === published.releaseId);
          assert.ok(receipt, 'The provider acknowledged the post with an ID stored in PostgreSQL');
          assert.equal(receipt.body.commentary, published.content);
          if (type === 'schedule') assert.ok(receipt.at >= Date.parse(date), 'Scheduled post dispatched before the approved time');
        }
        return result;
      };
      await submit('now', new Date().toISOString(), sandbox.accounts);
      assert.equal(sandbox.received.length, 2);
      await submit('schedule', new Date(Date.now() + 6500).toISOString(), sandbox.accounts.slice(0, 1), [sandbox.asset.id]);
      assert.equal(sandbox.received.length, 3);
      assert.equal(sandbox.upload.bytes, sandbox.asset.fileSize);
      assert.equal(sandbox.upload.finalized, 1);
      assert.equal(sandbox.received[2].body.content.media.id, sandbox.upload.providerId);
      assert.equal(await sandbox.prisma.post.count({ where: { organizationId: org.id } }), 3);
      console.log('Two immediate posts and one scheduled video reached the isolated provider exactly once; all three delivery IDs persisted.');
    }
  } finally {
    await sandbox?.close();
    await new Promise((done) => server.close(done));
    await rm(scratch, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error instanceof assert.AssertionError ? error.message : (realDelivery ? error.message : 'Claude Code smoke failed')); process.exit(1); });
