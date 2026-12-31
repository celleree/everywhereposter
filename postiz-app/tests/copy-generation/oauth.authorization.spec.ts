// Password hashing is outside this OAuth credential boundary. Keep AES/PKCE real.
jest.mock('bcrypt', () => ({ hashSync: jest.fn(), compareSync: jest.fn() }));
import { createHash } from 'crypto';
import { OAuthService, getMcpResource, CLAUDE_REDIRECT_URI, CLAUDE_CONNECTOR_REDIRECT_URI, GROK_WEB_REDIRECT_URI, GROK_DESKTOP_REDIRECT_URI } from '@gitroom/nestjs-libraries/database/prisma/oauth/oauth.service';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { createOAuthMiddleware } from '@gitroom/nestjs-libraries/chat/oauth-middleware';
import { runWithContext } from '@gitroom/nestjs-libraries/chat/async.storage';
import { HEADERS_METADATA } from '@nestjs/common/constants';
import { OAuthController } from '../../apps/backend/src/api/routes/oauth.controller';
import { OAuthAppController } from '../../apps/backend/src/api/routes/oauth-app.controller';
import { PublicAuthMiddleware } from '../../apps/backend/src/services/auth/public.auth.middleware';

jest.mock('@mastra/mcp', () => ({ MCPServer: jest.fn().mockImplementation(() => ({ startHTTP: jest.fn() })) }));
jest.mock('@mastra/core/tools', () => ({ createTool: (definition: unknown) => definition }));
jest.mock('@gitroom/nestjs-libraries/chat/mastra.service', () => ({ MastraService: class MastraService {} }));
import { MCPServer } from '@mastra/mcp';
import { startMcp } from '@gitroom/nestjs-libraries/chat/start.mcp';
import { createListConnectedAccountsTool } from '@gitroom/nestjs-libraries/chat/tools/list.connected.accounts.tool';

const verifier = 'a'.repeat(43);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const request = () => ({
  client_id: 'client', response_type: 'code', redirect_uri: 'https://client.test/callback',
  resource: getMcpResource(), scope: 'accounts:read', code_challenge: challenge,
  code_challenge_method: 'S256',
});
const exchange = () => ({ ...request(), code: 'code', client_secret: 'secret',
  grant_type: 'authorization_code', code_verifier: verifier });
const grant = () => ({
  id: 'grant', oauthAppId: 'app', organizationId: 'org', revokedAt: null,
  scope: 'accounts:read', resource: getMcpResource(), redirectUri: request().redirect_uri,
  codeChallenge: challenge, codeExpiresAt: new Date(Date.now() + 60000),
  tokenExpiresAt: new Date(Date.now() + 60000), oauthApp: { deletedAt: null },
  user: { activated: true, organizations: [{ organizationId: 'org', disabled: false }] },
});

describe.each(['false', 'true'])('Claude credentials with BILLING_ENABLED=%s', billing => {
  const original = process.env.BILLING_ENABLED;
  beforeEach(() => { process.env.BILLING_ENABLED = billing; });
  afterEach(() => {
    if (original === undefined) delete process.env.BILLING_ENABLED;
    else process.env.BILLING_ENABLED = original;
  });

  it.each(['USER', 'missing', 'disabled'])('denies %s before accessing credentials', async role => {
    const service = { getClaudeApp: jest.fn(), createClaudeCredential: jest.fn() };
    const controller = new OAuthAppController(service as any);
    const users = role === 'missing' ? [] : [{ role: role === 'disabled' ? 'ADMIN' : role, disabled: role === 'disabled' }];
    const org = { id: 'workspace', users } as any;
    for (const action of ['getClaudeApp', 'createClaudeApp', 'replaceClaudeApp'] as const) {
      await expect(controller[action](org, org.id)).rejects.toMatchObject({ status: 403 });
    }
    expect(service.getClaudeApp).not.toHaveBeenCalled();
    expect(service.createClaudeCredential).not.toHaveBeenCalled();
  });

  it.each(['ADMIN', 'SUPERADMIN'])('allows %s to manage the selected workspace', async role => {
    const service = { getClaudeApp: jest.fn(), createClaudeCredential: jest.fn() };
    const controller = new OAuthAppController(service as any);
    const org = { id: 'workspace', users: [{ role, disabled: false }] } as any;
    const switched = { ...org, id: 'other-workspace' };
    for (const action of ['getClaudeApp', 'createClaudeApp', 'replaceClaudeApp'] as const) {
      await expect(controller[action](switched, org.id)).rejects.toMatchObject({ status: 409 });
      await expect(controller[action](switched, undefined)).rejects.toMatchObject({ status: 409 });
    }
    expect(service.getClaudeApp).not.toHaveBeenCalled();
    expect(service.createClaudeCredential).not.toHaveBeenCalled();
    await controller.getClaudeApp(org, org.id);
    await controller.createClaudeApp(org, org.id);
    await controller.replaceClaudeApp(org, org.id);
    expect(service.getClaudeApp).toHaveBeenCalledWith('workspace');
    expect(service.createClaudeCredential.mock.calls).toEqual([['workspace', false], ['workspace', true]]);
  });
});

