import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { XPostAllowance } from '../../libraries/nestjs-libraries/src/integrations/x-post-allowance';

const testUrl = process.env.EP_SUBMISSION_TEST_DATABASE_URL;
const fixtureUrl = 'postgresql://isolated:isolated@127.0.0.1:55462/isolated';
if (testUrl && testUrl !== fixtureUrl) {
  throw new Error('X allowance tests require the isolated fixture URL on loopback port 55462.');
}

(testUrl ? describe : describe.skip)('X allowance with isolated PostgreSQL', () => {
  const first = new PrismaClient({ datasources: { db: { url: fixtureUrl } } });
  const second = new PrismaClient({ datasources: { db: { url: fixtureUrl } } });
  const org = randomUUID();
  const meterA = new XPostAllowance(first);
  const meterB = new XPostAllowance(second);

  beforeAll(async () => {
    await first.organization.create({
      data: {
        id: org, name: 'Isolated X allowance fixture',
        subscription: { create: {
          subscriptionTier: 'STANDARD', totalChannels: 5, identifier: 'sub_x_allowance_fixture', period: 'MONTHLY',
        } },
      },
    });
  });

  afterAll(async () => {
    await first.$transaction([
      first.credits.deleteMany({ where: { organizationId: org } }),
      first.subscription.deleteMany({ where: { organizationId: org } }),
      first.organization.deleteMany({ where: { id: org } }),
    ]);
    await Promise.all([first.$disconnect(), second.$disconnect()]);
  });

  it('serializes the last workspace allowance across two database connections', async () => {
    const text = 'https://example.com/fixture';
    await meterA.reserve(org, 'account-1', 'fixture', Array.from({length: 24}, (_, i) => ({ id: String(i), text })));
    const results = await Promise.allSettled([
      meterA.reserve(org, 'account-1', 'attempt-1', [{ id: 'last', text }]),
      meterB.reserve(org, 'account-2', 'attempt-2', [{ id: 'last', text }]),
    ]);
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(results.find(({ status }) => status === 'rejected')).toMatchObject({ reason: { message: expect.stringContaining('allowance') } });
    const usage = await first.credits.aggregate({ where: { organizationId: org }, _sum: { credits: true } });
    expect(usage._sum.credits).toBe(5000);
  });
});
