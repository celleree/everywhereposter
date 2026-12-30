jest.mock('bcrypt', () => ({ hashSync: jest.fn(), compareSync: jest.fn() }));
jest.mock('@mastra/core/tools', () => ({ createTool: (definition: unknown) => definition }));
import { createOAuthPublishingTools } from '../../libraries/nestjs-libraries/src/chat/oauth-publishing.tools';
import { socialIntegrationList } from '../../libraries/nestjs-libraries/src/integrations/integration.manager';
import { approveClaudeReview, readClaudeReview } from '../../libraries/nestjs-libraries/src/chat/claude-post-review';
import { runWithContext } from '../../libraries/nestjs-libraries/src/chat/async.storage';
import { BadBody, RefreshToken } from '../../libraries/nestjs-libraries/src/integrations/social.abstract';

const input = () => ({ type: 'now', date: '2030-01-01T12:00:00Z', posts: [
  { integrationId: 'account', content: '<p>Hello</p>', mediaIds: ['media'], settings: {} },
] });

describe('restricted OAuth publishing', () => {
  let deps: any;
  let tools: any;
  let store: Map<string, string>;
  const call = (name: string, input: any, scopes = ['accounts:read', 'posts:write'], grantId = 'grant') =>
    runWithContext({ requestId: 'pos_test', auth: { id: 'org' }, oauth: { id: grantId, scopes } },
      () => tools[name].execute(tools[name].inputSchema.parse(input)));
  beforeEach(() => {
    process.env.JWT_SECRET = 'oauth-preview-test-secret';
    store = new Map();
    deps = {
      integrations: {
        getIntegrationsList: jest.fn().mockResolvedValue([]),
        getIntegrationById: jest.fn(async (org, id) => org === 'org' && id === 'account' ?
          { id, name: 'My account', providerIdentifier: 'linkedin', internalId: 'provider-account-1', token: 'provider-secret' } : null),
      },
      media: { getMediaByOrganizationIdAndId: jest.fn(async (org, id) => org === 'org' && id === 'media' ?
        { id, path: 'https://app.test/uploads/test.png', type: 'image' } : null) },
      posts: { createPost: jest.fn().mockResolvedValue([{ postId: 'post', integration: 'account', secret: 'omit' }]) },
      permissions: { check: jest.fn().mockResolvedValue({ can: () => true }) },
      redis: {
        get: jest.fn(async (key) => store.get(key)),
        set: jest.fn(async (key, value, _ex, _ttl, nx) => {
          if (nx && store.has(key)) return null;
          store.set(key, value); return 'OK';
        }),
      },
    };
    const registry = createOAuthPublishingTools(deps);
    tools = { ...registry.readTools, ...registry.writeTools };
  });
  it('requires separate browser approval for the exact Claude batch and queues it once', async () => {
    process.env.FRONTEND_URL = 'https://app.test';
    const registry = createOAuthPublishingTools(deps);
    const callClaude = (tool: any, args: any) => runWithContext({
      requestId: 'pos_claude', auth: { id: 'org' },
      oauth: { id: 'claude-grant', scopes: ['posts:write'], claudeUserId: 'user' },
    }, () => tool.execute(tool.inputSchema.parse(args)));
    const preview = input();
    const prepared: any = await callClaude(registry.claudePreparePost, preview);
    expect(prepared.destinations[0].attachments).toEqual([{ id: 'media' }]);
    expect(JSON.stringify(prepared)).not.toContain('https://app.test/uploads/test.png');
    const chatgpt = await call('prepare_post', preview);
    expect(chatgpt.destinations[0].attachments).toEqual([{ id: 'media', path: 'https://app.test/uploads/test.png' }]);
    const approvalUrl = new URL(prepared.approvalUrl);
    expect(approvalUrl.origin + approvalUrl.pathname).toBe('https://app.test/oauth/approve-post');
    const id = approvalUrl.hash.slice(1);
    const args = { confirmationId: prepared.confirmationId, confirmed: true, preview };
    await expect(callClaude(tools.publish_post, args)).rejects.toThrow('approve this exact batch');
    await expect(readClaudeReview(deps.redis, id, 'another-user', 'org')).resolves.toBeNull();
    await expect(approveClaudeReview(deps.redis, id, 'user', 'another-org')).resolves.toBe(false);
    expect(deps.posts.createPost).not.toHaveBeenCalled();
    expect(await readClaudeReview(deps.redis, id, 'user', 'org')).toMatchObject({
      preview, destinations: [{ attachments: [{ id: 'media', path: 'https://app.test/uploads/test.png' }] }],
    });
    expect(await approveClaudeReview(deps.redis, id, 'user', 'org')).toBe(true);
    const edited = input(); edited.posts[0].content = 'Edited';
    await expect(callClaude(tools.publish_post, { ...args, preview: edited })).rejects.toThrow('changed');
    await expect(callClaude(tools.publish_post, args)).resolves.toMatchObject({ status: 'queued' });
    await expect(callClaude(tools.publish_post, args)).resolves.toMatchObject({ status: 'queued' });
    expect(deps.posts.createPost).toHaveBeenCalledTimes(1);
  });

  it('requires the same browser approval gate for Claude connector and Grok Bot grants', async () => {
    process.env.FRONTEND_URL = 'https://app.test';
    const registry = createOAuthPublishingTools(deps);
    for (const grantId of ['claude-connector-grant', 'grok-grant']) {
      deps.posts.createPost.mockClear();
      const callHosted = (tool: any, args: any) => runWithContext({
        requestId: 'pos_hosted', auth: { id: 'org' },
        oauth: { id: grantId, scopes: ['posts:write'], claudeUserId: 'user' },
      }, () => tool.execute(tool.inputSchema.parse(args)));
      const preview = input();
      const prepared: any = await callHosted(registry.claudePreparePost, preview);
      const args = { confirmationId: prepared.confirmationId, confirmed: true, preview };
      await expect(callHosted(tools.publish_post, args)).rejects.toThrow('approve this exact batch');
      expect(deps.posts.createPost).not.toHaveBeenCalled();
      const id = new URL(prepared.approvalUrl).hash.slice(1);
      expect(await approveClaudeReview(deps.redis, id, 'user', 'org')).toBe(true);
      await expect(callHosted(tools.publish_post, args)).resolves.toMatchObject({ status: 'queued' });
      expect(deps.posts.createPost).toHaveBeenCalledTimes(1);
    }
  });

  it('lists only projected workspace media for Claude Code without storage URLs', async () => {
    deps.media.getMedia = jest.fn().mockResolvedValue({ pages: 2, results: [{
      id: 'media', name: 'stored', originalName: 'my clip.mp4', type: 'video', path: 'https://hidden.test',
    }] });
    const registry = createOAuthPublishingTools(deps);
    const result = await runWithContext({
      requestId: 'pos_claude', auth: { id: 'org' }, oauth: { id: 'grant', scopes: ['posts:write'], claudeUserId: 'user' },
    }, () => (registry.listRecentMedia as any).execute({ page: 1 }));
    expect(result).toEqual({ items: [{ id: 'media', name: 'my clip.mp4', type: 'video' }], nextPage: 2 });
    expect(deps.media.getMedia).toHaveBeenCalledWith('org', 1);
  });

  it('exposes only intended tools with accurate write and OAuth annotations', () => {
    expect(Object.keys(tools)).toEqual(['list_connected_accounts', 'integrationSchema', 'triggerTool', 'lemmy_communities', 'prepare_post', 'publish_post']);
    expect(tools.publish_post.mcp.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    expect(tools.publish_post.mcp._meta.securitySchemes).toEqual([{ type: 'oauth2', scopes: ['posts:write'] }]);
  });
  it('retains account listing and rejects all writes and publishing reads for accounts:read', async () => {
    await expect(call('list_connected_accounts', {}, ['accounts:read'])).resolves.toEqual({ accounts: [] });
    for (const [name, args] of Object.entries({ integrationSchema: { integrationId: 'account' }, triggerTool: { integrationId: 'account', methodName: 'boards', data: {} }, prepare_post: input(), publish_post: { confirmationId: 'a1a03eab-c509-4bde-bb44-ad78b8cbb084', confirmed: true, preview: input() } })) {
      await expect(call(name, args, ['accounts:read'])).rejects.toThrow('scope');
    }
    expect(deps.posts.createPost).not.toHaveBeenCalled();
    expect(deps.redis.set).not.toHaveBeenCalled();
  });
  it.each(['now', 'schedule'])('previews then %s through the existing post service', async (type) => {
    const preview = { ...input(), type };
    const prepared: any = await call('prepare_post', preview);
    expect(prepared.destinations).toEqual([{ id: 'account', name: 'My account', platform: 'linkedin', attachments: [{ id: 'media', path: 'https://app.test/uploads/test.png' }] }]);
    expect(deps.posts.createPost).not.toHaveBeenCalled();
    const args = { confirmationId: prepared.confirmationId, confirmed: true, preview };
    const result = await call('publish_post', args);
    expect(result).toEqual({ status: type === 'now' ? 'queued' : 'scheduled', posts: [{ postId: 'post', integration: 'account' }] });
    expect(deps.posts.createPost).toHaveBeenCalledWith('org', expect.objectContaining({ type,
      posts: [expect.objectContaining({ integration: { id: 'account' }, settings: { __type: 'linkedin' },
        value: [{ content: '<p>Hello</p>', image: [{ id: 'media', path: 'https://app.test/uploads/test.png' }], delay: 0 }] })] }));
    await call('publish_post', args);
    expect(deps.posts.createPost).toHaveBeenCalledTimes(1);
  });
  it('rejects foreign accounts and media before any writes', async () => {
    const foreign = input(); foreign.posts[0].integrationId = 'foreign';
    await expect(call('prepare_post', foreign)).rejects.toThrow('Account');
    foreign.posts[0].integrationId = 'account'; foreign.posts[0].mediaIds = ['foreign'];
    await expect(call('prepare_post', foreign)).rejects.toThrow('Media');
    expect(deps.redis.set).not.toHaveBeenCalled();
  });
  it.each([
    { settings: { post_as_images_carousel: 'yes' } },
    { settings: { __type: 'x' } },
    { settings: { token: 'secret' } },
    { content: 'x'.repeat(3100) },
    { content: '', mediaIds: [] },
  ])('enforces platform validation %p', async (change) => {
    const post = input(); Object.assign(post.posts[0], change);
    await expect(Promise.resolve().then(() => call('prepare_post', post))).rejects.toThrow();
    expect(deps.posts.createPost).not.toHaveBeenCalled();
  });
  it('rejects past scheduling, tenant selectors and external attachment URLs', async () => {
    await expect(call('prepare_post', { ...input(), type: 'schedule', date: '2000-01-01T00:00:00Z' })).rejects.toThrow('future');
    expect(() => call('prepare_post', { ...input(), organizationId: 'other' })).toThrow();
    const post = input(); (post.posts[0] as any).attachments = ['https://evil.test/a'];
    expect(() => call('prepare_post', post)).toThrow();
  });
  it('binds confirmation to the unchanged preview and grant; rejects missing confirmation and expiry', async () => {
    const prepared: any = await call('prepare_post', input());
    const args = { confirmationId: prepared.confirmationId, confirmed: true, preview: input() };
    expect(() => call('publish_post', { ...args, confirmed: false })).toThrow();
    await expect(call('publish_post', args, ['posts:write'], 'other-grant')).rejects.toThrow('expired or changed');
    const changed = input(); changed.posts[0].content = 'Changed';
    await expect(call('publish_post', { ...args, preview: changed })).rejects.toThrow('expired or changed');
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 900_000);
    try { await expect(call('publish_post', args)).rejects.toThrow('expired or changed'); }
    finally { clock.mockRestore(); }
    expect(deps.posts.createPost).not.toHaveBeenCalled();
  });
  it('revalidates ownership and account state at confirmation', async () => {
    const prepared: any = await call('prepare_post', input());
    deps.integrations.getIntegrationById.mockResolvedValue(null);
    await expect(call('publish_post', { confirmationId: prepared.confirmationId, confirmed: true, preview: input() })).rejects.toThrow('Account');
    expect(deps.posts.createPost).not.toHaveBeenCalled();
  });
  it('uses an atomic receipt for concurrent calls and never leaks raw errors', async () => {
    const prepared: any = await call('prepare_post', input());
    deps.posts.createPost.mockRejectedValue(new Error('secret download_url=https://private.test?token=secret'));
    const args = { confirmationId: prepared.confirmationId, confirmed: true, preview: input() };
    const results = await Promise.all([call('publish_post', args), call('publish_post', args)]);
    expect(deps.posts.createPost).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(results)).not.toMatch(/secret|download_url/);
    await call('publish_post', args);
    expect(deps.posts.createPost).toHaveBeenCalledTimes(1);
  });
  it('rejects nested settings media without tenant ownership or an exact stored path', async () => {
    deps.integrations.getIntegrationById.mockResolvedValue({ id: 'account', name: 'YouTube', providerIdentifier: 'youtube' });
    const post = input();
    post.posts[0].settings = { title: 'A video', type: 'public', thumbnail: { id: 'foreign', path: 'http://127.0.0.1/private.png' } };
    await expect(call('prepare_post', post)).rejects.toThrow('Settings media unavailable');
    (post.posts[0].settings as any).thumbnail.id = 'media';
    await expect(call('prepare_post', post)).rejects.toThrow('Settings media unavailable');
    (post.posts[0].settings as any).thumbnail.path = 'https://app.test/uploads/test.png';
    const prepared: any = await call('prepare_post', post);
    deps.media.getMediaByOrganizationIdAndId.mockResolvedValue(null);
    await expect(call('publish_post', { confirmationId: prepared.confirmationId, confirmed: true, preview: post })).rejects.toThrow('Settings media unavailable');
    expect(deps.posts.createPost).not.toHaveBeenCalled();
  });
  it('applies the existing monthly-post policy at preview and again before commit', async () => {
    deps.permissions.check.mockResolvedValue({ can: () => false });
    await expect(call('prepare_post', input())).rejects.toThrow('entitlement');
    deps.permissions.check.mockResolvedValue({ can: () => true });
    const prepared: any = await call('prepare_post', input());
    deps.permissions.check.mockResolvedValue({ can: () => false });
    await expect(call('publish_post', { confirmationId: prepared.confirmationId, confirmed: true, preview: input() })).rejects.toThrow('entitlement');
    expect(deps.posts.createPost).not.toHaveBeenCalled();
  });
  it('rejects unlisted provider methods without executing them', async () => {
    await expect(call('triggerTool', { integrationId: 'account', methodName: 'post', data: {} })).rejects.toThrow('unavailable');
  });
  it('prepares without writes, even without Redis, and declares the behavior accurately', async () => {
    deps.redis.get.mockRejectedValue(new Error('Redis offline'));
    deps.redis.set.mockRejectedValue(new Error('Redis offline'));
    await expect(call('prepare_post', input())).resolves.toHaveProperty('confirmationId');
    expect(deps.redis.get).not.toHaveBeenCalled();
    expect(deps.redis.set).not.toHaveBeenCalled();
    expect(deps.posts.createPost).not.toHaveBeenCalled();
    expect(tools.prepare_post.mcp.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(tools.lemmy_communities.mcp.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
  });
  it('publishes one approved complete 20-account batch; rejects duplicates and a 21st account', async () => {
    deps.integrations.getIntegrationById.mockImplementation(async (_org, id) => ({ id, name: id, internalId: id,
      providerIdentifier: id === 'account-1' ? 'x' : 'linkedin' }));
    const batch = { ...input(), posts: Array.from({ length: 20 }, (_, i) => ({ ...input().posts[0], integrationId: `account-${i}`, settings: i === 1 ? { who_can_reply_post: 'everyone' } : {} })) };
    const prepared = await call('prepare_post', batch);
    expect(prepared.destinations).toHaveLength(20);
    await call('publish_post', { confirmationId: prepared.confirmationId, confirmed: true, preview: batch });
    expect(deps.posts.createPost).toHaveBeenCalledTimes(1);
    expect(deps.posts.createPost.mock.calls[0][1].posts).toHaveLength(20);
    expect(() => call('prepare_post', { ...batch, posts: [...batch.posts, input().posts[0]] })).toThrow();
    await expect(call('prepare_post', { ...batch, posts: [batch.posts[0], batch.posts[0]] })).rejects.toThrow('once');
  });
  it.each([
    (p: any) => { p.type = 'schedule'; },
    (p: any) => { p.date = '2031-01-01T12:00:00Z'; },
    (p: any) => { p.posts[0].integrationId = 'different'; },
    (p: any) => { p.posts[0].content = 'Changed'; },
    (p: any) => { p.posts[0].mediaIds = []; },
    (p: any) => { p.posts[0].settings = { post_as_images_carousel: true }; },
  ])('cannot transfer approval to changed content, accounts, media, timing or settings', async (modify) => {
    const prepared = await call('prepare_post', input());
    const preview = input(); modify(preview);
    await expect(call('publish_post', { confirmationId: prepared.confirmationId, confirmed: true, preview })).rejects.toThrow('expired or changed');
    expect(deps.posts.createPost).not.toHaveBeenCalled();
  });
  it('rejects provider account substitution even when its local id/name are unchanged', async () => {
    const prepared = await call('prepare_post', input());
    deps.integrations.getIntegrationById.mockResolvedValue({ id: 'account', name: 'My account', providerIdentifier: 'linkedin', internalId: 'different-provider-account' });
    await expect(call('publish_post', { confirmationId: prepared.confirmationId, confirmed: true, preview: input() })).rejects.toThrow('Destinations');
    expect(deps.posts.createPost).not.toHaveBeenCalled();
  });
  it('requires a separate confirmation for every new batch, including identical content', async () => {
    const first = await call('prepare_post', input()), next = await call('prepare_post', input());
    expect(first.confirmationId).not.toBe(next.confirmationId);
    await call('publish_post', { confirmationId: first.confirmationId, confirmed: true, preview: input() });
    expect(() => call('publish_post', { confirmationId: next.confirmationId, preview: input() })).toThrow();
    expect(deps.posts.createPost).toHaveBeenCalledTimes(1);
  });
  it('returns an existing receipt after preview expiry without publishing again', async () => {
    const prepared = await call('prepare_post', input());
    const args = { confirmationId: prepared.confirmationId, confirmed: true, preview: input() };
    const receipt = await call('publish_post', args);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 900_000);
    try { expect(await call('publish_post', args)).toEqual(receipt); }
    finally { clock.mockRestore(); }
    expect(deps.posts.createPost).toHaveBeenCalledTimes(1);
  });
  it('rejects a preview that expires during final validation', async () => {
    const prepared = await call('prepare_post', input());
    const before = Date.now();
    const lookup = deps.integrations.getIntegrationById.getMockImplementation();
    let clock: jest.SpyInstance;
    deps.integrations.getIntegrationById.mockImplementation(async (...args: any[]) => {
      clock = jest.spyOn(Date, 'now').mockReturnValue(before + 901_000);
      return lookup(...args);
    });
    try { await expect(call('publish_post', { confirmationId: prepared.confirmationId, confirmed: true, preview: input() })).rejects.toThrow('expired'); }
    finally { clock!.mockRestore(); }
    expect(deps.redis.set).not.toHaveBeenCalled();
    expect(deps.posts.createPost).not.toHaveBeenCalled();
  });

  it('separates the Lemmy login-session write from read-only option lookups', async () => {
    const integration = { id: 'account', name: 'Lemmy', providerIdentifier: 'lemmy', internalId: 'actor', token: 'secret' };
    deps.integrations.getIntegrationById.mockResolvedValue(integration);
    const provider: any = socialIntegrationList.find((p) => p.identifier === 'lemmy');
    const lookup = jest.spyOn(provider, 'subreddits').mockResolvedValue([{ id: 1, name: 'Community', title: 'Community', token: 'omit' }]);
    try {
      await expect(call('triggerTool', { integrationId: 'account', methodName: 'subreddits', data: { word: 'test' } })).rejects.toThrow('unavailable');
      expect(lookup).not.toHaveBeenCalled();
      expect(await call('integrationSchema', { integrationId: 'account' })).toMatchObject({ publishingOptionsTool: 'lemmy_communities' });
      expect(await call('lemmy_communities', { integrationId: 'account', word: 'test' })).toEqual({ options: [{ id: 1, name: 'Community', title: 'Community' }] });
      expect(lookup).toHaveBeenCalledWith('secret', { word: 'test' }, 'actor', integration);
      await expect(call('lemmy_communities', { integrationId: 'account', word: '' }, ['accounts:read'])).rejects.toThrow('scope');
    } finally { lookup.mockRestore(); }
  });

  describe('TikTok creator options', () => {
    const args = { integrationId: 'account', methodName: 'creatorInfo', data: {} };
    const creator = { creator_nickname: 'Test creator', privacy_level_options: ['SELF_ONLY'],
      comment_disabled: false, duet_disabled: true, stitch_disabled: true, max_video_post_duration_sec: 180 };
    const secret = 'synthetic-upstream-secret';
    let lookup: jest.SpyInstance;
    let network: jest.SpyInstance;
    beforeEach(() => {
      deps.integrations.getIntegrationById.mockResolvedValue({ id: 'account', providerIdentifier: 'tiktok', token: secret });
      const provider: any = socialIntegrationList.find((p) => p.identifier === 'tiktok');
      lookup = jest.spyOn(provider, 'creatorInfo').mockResolvedValue({ data: creator, error: { code: 'ok' } });
      network = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Unexpected network request'));
    });
    afterEach(() => {
      expect(network).not.toHaveBeenCalled();
      expect(deps.posts.createPost).not.toHaveBeenCalled();
      expect(deps.redis.set).not.toHaveBeenCalled();
      lookup.mockRestore(); network.mockRestore();
    });
    it('projects only validated creator settings and never adds a retry', async () => {
      lookup.mockResolvedValue({ data: { ...creator, token: secret, creator_avatar_url: secret }, error: { code: 'ok', message: secret } });
      const { creator_nickname: name, ...settings } = creator;
      expect(await call('triggerTool', args)).toEqual({ creator: { name, ...settings } });
      expect(lookup).toHaveBeenCalledTimes(1);
    });
    it.each([
      ['access_token_invalid', 'token expiry'], ['scope_not_authorized', 'video.publish'],
      ['scope_permission_missed', 'missing permissions'], ['rate_limit_exceeded', 'wait'],
      ['spam_risk_too_many_posts', 'daily posting limit'], ['spam_risk_user_banned_from_posting', 'restricted'],
      ['reached_active_user_cap', 'app reached'],
    ])('diagnoses %s from returned and thrown provider envelopes without raw details', async (code, hint) => {
      const response = { data: creator, error: { code, message: secret, log_id: secret }, token: secret };
      for (const error of [null, new BadBody('tiktok', JSON.stringify(response), secret, secret),
        new RefreshToken('tiktok', JSON.stringify(response), secret, secret)]) {
        lookup.mockClear();
        if (error) lookup.mockRejectedValue(error); else lookup.mockResolvedValue(response);
        const failure = await call('triggerTool', args).catch((value: Error) => value);
        expect(failure).toBeInstanceOf(Error);
        expect(failure.message).toContain(`(${code})`);
        expect(failure.message).toContain(hint);
        expect(failure.message).not.toContain(secret);
        expect(failure.cause).toBeUndefined();
        expect(JSON.stringify(failure)).not.toContain(secret);
        expect(lookup).toHaveBeenCalledTimes(1);
      }
    });
    it.each([
      new TypeError(`Network failure ${secret}`), new SyntaxError(secret),
      new BadBody('tiktok', 'not JSON ' + secret, secret, secret),
      new RefreshToken('tiktok', '{}', secret, secret),
      new BadBody('tiktok', JSON.stringify({ error: { code: secret } }), secret, secret),
      new BadBody('tiktok', JSON.stringify({ error: { code: 'scope_not_authorized' }, padding: secret.repeat(2000) }), secret),
      { details: [{ json: JSON.stringify({ error: { code: 'access_token_invalid' } }) }], message: secret },
    ])('uses a neutral, secret-free fallback for unavailable evidence %#', async (error) => {
      lookup.mockRejectedValue(error);
      const failure = await call('triggerTool', args).catch((value: Error) => value);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toContain('(cause_unavailable)');
      expect(failure.message).not.toMatch(/synthetic-upstream-secret|reconnect|re-authenticate/);
      expect(lookup).toHaveBeenCalledTimes(1);
    });
    it.each([
      { creator_nickname: { token: secret } }, { creator_nickname: ' ' },
      { privacy_level_options: [{ token: secret }] }, { privacy_level_options: [secret] },
      { privacy_level_options: [] }, { comment_disabled: secret }, { duet_disabled: undefined },
      { stitch_disabled: { token: secret } }, { max_video_post_duration_sec: Infinity },
      { max_video_post_duration_sec: 0 },
    ])('rejects invalid or secret-bearing creator settings %#', async (change) => {
      lookup.mockResolvedValue({ data: { ...creator, ...change }, error: { code: 'ok' } });
      await expect(call('triggerTool', args)).rejects.toThrow('(invalid_creator_info)');
      expect(lookup).toHaveBeenCalledTimes(1);
    });
    it.each([null, {}, { data: creator }, { data: creator, error: { code: secret } },
      { data: null, error: { code: 'ok' } }])('fails safely for incomplete or unrecognized envelopes %#', async (response) => {
      lookup.mockResolvedValue(response);
      const failure = await call('triggerTool', args).catch((value: Error) => value);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).not.toContain(secret);
      expect(lookup).toHaveBeenCalledTimes(1);
    });
    it('keeps scope, account-state and method guards ahead of the provider', async () => {
      await expect(call('triggerTool', args, ['accounts:read'])).rejects.toThrow('scope');
      await expect(call('triggerTool', { ...args, methodName: 'post' })).rejects.toThrow('unavailable');
      deps.integrations.getIntegrationById.mockResolvedValue({ providerIdentifier: 'tiktok', refreshNeeded: true });
      await expect(call('triggerTool', args)).rejects.toThrow('Account unavailable');
      expect(lookup).not.toHaveBeenCalled();
    });
    it('preserves the existing generic error for other providers', async () => {
      deps.integrations.getIntegrationById.mockResolvedValue({ providerIdentifier: 'pinterest', token: secret });
      const provider: any = socialIntegrationList.find((p) => p.identifier === 'pinterest');
      const boards = jest.spyOn(provider, 'boards').mockRejectedValue(new Error(secret));
      try {
        await expect(call('triggerTool', { ...args, methodName: 'boards' })).rejects.toThrow('Unable to load publishing options; check the account connection');
      } finally { boards.mockRestore(); }
      expect(lookup).not.toHaveBeenCalled();
    });
  });

});