describe.each(['false', 'true'])('Hosted connector credentials with BILLING_ENABLED=%s', billing => {
  const original = process.env.BILLING_ENABLED;
  beforeEach(() => { process.env.BILLING_ENABLED = billing; });
  afterEach(() => {
    if (original === undefined) delete process.env.BILLING_ENABLED;
    else process.env.BILLING_ENABLED = original;
  });

  it.each(['USER', 'missing', 'disabled'])('denies %s before accessing Claude or Grok Bot credentials', async role => {
    const service = {
      getClaudeConnectorApp: jest.fn(), createClaudeConnectorCredential: jest.fn(),
      getGrokApp: jest.fn(), createGrokCredential: jest.fn(),
    };
    const controller = new OAuthAppController(service as any);
    const users = role === 'missing' ? [] : [{ role: role === 'disabled' ? 'ADMIN' : role, disabled: role === 'disabled' }];
    const org = { id: 'workspace', users } as any;
    for (const action of ['getClaudeConnectorApp', 'createClaudeConnectorApp', 'replaceClaudeConnectorApp',
      'getGrokApp', 'createGrokApp', 'replaceGrokApp'] as const) {
      await expect(controller[action](org, org.id)).rejects.toMatchObject({ status: 403 });
    }
    expect(service.getClaudeConnectorApp).not.toHaveBeenCalled();
    expect(service.createClaudeConnectorCredential).not.toHaveBeenCalled();
    expect(service.getGrokApp).not.toHaveBeenCalled();
    expect(service.createGrokCredential).not.toHaveBeenCalled();
  });
});

