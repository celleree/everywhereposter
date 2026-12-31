jest.mock('bcrypt', () => ({ hashSync: jest.fn(), compareSync: jest.fn() }));
import { createHash, randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { OAuthRepository } from '../../libraries/nestjs-libraries/src/database/prisma/oauth/oauth.repository';
import { OAuthService, getMcpResource, CLAUDE_REDIRECT_URI, CLAUDE_CONNECTOR_REDIRECT_URI, GROK_WEB_REDIRECT_URI } from '../../libraries/nestjs-libraries/src/database/prisma/oauth/oauth.service';
import { AuthService } from '@gitroom/helpers/auth/auth.service';

// Only an explicitly selected disposable database; never falls back to DATABASE_URL.
const database = process.env.OAUTH_TEST_DATABASE_URL;
(database ? describe : describe.skip)('OAuth refresh PostgreSQL lifecycle', () => {
  let clients: PrismaClient[], repositories: OAuthRepository[], services: OAuthService[];
  const id = randomUUID();
  const hash = (v: string) => createHash('sha256').update(v).digest('hex');
  const verifier = 'x'.repeat(43);
  let app: any;
  const request = () => ({ client_id: id, response_type: 'code', scope: 'accounts:read posts:write',
    redirect_uri: 'https://client.test/callback', resource: getMcpResource(),
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
  const issue = async () => services[0].exchangeCodeForToken({ ...request(), grant_type: 'authorization_code',
    code: await services[0].createAuthorizationCode(app.id, id, id, request()), client_secret: 'secret', code_verifier: verifier });
  const refresh = (token: string, extra: object = {}, service = services[0]) => service.refreshToken({
    client_id: id, client_secret: 'secret', grant_type: 'refresh_token', refresh_token: token, ...extra,
  } as any);
  const authenticate = (token: string) => services[0].getOrgByOAuthToken(token, getMcpResource(), 'accounts:read');
  beforeAll(async () => {
    process.env.JWT_SECRET = 'oauth-test-only-secret';
    process.env.NEXT_PUBLIC_BACKEND_URL = 'https://server.test/api';
    clients = [0, 1].map(() => new PrismaClient({ datasources: { db: { url: database } } }));
    repositories = clients.map((client) => new OAuthRepository(...[0, 1, 2].map(() => ({ model: client })) as [any, any, any]));
    services = repositories.map((repository) => new OAuthService(repository));
    await clients[0].organization.create({ data: { id, name: 'Refresh test' } });
    await clients[0].user.create({ data: { id, email: `${id}@test.invalid`, providerName: 'LOCAL', timezone: 0,
      organizations: { create: { organizationId: id } } } });
    app = await clients[0].oAuthApp.create({ data: { name: 'Refresh test', clientId: id,
      clientSecret: AuthService.fixedEncryption('secret'), redirectUrl: request().redirect_uri, organizationId: id } });
  });
  beforeEach(async () => {
    await clients[0].user.update({ where: { id }, data: { activated: true } });
    await clients[0].userOrganization.upsert({ where: { userId_organizationId: { userId: id, organizationId: id } },
      create: { userId: id, organizationId: id }, update: { disabled: false } });
    await clients[0].oAuthApp.update({ where: { id: app.id }, data: { deletedAt: null, clientSecret: AuthService.fixedEncryption('secret') } });
  });
  afterAll(async () => {
    await clients[0].oAuthAuthorization.deleteMany({ where: { organizationId: id } });
    await clients[0].oAuthApp.deleteMany({ where: { organizationId: id } });
    await clients[0].userOrganization.deleteMany({ where: { userId: id } });
    await clients[0].user.delete({ where: { id } });
    await clients[0].organization.delete({ where: { id } });
    await Promise.all(clients.map((client) => client.$disconnect()));
  });
  it('rotates Claude credentials and revokes only Claude grants while preserving ChatGPT', async () => {
    const chatgpt = await issue();
    const claude = await services[0].createClaudeCredential(id, false);
    await services[0].createClaudeConnectorCredential(id, false);
    await services[0].createGrokCredential(id, false);
    expect(await services[0].getApp(id)).toMatchObject({ clientId: app.clientId });
    const claudeApp = await repositories[0].getAppByClientId(claude.clientId);
    const opts = { ...request(), client_id: claude.clientId, redirect_uri: CLAUDE_REDIRECT_URI };
    const authorizeClaude = async (secret: string) => services[0].exchangeCodeForToken({
      ...opts, grant_type: 'authorization_code', client_secret: secret, code_verifier: verifier,
      code: await services[0].createAuthorizationCode(claudeApp!.id, id, id, opts),
    });
    const original = await authorizeClaude(claude.clientSecret);
    expect(await authenticate(original.access_token)).not.toBeNull();
    await expect(services[0].createClaudeCredential(id, false)).rejects.toThrow('already configured');
    const replacement = await services[0].createClaudeCredential(id, true);
    expect(replacement.clientId).toBe(claude.clientId);
    expect(await authenticate(original.access_token)).toBeNull();
    await expect(refresh(original.refresh_token, {
      client_id: claude.clientId, client_secret: claude.clientSecret,
    })).rejects.toThrow();
    expect(await authenticate(chatgpt.access_token)).not.toBeNull();
    expect(await services[0].getApp(id)).toMatchObject({ clientId: app.clientId });
    const renewed = await authorizeClaude(replacement.clientSecret);
    const renewedGrant = await authenticate(renewed.access_token);
    expect(renewedGrant).not.toBeNull();
    const other = randomUUID();
    await clients[0].organization.create({ data: { id: other, name: 'Other workspace',
      users: { create: { userId: id } } } });
    try {
      const second = await services[0].createClaudeCredential(other, false);
      const secondApp = await repositories[0].getAppByClientId(second.clientId);
      const params = { ...opts, client_id: second.clientId };
      const sibling = await services[0].exchangeCodeForToken({
        ...params, grant_type: 'authorization_code', client_secret: second.clientSecret, code_verifier: verifier,
        code: await services[0].createAuthorizationCode(secondApp!.id, id, other, params),
      });
      const grants = await services[0].getApprovedApps(id);
      expect(grants).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: renewedGrant!.id, workspace: { id, name: 'Refresh test' } }),
        expect.objectContaining({ workspace: { id: other, name: 'Other workspace' } }),
      ]));
      expect(JSON.stringify(grants)).not.toMatch(/clientId|clientSecret|accessToken|userId/);
      await services[0].revokeApp(id, renewedGrant!.id);
      expect(await authenticate(renewed.access_token)).toBeNull();
      expect(await authenticate(sibling.access_token)).not.toBeNull();
      await clients[0].userOrganization.updateMany({ where: { userId: id, organizationId: other }, data: { disabled: true } });
      expect(JSON.stringify(await services[0].getApprovedApps(id))).not.toContain('Other workspace');
    } finally {
      await clients[0].oAuthAuthorization.deleteMany({ where: { organizationId: other } });
      await clients[0].oAuthApp.deleteMany({ where: { organizationId: other } });
      await clients[0].userOrganization.deleteMany({ where: { organizationId: other } });
      await clients[0].organization.delete({ where: { id: other } });
    }
  });
  it('renews expired access, hashes refresh credentials, rotates and preserves absolute expiry', async () => {
    const first = await issue();
    const row = await clients[0].oAuthRefreshToken.findUniqueOrThrow({ where: { tokenHash: hash(first.refresh_token) } });
    expect(row.expiresAt.getTime() - Date.now()).toBeGreaterThan(29 * 86400000);
    expect(JSON.stringify(row)).not.toContain(first.refresh_token);
    await clients[0].oAuthAuthorization.update({ where: { id: row.authorizationId }, data: { tokenExpiresAt: new Date(0) } });
    expect(await authenticate(first.access_token)).toBeNull();
    const next = await refresh(first.refresh_token);
    expect(next).toMatchObject({ expires_in: 3600, scope: request().scope });
    expect(next.refresh_token).not.toBe(first.refresh_token);
    expect(await authenticate(next.access_token)).toMatchObject({ organizationId: id, userId: id });
    expect(await authenticate(first.access_token)).toBeNull();
    const successor = await clients[0].oAuthRefreshToken.findUniqueOrThrow({ where: { tokenHash: hash(next.refresh_token) } });
    expect(successor.expiresAt).toEqual(row.expiresAt);
    expect(successor.familyId).toBe(row.familyId);
  });
  it('rolls back token consumption and access replacement when descendant insertion fails', async () => {
    const first = await issue();
    const row = await repositories[0].findByRefreshToken(hash(first.refresh_token));
    await expect(repositories[0].rotateRefreshToken(row!, {
      tokenHash: row!.tokenHash, accessToken: 'unused', tokenExpiresAt: new Date(Date.now() + 3600000), scope: request().scope,
    }, AuthService.fixedEncryption('secret'))).rejects.toThrow();
    expect(await authenticate(first.access_token)).not.toBeNull();
    expect(await refresh(first.refresh_token)).toHaveProperty('access_token');
  });
  it('revokes the entire current family on replay, including its access token', async () => {
    const first = await issue(), next = await refresh(first.refresh_token);
    await expect(refresh(first.refresh_token)).rejects.toThrow();
    await expect(refresh(next.refresh_token)).rejects.toThrow();
    expect(await authenticate(next.access_token)).toBeNull();
  });
  it('serializes concurrent refreshes across connections without revoking the winner', async () => {
    const first = await issue();
    let readers = 0, release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const lookups = repositories.map((repository) => {
      const lookup = repository.findByRefreshToken.bind(repository);
      return jest.spyOn(repository, 'findByRefreshToken').mockImplementationOnce(async (hash) => {
        const row = await lookup(hash);
        if (++readers === 2) release();
        await barrier;
        return row;
      });
    });
    const results = await Promise.allSettled(services.map((s) => refresh(first.refresh_token, {}, s)));
    lookups.forEach((spy) => spy.mockRestore());
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const winner = results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>;
    expect(await authenticate(winner.value.access_token)).not.toBeNull();
    expect(await refresh(winner.value.refresh_token)).toHaveProperty('access_token');
  });
  it.each(['expired', 'revoked', 'removed membership', 'disabled membership', 'inactive user', 'deleted app', 'rotated secret'])('rejects %s credentials', async (kind) => {
    const first = await issue();
    if (kind === 'expired') await clients[0].oAuthRefreshToken.update({ where: { tokenHash: hash(first.refresh_token) }, data: { expiresAt: new Date(0) } });
    if (kind === 'revoked') await clients[0].oAuthAuthorization.updateMany({ where: { userId: id }, data: { revokedAt: new Date() } });
    if (kind === 'removed membership') await clients[0].userOrganization.deleteMany({ where: { userId: id } });
    if (kind === 'disabled membership') await clients[0].userOrganization.updateMany({ where: { userId: id }, data: { disabled: true } });
    if (kind === 'inactive user') await clients[0].user.update({ where: { id }, data: { activated: false } });
    if (kind === 'deleted app') await clients[0].oAuthApp.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    if (kind === 'rotated secret') await services[0].rotateSecret(id);
    await expect(refresh(first.refresh_token)).rejects.toThrow();
  });
  it('preserves resource and scope isolation; supports only narrowing scopes', async () => {
    const first = await issue();
    for (const extra of [{ resource: 'https://foreign.test' }, { scope: 'admin:write' }, { scope: '' }, { scope: 'accounts:read accounts:read' }, { client_secret: 'wrong' }]) {
      await expect(refresh(first.refresh_token, extra)).rejects.toThrow();
    }
    const narrow = await refresh(first.refresh_token, { scope: 'accounts:read', resource: getMcpResource() });
    expect(narrow.scope).toBe('accounts:read');
    await expect(refresh(narrow.refresh_token, { scope: 'accounts:read posts:write' })).rejects.toThrow();
    expect(await services[0].getOrgByOAuthToken(narrow.access_token, getMcpResource(), 'posts:write')).toBeNull();
  });
  it('cannot redeem or revoke a different client grant', async () => {
    const first = await issue();
    const foreign = await clients[0].oAuthApp.create({ data: { name: 'Other client', clientId: randomUUID(),
      clientSecret: AuthService.fixedEncryption('secret'), redirectUrl: request().redirect_uri, organizationId: id } });
    await expect(refresh(first.refresh_token, { client_id: foreign.clientId })).rejects.toThrow();
    await services[0].revokeToken({ client_id: foreign.clientId, client_secret: 'secret', token: first.refresh_token });
    expect(await refresh(first.refresh_token)).toHaveProperty('access_token');
  });
  it('cannot refresh after membership moves to another organization', async () => {
    const first = await issue(), foreign = randomUUID();
    await clients[0].organization.create({ data: { id: foreign, name: 'Foreign org' } });
    try {
      await clients[0].userOrganization.deleteMany({ where: { userId: id } });
      await clients[0].userOrganization.create({ data: { userId: id, organizationId: foreign } });
      await expect(refresh(first.refresh_token)).rejects.toThrow();
    } finally {
      await clients[0].userOrganization.deleteMany({ where: { organizationId: foreign } });
      await clients[0].organization.delete({ where: { id: foreign } });
    }
  });
  it.each(['refresh_token', 'access_token'])('revokes using %s and treats unknown credentials as no-ops', async (field) => {
    const first = await issue();
    await services[0].revokeToken({ client_id: id, client_secret: 'secret', token: 'unknown' });
    expect(await authenticate(first.access_token)).not.toBeNull();
    await services[0].revokeToken({ client_id: id, client_secret: 'secret', token: first[field] });
    expect(await authenticate(first.access_token)).toBeNull();
    await expect(refresh(first.refresh_token)).rejects.toThrow();
  });
  it('old-family replay and revocation cannot revoke a later explicit consent', async () => {
    const old = await issue();
    await refresh(old.refresh_token);
    const current = await issue();
    await expect(refresh(old.refresh_token)).rejects.toThrow();
    await services[0].revokeToken({ client_id: id, client_secret: 'secret', token: old.refresh_token });
    expect(await refresh(current.refresh_token)).toHaveProperty('access_token');
  });
  it('does not expose credentials through approved-app discovery', async () => {
    await issue();
    const approved = await services[0].getApprovedApps(id);
    expect(approved).toEqual([expect.objectContaining({ id: expect.any(String), oauthApp: { name: 'Refresh test', description: null, picture: null } })]);
    expect(JSON.stringify(approved)).not.toMatch(/clientSecret|accessToken|authorizationCode|refresh|tokenHash/);
  });
  it('rotates or revokes one hosted client without affecting the others', async () => {
    const ensureHosted = async (
      create: (orgId: string, replace: boolean) => Promise<{ clientId: string; clientSecret: string }>,
    ) => {
      try { return await create(id, false); }
      catch { return await create(id, true); }
    };
    const authorizeClient = async (clientId: string, secret: string, redirectUri: string) => {
      const hostedApp = await repositories[0].getAppByClientId(clientId);
      const opts = { ...request(), client_id: clientId, redirect_uri: redirectUri };
      return services[0].exchangeCodeForToken({
        ...opts, grant_type: 'authorization_code', client_secret: secret, code_verifier: verifier,
        code: await services[0].createAuthorizationCode(hostedApp!.id, id, id, opts),
      });
    };
    await clients[0].organization.update({ where: { id }, data: { apiKey: 'legacy-test-key' } });
    const chatgpt = await issue();
    const claudeCode = await ensureHosted((orgId, replace) => services[0].createClaudeCredential(orgId, replace));
    const claude = await ensureHosted((orgId, replace) => services[0].createClaudeConnectorCredential(orgId, replace));
    const grok = await ensureHosted((orgId, replace) => services[0].createGrokCredential(orgId, replace));
    const tokens = {
      chatgpt,
      claudeCode: await authorizeClient(claudeCode.clientId, claudeCode.clientSecret, CLAUDE_REDIRECT_URI),
      claude: await authorizeClient(claude.clientId, claude.clientSecret, CLAUDE_CONNECTOR_REDIRECT_URI),
      grok: await authorizeClient(grok.clientId, grok.clientSecret, GROK_WEB_REDIRECT_URI),
    };
    const intact = async (skip?: keyof typeof tokens) => {
      for (const [name, token] of Object.entries(tokens)) {
        if (name === skip) expect(await authenticate(token.access_token)).toBeNull();
        else expect(await authenticate(token.access_token)).not.toBeNull();
      }
      expect(await services[0].getApp(id)).toMatchObject({ clientId: app.clientId });
      expect(await services[0].getClaudeApp(id)).toMatchObject({ clientId: claudeCode.clientId });
      expect(await services[0].getClaudeConnectorApp(id)).toMatchObject({ clientId: claude.clientId });
      expect(await services[0].getGrokApp(id)).toMatchObject({ clientId: grok.clientId });
      expect((await clients[0].organization.findUniqueOrThrow({ where: { id } })).apiKey).toBe('legacy-test-key');
    };
    await intact();
    expect((await services[0].rotateSecret(id)).clientSecret).toMatch(/^pcs_/);
    await intact();
    const previousClaude = tokens.claude;
    const replacedClaude = await services[0].createClaudeConnectorCredential(id, true);
    expect(await authenticate(previousClaude.access_token)).toBeNull();
    tokens.claude = await authorizeClient(replacedClaude.clientId, replacedClaude.clientSecret, CLAUDE_CONNECTOR_REDIRECT_URI);
    await intact();
    await services[0].revokeApp(id, (await authenticate(tokens.claude.access_token))!.id);
    await intact('claude');
    tokens.claude = await authorizeClient(replacedClaude.clientId, replacedClaude.clientSecret, CLAUDE_CONNECTOR_REDIRECT_URI);
    const previousGrok = tokens.grok;
    const replacedGrok = await services[0].createGrokCredential(id, true);
    expect(await authenticate(previousGrok.access_token)).toBeNull();
    tokens.grok = await authorizeClient(replacedGrok.clientId, replacedGrok.clientSecret, GROK_WEB_REDIRECT_URI);
    await intact();
    await services[0].revokeApp(id, (await authenticate(tokens.grok.access_token))!.id);
    await intact('grok');
    tokens.grok = await authorizeClient(replacedGrok.clientId, replacedGrok.clientSecret, GROK_WEB_REDIRECT_URI);
    const previousClaudeCode = tokens.claudeCode;
    const replacedClaudeCode = await services[0].createClaudeCredential(id, true);
    expect(await authenticate(previousClaudeCode.access_token)).toBeNull();
    tokens.claudeCode = await authorizeClient(replacedClaudeCode.clientId, replacedClaudeCode.clientSecret, CLAUDE_REDIRECT_URI);
    await intact();
    await services[0].revokeApp(id, (await authenticate(tokens.chatgpt.access_token))!.id);
    await intact('chatgpt');
  });
});
