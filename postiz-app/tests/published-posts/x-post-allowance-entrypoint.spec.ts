jest.mock('@temporalio/activity', () => ({
  ...jest.requireActual('@temporalio/activity'),
  activityInfo: () => ({ workflowExecution: { workflowId: 'publish_workflow' } }),
}));
jest.mock('@nestjs/common', () => ({ Injectable: () => () => undefined }), { virtual: true });
jest.mock('nestjs-temporal-core', () => ({
  Activity: () => () => undefined,
  ActivityMethod: () => () => undefined,
  TemporalService: class {},
}), { virtual: true });
jest.mock('@gitroom/nestjs-libraries/database/prisma/posts/posts.service', () => ({ PostsService: class {} }));
jest.mock('@gitroom/nestjs-libraries/database/prisma/notifications/notification.service', () => ({ NotificationService: class {} }));
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({ IntegrationManager: class {} }));
jest.mock('@gitroom/nestjs-libraries/integrations/refresh.integration.service', () => ({ RefreshIntegrationService: class {} }));
jest.mock('@gitroom/nestjs-libraries/database/prisma/integrations/integration.service', () => ({ IntegrationService: class {} }));
jest.mock('@gitroom/nestjs-libraries/database/prisma/webhooks/webhooks.service', () => ({ WebhooksService: class {} }));
jest.mock('@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service', () => ({ SubscriptionService: class {} }));
jest.mock('@gitroom/nestjs-libraries/upload/resumable-upload.service', () => ({ ResumableUploadService: class {} }));
jest.mock('@gitroom/helpers/utils/strip.html.validation', () => ({
  stripHtmlValidation: (_mode: string, content: string) => content.replace(/<[^>]+>/g, ''),
}));

import { PostActivity } from '../../apps/orchestrator/src/activities/post.activity';
import { xPostAllowanceContext } from '../../libraries/nestjs-libraries/src/integrations/x-post-allowance';

function fixture(providerIdentifier = 'x') {
  const integration = { id: 'destination', internalId: 'external-user', organizationId: 'workspace', token: 'mock-only', providerIdentifier };
  const root = { id: 'root', integrationId: integration.id, content: '<p>hello</p>' };
  const reply = { id: 'reply', integrationId: integration.id, content: '<p>(post:root)</p>' };
  const provider = {
    post: jest.fn().mockImplementation(() => xPostAllowanceContext.getStore()),
    comment: jest.fn().mockImplementation(() => xPostAllowanceContext.getStore()),
    editor: 'normal', identifier: providerIdentifier,
  };
  const memo = {
    updateTags: jest.fn(async (_org, list) => list),
    updateMedia: jest.fn().mockResolvedValue([]),
    getPostsRecursively: jest.fn().mockResolvedValue([root, reply]),
    runSubmissionProvider: jest.fn((_org, _post, _account, _workflow, send) => send()),
  };
  const reserve = jest.fn().mockResolvedValue(undefined);
  const service = new PostActivity(
    {} as any, memo as any, {} as any, { getSocialIntegration: () => provider, xPostAllowance: { reserve } } as any,
    {} as any, {} as any, {} as any, { client: { getRawClient: () => ({ workflow: { start: jest.fn().mockResolvedValue(undefined) } }) } } as any,
    {} as any,
  );
  return { service, integration: integration as any, root: root as any, reply: reply as any, reserve, provider, memo };
}

describe('X posting allowance at the publishing activity', () => {
  const env = process.env.X_POST_ALLOWANCE_ENABLED;
  beforeEach(() => { process.env.X_POST_ALLOWANCE_ENABLED = 'true'; });
  afterEach(() => {
    if (env === undefined) delete process.env.X_POST_ALLOWANCE_ENABLED;
    else process.env.X_POST_ALLOWANCE_ENABLED = env;
  });

  it('normalizes the actual root and conservatively reserves a late-resolving reply before posting', async () => {
    const { service, integration, root, reply, reserve, provider } = fixture();
    await expect(service.postSocial(integration, [root])).resolves.toBe('publish_workflow');
    await expect(service.postComment('X-root', undefined, integration, [reply])).resolves.toBe('publish_workflow');
    expect(reserve).toHaveBeenCalledWith('workspace', 'destination', 'publish_workflow', [
      { id: 'root', text: 'hello' },
      { id: 'reply', text: '(post:resolved-later)' },
    ]);
    expect(reserve.mock.invocationCallOrder[0]).toBeLessThan(provider.post.mock.invocationCallOrder[0]);
  });

  it('makes no provider call or media preparation if X cannot afford the complete thread', async () => {
    const { service, integration, root, reserve, provider, memo } = fixture();
    reserve.mockRejectedValueOnce(new Error('limit reached'));
    await expect(service.postSocial(integration, [root])).rejects.toThrow('limit reached');
    expect(provider.post).not.toHaveBeenCalled();
    expect(memo.updateMedia).not.toHaveBeenCalled();
  });

  it('leaves a parallel non-X destination and flag-off X unchanged', async () => {
    const nonX = fixture('facebook');
    await nonX.service.postSocial(nonX.integration, [nonX.root]);
    expect(nonX.provider.post).toHaveBeenCalledTimes(1);
    expect(nonX.reserve).not.toHaveBeenCalled();
    delete process.env.X_POST_ALLOWANCE_ENABLED;
    const x = fixture();
    await x.service.postSocial(x.integration, [x.root]);
    expect(x.provider.post).toHaveBeenCalledTimes(1);
    expect(x.reserve).not.toHaveBeenCalled();
  });
});