describe('OAuth accounts:read boundary', () => {
  let repository: any;
  let service: OAuthService;
  beforeEach(() => {
    process.env.JWT_SECRET = 'oauth-test-only-secret';
    process.env.NEXT_PUBLIC_BACKEND_URL = 'https://server.test/api';
    repository = {
      getAppByClientId: jest.fn().mockResolvedValue({ id: 'app', redirectUrl: request().redirect_uri,
        clientSecret: AuthService.fixedEncryption('secret') }),
      createAuthorization: jest.fn(), findByCode: jest.fn().mockResolvedValue(grant()),
      findByAccessToken: jest.fn().mockResolvedValue(grant()),
      exchangeCodeForToken: jest.fn().mockResolvedValue({ count: 1 }),
    };
    service = new OAuthService(repository);
  });
  const authenticate = (service: OAuthService) =>
    service.getOrgByOAuthToken('pos_token', getMcpResource(), 'accounts:read');

  it('creates a dedicated Claude client and never exposes its saved secret on read', async () => {
    repository.createApp = jest.fn(async (organizationId, options) => ({ ...options, organizationId }));
    const created = await service.createClaudeCredential('org', false);
    expect(created.clientId).toMatch(/^pcc_/);
    expect(created.clientSecret).toMatch(/^pcs_/);
    const stored = repository.createApp.mock.calls[0][1];
    expect(stored).toMatchObject({ redirectUrl: CLAUDE_REDIRECT_URI });
    expect(stored.clientSecret).not.toBe(created.clientSecret);
    repository.getAppByClientId.mockResolvedValue({ ...stored, organizationId: 'org' });
    await expect(service.getClaudeApp('org')).resolves.toEqual({ clientId: created.clientId, callbackPort: created.callbackPort });
    await expect(service.validateAuthorizationRequest({ ...request(), client_id: created.clientId, redirect_uri: CLAUDE_REDIRECT_URI })).resolves.toBeDefined();
    await expect(service.validateAuthorizationRequest({ ...request(), client_id: created.clientId, redirect_uri: CLAUDE_REDIRECT_URI + '?other=1' })).rejects.toThrow();
    await expect(service.createAuthorizationCode('app', 'user', 'another-org', { ...request(), client_id: created.clientId })).rejects.toThrow('Switch to the workspace');
    expect(repository.createAuthorization).not.toHaveBeenCalled();
  });
  it('creates dedicated Claude and Grok Bot clients with exact registered redirects', async () => {
    repository.createApp = jest.fn(async (organizationId, options) => ({ ...options, organizationId }));
    const claude = await service.createClaudeConnectorCredential('org', false);
    const grok = await service.createGrokCredential('org', false);
    expect(claude.clientId).toMatch(/^pcl_/);
    expect(grok.clientId).toMatch(/^pcg_/);
    expect(claude.clientId).not.toBe(grok.clientId);
    expect(repository.createApp.mock.calls.map((call) => call[1].redirectUrl)).toEqual([
      CLAUDE_CONNECTOR_REDIRECT_URI, GROK_WEB_REDIRECT_URI,
    ]);
    repository.getAppByClientId.mockResolvedValue({
      ...repository.createApp.mock.calls[0][1], organizationId: 'org',
    });
    await expect(service.validateAuthorizationRequest({
      ...request(), client_id: claude.clientId, redirect_uri: CLAUDE_CONNECTOR_REDIRECT_URI,
    })).resolves.toBeDefined();
    await expect(service.validateAuthorizationRequest({
      ...request(), client_id: claude.clientId, redirect_uri: CLAUDE_REDIRECT_URI,
    })).rejects.toThrow();
    await expect(service.validateAuthorizationRequest({
      ...request(), client_id: claude.clientId, redirect_uri: CLAUDE_CONNECTOR_REDIRECT_URI + '?other=1',
    })).rejects.toThrow();
    repository.getAppByClientId.mockResolvedValue({
      ...repository.createApp.mock.calls[1][1], organizationId: 'org',
    });
    await expect(service.validateAuthorizationRequest({
      ...request(), client_id: grok.clientId, redirect_uri: GROK_WEB_REDIRECT_URI,
    })).resolves.toBeDefined();
    await expect(service.validateAuthorizationRequest({
      ...request(), client_id: grok.clientId, redirect_uri: GROK_DESKTOP_REDIRECT_URI,
    })).resolves.toBeDefined();
    await expect(service.validateAuthorizationRequest({
      ...request(), client_id: grok.clientId, redirect_uri: 'https://attacker.test/callback',
    })).rejects.toThrow();
    await expect(service.validateAuthorizationRequest({
      ...request(), client_id: grok.clientId, redirect_uri: 'cursor://anysphere.cursor-mcp/oauth/callback',
    })).rejects.toThrow();
    const hostedRejects: [string, string, string][] = [
      [claude.clientId, repository.createApp.mock.calls[0][1].redirectUrl, 'https://claude.ai:444/api/mcp/auth_callback'],
      [claude.clientId, repository.createApp.mock.calls[0][1].redirectUrl, 'https://127.0.0.1/api/mcp/auth_callback'],
      [claude.clientId, repository.createApp.mock.calls[0][1].redirectUrl, CLAUDE_CONNECTOR_REDIRECT_URI + '/'],
      [claude.clientId, repository.createApp.mock.calls[0][1].redirectUrl, CLAUDE_CONNECTOR_REDIRECT_URI + '?other=1'],
      [grok.clientId, repository.createApp.mock.calls[1][1].redirectUrl, 'http://localhost:8788/callback'],
      [grok.clientId, repository.createApp.mock.calls[1][1].redirectUrl, 'http://127.0.0.1:8787/callback'],
      [grok.clientId, repository.createApp.mock.calls[1][1].redirectUrl, GROK_DESKTOP_REDIRECT_URI + '/'],
      [grok.clientId, repository.createApp.mock.calls[1][1].redirectUrl, GROK_WEB_REDIRECT_URI + '/'],
      [grok.clientId, repository.createApp.mock.calls[1][1].redirectUrl, GROK_DESKTOP_REDIRECT_URI + '?other=1'],
      [grok.clientId, repository.createApp.mock.calls[1][1].redirectUrl, GROK_WEB_REDIRECT_URI + '?other=1'],
    ];
    for (const [clientId, redirectUrl, redirect_uri] of hostedRejects) {
      repository.getAppByClientId.mockResolvedValue({
        id: 'app', clientId, redirectUrl, organizationId: 'org',
        clientSecret: AuthService.fixedEncryption('secret'),
      });
      await expect(service.validateAuthorizationRequest({
        ...request(), client_id: clientId, redirect_uri,
      })).rejects.toThrow();
      await expect(service.createAuthorizationCode('app', 'user', 'org', {
        ...request(), client_id: clientId, redirect_uri,
      })).rejects.toThrow();
    }
    await expect(service.createAuthorizationCode('app', 'user', 'another-org', {
      ...request(), client_id: claude.clientId,
    })).rejects.toThrow('Switch to the workspace');
    await expect(service.createAuthorizationCode('app', 'user', 'another-org', {
      ...request(), client_id: grok.clientId,
    })).rejects.toThrow('Switch to the workspace');
    expect(repository.createAuthorization).not.toHaveBeenCalled();
  });
  it('marks token responses as non-cacheable', () => {
    expect(Reflect.getMetadata(HEADERS_METADATA, OAuthController.prototype.token)).toEqual(
      expect.arrayContaining([
        { name: 'Cache-Control', value: 'no-store' },
        { name: 'Pragma', value: 'no-cache' },
      ])
    );
  });
  it('accepts the bound active grant and preserves the external API prefix', async () => {
    expect(getMcpResource()).toBe('https://server.test/api/mcp-oauth');
    await expect(authenticate(service)).resolves.toMatchObject({ organizationId: 'org' });
  });
  it.each([
    ['missing scope', { scope: null }], ['wrong audience', { resource: 'https://other.test' }],
    ['legacy expiration', { tokenExpiresAt: null }], ['expired', { tokenExpiresAt: new Date(0) }],
    ['revoked', { revokedAt: new Date() }], ['deleted client', { oauthApp: { deletedAt: new Date() } }],
    ['removed membership', { user: { activated: true, organizations: [] } }],
    ['disabled membership', { user: { activated: true, organizations: [{ organizationId: 'org', disabled: true }] } }],
    ['other organization', { user: { activated: true, organizations: [{ organizationId: 'other', disabled: false }] } }],
    ['inactive user', { user: { activated: false, organizations: [] } }],
  ])('rejects %s', async (_, change) => {
    repository.findByAccessToken.mockResolvedValue({ ...grant(), ...change });
    await expect(authenticate(service)).resolves.toBeNull();
  });
  it('requires explicit supported resource and scope at the call site', async () => {
    await expect(service.getOrgByOAuthToken('pos_token', 'https://server.test/api/public/v1', 'accounts:read')).resolves.toBeNull();
    await expect(service.getOrgByOAuthToken('pos_token', getMcpResource(), 'posts:write')).resolves.toBeNull();
    expect(repository.findByAccessToken).toHaveBeenCalledTimes(1);
  });
  it.each(['posts:write', 'accounts:read posts:write', 'posts:write accounts:read'])('preserves explicitly granted scopes %s', async (scope) => {
    await service.validateAuthorizationRequest({ ...request(), scope });
    repository.findByCode.mockResolvedValue({ ...grant(), scope });
    await expect(service.exchangeCodeForToken(exchange())).resolves.toMatchObject({ scope });
    repository.findByAccessToken.mockResolvedValue({ ...grant(), scope });
    await expect(service.getOrgByOAuthToken('pos_token', getMcpResource(), 'posts:write')).resolves.toMatchObject({ scope });
    if (scope === 'posts:write') await expect(authenticate(service)).resolves.toBeNull();
    await expect(service.getOrgByOAuthToken('pos_token', getMcpResource(), 'admin:write')).resolves.toBeNull();
  });
  it('validates authorization and persists the consent/PKCE binding', async () => {
    await service.validateAuthorizationRequest(request());
    await service.createAuthorizationCode('app', 'user', 'org', request());
    expect(repository.createAuthorization).toHaveBeenCalledWith(expect.objectContaining({
      scope: 'accounts:read', resource: getMcpResource(), redirectUri: request().redirect_uri, codeChallenge: challenge,
    }));
  });
  it.each([
    { scope: 'accounts:read admin:write' }, { scope: 'accounts:read accounts:read' }, { resource: 'https://other.test' },
    { redirect_uri: 'https://attacker.test' }, { code_challenge_method: 'plain' },
    { code_challenge: '' }, { response_type: 'token' },
  ])('rejects unsafe consent parameters %p', async (change) => {
    await expect(service.validateAuthorizationRequest({ ...request(), ...change })).rejects.toThrow();
  });
  it('exchanges a correct S256 verifier for a bounded token', async () => {
    await expect(service.exchangeCodeForToken(exchange())).resolves.toMatchObject({
      access_token: expect.stringMatching(/^pos_[A-Za-z0-9_-]{43}$/), expires_in: 3600, scope: 'accounts:read',
    });
  });
  it.each([
    { code_verifier: 'b'.repeat(43) }, { code_verifier: 'short' },
    { code_verifier: ' '.repeat(43) }, { resource: 'https://other.test' },
    { redirect_uri: 'https://attacker.test' },
  ])('rejects invalid redemption %p without consuming the code', async (change) => {
    await expect(service.exchangeCodeForToken({ ...exchange(), ...change })).rejects.toThrow();
    expect(repository.exchangeCodeForToken).not.toHaveBeenCalled();
  });
  it('rejects a losing conditional redemption', async () => {
    repository.exchangeCodeForToken.mockResolvedValue({ count: 0 });
    await expect(service.exchangeCodeForToken(exchange())).rejects.toThrow();
  });
  it('challenges missing/invalid OAuth even when the resource has an /api prefix', async () => {
    const validateToken = jest.fn().mockResolvedValue({ valid: false });
    const middleware = createOAuthMiddleware({ oauth: { resource: getMcpResource(), validateToken },
      mcpPath: new URL(getMcpResource()).pathname });
    for (const headers of [{}, { authorization: 'Bearer invalid' }]) {
      const response = { writeHead: jest.fn(), end: jest.fn() };
      expect(await middleware({ headers, method: 'POST' } as any, response as any, new URL(getMcpResource())))
        .toMatchObject({ proceed: false });
      expect(response.writeHead).toHaveBeenCalledWith(401, expect.objectContaining({
        'WWW-Authenticate': expect.stringContaining('https://server.test/.well-known/oauth-protected-resource/api/mcp-oauth'),
      }));
    }
    expect(validateToken).toHaveBeenCalledTimes(1);
  });
  it('isolates the OAuth transport from broad MCP tools and API keys', async () => {
    const handlers = new Map<string, Function>();
    const agent = { listTools: jest.fn().mockResolvedValue({ publish: {} }) };
    const apiKeys = { getOrgByApiKey: jest.fn().mockResolvedValue({ id: 'api-org' }) };
    const oauth = { getOrgByOAuthToken: jest.fn().mockResolvedValue({ id: 'grant', scope: 'accounts:read', organization: { id: 'org' } }) };
    await startMcp({
      get: (provider: any) => provider.name === 'MastraService'
        ? { mastra: async () => ({ getAgent: () => agent }) }
        : provider.name === 'OAuthService' ? oauth : apiKeys,
      use: (path: string, handler: Function) => handlers.set(path, handler),
    } as any);
    const factory = MCPServer as jest.Mock;
    expect(factory.mock.calls[0][0]).toMatchObject({ tools: { publish: {} }, agents: { postiz: agent } });
    expect(Object.keys(factory.mock.calls[1][0].tools)).toEqual(['list_connected_accounts']);
    expect(factory.mock.calls[1][0].tools.publish).toBeUndefined();
    const response = { status: jest.fn().mockReturnThis(), send: jest.fn(), setHeader: jest.fn() };
    const req = { path: '/', headers: { authorization: 'Bearer pos_token' }, rawHeaders: [], method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'initialize' } };
    await handlers.get('/mcp')!(req, response, jest.fn());
    expect(response.status).toHaveBeenCalledWith(401);
    expect(apiKeys.getOrgByApiKey).not.toHaveBeenCalled();
    await handlers.get('/mcp-oauth')!(req, response, jest.fn());
    expect(oauth.getOrgByOAuthToken).toHaveBeenCalledWith('pos_token', getMcpResource());
    expect(factory.mock.results[1].value.startHTTP).toHaveBeenCalledTimes(1);
    expect(factory.mock.results[0].value.startHTTP).not.toHaveBeenCalled();
  });
  it.each(['pcl_connector', 'pcg_grok'])('requires browser approval tools for hosted client %s', async (clientId) => {
    const handlers = new Map<string, Function>();
    const oauth = { getOrgByOAuthToken: jest.fn().mockResolvedValue({
      id: 'grant', userId: 'user', scope: 'posts:write', organization: { id: 'org' }, oauthApp: { clientId },
    }) };
    await startMcp({
      get: (provider: any) => provider.name === 'MastraService'
        ? { mastra: async () => ({ getAgent: () => ({ listTools: async () => ({ publish: {} }) }) }) }
        : provider.name === 'OAuthService' ? oauth : { getOrgByApiKey: jest.fn() },
      use: (path: string, handler: Function) => handlers.set(path, handler),
    } as any);
    const factory = MCPServer as jest.Mock;
    expect(factory.mock.calls[4][0].tools.list_recent_media).toBeDefined();
    expect(factory.mock.calls[4][0].tools.ingest_chatgpt_file).toBeUndefined();
    expect(factory.mock.calls[3][0].tools.ingest_chatgpt_file).toBeDefined();
    const req = { path: '/', headers: { authorization: 'Bearer pos_token' }, rawHeaders: [], method: 'POST',
      body: { jsonrpc: '2.0', id: 1, method: 'initialize' } };
    await handlers.get('/mcp-oauth')!(req, { status: jest.fn().mockReturnThis(), send: jest.fn(), setHeader: jest.fn() }, jest.fn());
    expect(oauth.getOrgByOAuthToken).toHaveBeenCalledWith('pos_token', getMcpResource());
    expect(factory.mock.results[4].value.startHTTP).toHaveBeenCalledTimes(1);
    expect(factory.mock.results[3].value.startHTTP).not.toHaveBeenCalled();
  });
  it('returns only the OAuth principal organization accounts with a secret-free status projection', async () => {
    const getIntegrationsList = jest.fn(async (organizationId: string) =>
      organizationId === 'org'
        ? [
            {
              id: 'integration-1', organizationId: 'org', providerIdentifier: 'linkedin',
              name: 'Example Company', profile: 'example-company', picture: 'https://img.test/profile.jpg',
              disabled: false, refreshNeeded: false, inBetweenSteps: false,
              token: 'provider-access-token', refreshToken: 'provider-refresh-token',
              additionalSettings: '{"apiKey":"private"}',
            },
            {
              id: 'integration-2', organizationId: 'org', providerIdentifier: 'facebook',
              name: 'Needs Login', profile: null, picture: null,
              disabled: true, refreshNeeded: true, inBetweenSteps: false,
              token: 'secret', refreshToken: 'secret',
            },
            {
              id: 'integration-3', organizationId: 'org', providerIdentifier: 'instagram',
              name: 'Setup Pending', profile: '@pending', picture: null,
              disabled: false, refreshNeeded: false, inBetweenSteps: true,
              token: 'secret', refreshToken: 'secret',
            },
            {
              id: 'integration-4', organizationId: 'org', providerIdentifier: 'youtube',
              name: 'Disabled', profile: null, picture: null,
              disabled: true, refreshNeeded: false, inBetweenSteps: false,
              token: 'secret', refreshToken: 'secret',
            },
          ]
        : [{ id: 'other-integration', organizationId, providerIdentifier: 'x' }]
    );
    const tool = createListConnectedAccountsTool({ getIntegrationsList } as any) as any;

    const result = await runWithContext(
      { requestId: 'pos_token', auth: { id: 'org' } },
      () => tool.execute({})
    );

    expect(getIntegrationsList).toHaveBeenCalledWith('org');
    expect(result).toEqual({
      accounts: [
        {
          id: 'integration-1', platform: 'linkedin', displayName: 'Example Company',
          profile: 'example-company', picture: 'https://img.test/profile.jpg', status: 'connected',
          usable: true, disabled: false, requiresReconnection: false, setupPending: false,
        },
        {
          id: 'integration-2', platform: 'facebook', displayName: 'Needs Login',
          profile: null, picture: null, status: 'reconnection_required',
          usable: false, disabled: true, requiresReconnection: true, setupPending: false,
        },
        {
          id: 'integration-3', platform: 'instagram', displayName: 'Setup Pending',
          profile: '@pending', picture: null, status: 'setup_pending',
          usable: false, disabled: false, requiresReconnection: false, setupPending: true,
        },
        {
          id: 'integration-4', platform: 'youtube', displayName: 'Disabled',
          profile: null, picture: null, status: 'disabled',
          usable: false, disabled: true, requiresReconnection: false, setupPending: false,
        },
      ],
    });
    expect(JSON.stringify(result)).not.toMatch(/token|refreshToken|apiKey|organizationId/);
    expect(JSON.stringify(result)).not.toContain('other-integration');
  });
  it('returns an empty account array and rejects tenant selectors in input', async () => {
    const getIntegrationsList = jest.fn().mockResolvedValue([]);
    const tool = createListConnectedAccountsTool({ getIntegrationsList } as any) as any;

    await expect(runWithContext(
      { requestId: 'pos_token', auth: { id: 'empty-org' } },
      () => tool.execute({})
    )).resolves.toEqual({ accounts: [] });
    expect(getIntegrationsList).toHaveBeenCalledWith('empty-org');
    expect(() => tool.inputSchema.parse({ organizationId: 'other' })).toThrow();
  });
  it.each(['false', 'true'])('denies a read token on the public API with billing %s while preserving API-key auth', async (billing) => {
    const previousBilling = process.env.BILLING_ENABLED;
    process.env.BILLING_ENABLED = billing;
    try {
      const orgs = { getOrgByApiKey: jest.fn().mockResolvedValue({ id: 'org', subscription: { subscriptionTier: 'STANDARD' } }) };
      const middleware = new PublicAuthMiddleware(orgs as any);
      const response = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      const next = jest.fn();
      await middleware.use({ headers: { authorization: 'pos_token' } } as any, response as any, next);
      expect(next).not.toHaveBeenCalled();
      expect(orgs.getOrgByApiKey).not.toHaveBeenCalled();
      expect(response.status).toHaveBeenCalledWith(401);
      await middleware.use({ headers: { authorization: 'api-key' } } as any, response as any, next);
      expect(next).toHaveBeenCalledTimes(1);
    } finally {
      if (previousBilling === undefined) delete process.env.BILLING_ENABLED;
      else process.env.BILLING_ENABLED = previousBilling;
    }
  });
});
