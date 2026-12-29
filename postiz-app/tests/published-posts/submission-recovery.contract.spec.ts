import { readSubmissionStatus } from '@gitroom/helpers/utils/submission.status';
import { PublishingSubmissionService } from '@gitroom/nestjs-libraries/database/prisma/posts/publishing-submission.service';

const attemptId = 'attempt-1234567890';

function destination(id: string, overrides = {}) {
  return {
    integrationId: id, postId: 'post-' + id, generation: 1,
    providerState: 'READY', dispatched: false,
    post: { state: 'QUEUE', integration: {} },
    ...overrides,
  };
}

// Only persistence and workflow observations are fixtures. Exercise both ends
// of GET /posts/submissions/:attemptId, including the JSON boundary.
async function reconcile(...destinations: ReturnType<typeof destination>[]) {
  const prisma = { publishingSubmission: { findUnique: async () => ({ attemptId, destinations }) } };
  const workflow = { getHandle: () => ({ describe: async () => ({ status: { name: 'FAILED' } }) }) };
  const temporal = { client: { getRawClient: () => ({ workflow }) } };
  const service = new PublishingSubmissionService(prisma as any, {} as any, temporal as any);
  const result = await service.reconcile('org', attemptId);
  return readSubmissionStatus(JSON.parse(JSON.stringify(result)), {
    attemptId, destinationIds: destinations.map(d => d.integrationId),
  }).destinations;
}

it.each([
  { dispatched: false, post: { state: 'QUEUE', integration: { refreshNeeded: true } } },
  { dispatched: true, post: { state: 'ERROR', integration: { inBetweenSteps: true } } },
])('keeps a reconnecting destination locked ($post.state)', async row => {
  const [item] = await reconcile(destination('one', row));
  expect(item).toMatchObject({ state: 'reconnect-required', recoverability: 'locked' });
});

it('keeps attempt-wide dispatch locked when a pending destination needs reconnection', async () => {
  const rows = await reconcile(destination('one'), destination('two', {
    post: { state: 'QUEUE', integration: { refreshNeeded: true } },
  }));
  expect(rows.map(row => row.recoverability)).toEqual(['locked', 'locked']);
});

it('preserves verified actions, completed receipts and uncertain locks', async () => {
  const rows = await reconcile(
    destination('pending'),
    destination('closed', { dispatched: true }),
    destination('unknown', { providerState: 'UNCERTAIN', dispatched: true }),
    destination('published', { providerState: 'SUCCEEDED', dispatched: true,
      post: { state: 'PUBLISHED', integration: { refreshNeeded: true } } })
  );
  expect(rows.map(row => row.recoverability)).toEqual([
    'resume-dispatch', 'retry-before-provider', 'locked', 'complete',
  ]);
});

it('rejects unverified actions even with matching IDs', async () => {
  const [valid] = await reconcile(destination('one', { dispatched: true }));
  for (const changed of [
    { state: 'reconnect-required' }, { providerState: 'UNCERTAIN' },
    { workflowState: 'RUNNING' }, { postState: 'PUBLISHED' }, { recoverability: 'other' },
  ]) {
    expect(() => readSubmissionStatus(
      { submissionId: attemptId, destinations: [{ ...valid, ...changed }] },
      { attemptId, destinationIds: ['one'] }
    )).toThrow('remains locked');
  }
});
