import { XPostAllowance, estimateXPostCreate, xAllowance } from '../../libraries/nestjs-libraries/src/integrations/x-post-allowance';

type Row = { id: string; organizationId: string; credits: number; type: string; createdAt: Date };

const plan = (subscriptionTier = 'STANDARD', trial = false) => ({
  isTrailing: trial, allowTrial: false,
  subscription: { identifier: 'sub_fixture', subscriptionTier, isLifetime: false, deletedAt: null, createdAt: new Date('2026-12-31T10:00:00Z') },
});
const link = (id: string) => ({ id, text: 'Visit https://example.com' });
const plain = (id: string) => ({ id, text: 'No link today' });

function fixture() {
  const rows = new Map<string, Row>();
  const orgs = new Map([['workspace', plan()], ['separate', plan()]]);
  let queue = Promise.resolve();
  return {
    rows, orgs,
    meter: new XPostAllowance({
      $transaction: (work: (tx: any) => Promise<unknown>) => {
        // Exercise all store operations under a single serialized fake transaction.
        const result = queue.then(() => work({
          $queryRaw: jest.fn().mockResolvedValue(null),
          organization: { findUnique: ({ where }) => orgs.get(where.id) || null },
          credits: {
            findMany: ({ where }) => [...rows.values()].filter((r) => r.organizationId === where.organizationId && where.id.in.includes(r.id)),
            findUnique: ({ where }) => rows.get(where.id),
            aggregate: ({ where }) => ({
              _sum: { credits: [...rows.values()]
                .filter((r) => r.organizationId === where.organizationId
                  && where.OR.some((bucket) => r.type === bucket.type && (!bucket.createdAt || r.createdAt >= bucket.createdAt.gte)))
                .reduce((total, row) => total + row.credits, 0) },
            }),
            create: ({ data }: { data: Row }) => rows.set(data.id, data),
            createMany: ({ data }: { data: Row[] }) => data.forEach((r) => rows.set(r.id, r)),
            update: ({ where, data }) => Object.assign(rows.get(where.id)!, data),
            deleteMany: ({ where }) => {
              for (const row of rows.values()) {
                if (row.organizationId === where.organizationId && row.type === where.type && row.id.startsWith(where.id.startsWith)) rows.delete(row.id);
              }
            },
          },
        }));
        queue = result.then(() => undefined, () => undefined);
        return result;
      },
    } as any),
  };
}

describe('X create allowance', () => {
  beforeEach(() => jest.useFakeTimers().setSystemTime(new Date('2026-12-31T23:58:00Z')));
  afterEach(() => jest.useRealTimers());

  it('recognizes link text/bare domains, keeps plain posts cheaper, and reserves for future embedded links', () => {
    expect(estimateXPostCreate('A plain post')).toBe(15);
    for (const text of ['Visit https://test.invalid', 'Read example.com/foo', '(post:root-id)']) {
      expect(estimateXPostCreate(text)).toBe(200);
    }
  });

  it('uses trusted plan IDs and does not infer payment from an unknown workspace or local onboarding flags', () => {
    const now = new Date();
    expect(['STANDARD', 'TEAM', 'PRO', 'ULTIMATE'].map((tier) => xAllowance(plan(tier), now).limit))
      .toEqual([5000, 7000, Infinity, Infinity]);
    expect(xAllowance(plan('PRO', true), now)).toEqual(expect.objectContaining({ limit: 1000 }));
    expect(xAllowance(plan('LAUNCH_V1'), now).limit).toBe(0);
    expect(xAllowance(null, now).limit).toBe(0);
    expect(xAllowance(plan('PRO', true), new Date('2027-01-08T00:00:00Z')).limit).toBe(0);
    expect(xAllowance({ ...plan('PRO', true), allowTrial: true }, now).limit).toBe(0);
    expect(xAllowance({ ...plan('PRO'), subscription: { ...plan('PRO').subscription, identifier: null } }, now).limit).toBe(0);
  });

  it('denies a complete thread before sending either part when the combined writes exceed the remaining allowance', async () => {
    const { meter, rows } = fixture();
    const initial = Array.from({ length: 24 }, (_, i) => link(String(i)));
    await meter.reserve('workspace', 'a', 'initial', initial);
    await expect(meter.reserve('workspace', 'a', 'thread', [plain('root'), link('reply')])).rejects.toThrow('reached its X posting allowance');
    expect(rows.size).toBe(24);
    await meter.reserve('workspace', 'a', 'exact', [link('first')]);
    await expect(meter.reserve('workspace', 'a', 'over', [plain('first')])).rejects.toThrow('reached its X posting allowance');
  });

  it('shares one allowance across destinations, isolates other workspaces, and claims a retry only once', async () => {
    const { meter, rows } = fixture();
    const almost = Array.from({ length: 24 }, (_, i) => link(String(i)));
    await meter.reserve('workspace', 'a', 'initial', almost);
    const part = link('last');
    const parallel = await Promise.allSettled(['a', 'b'].map(async (destination) => {
      await meter.reserve('workspace', destination, 'race', [part]);
      await meter.claim('workspace', destination, 'race', part);
      return destination;
    }));
    const winners = parallel.filter((r): r is PromiseFulfilledResult<string> => r.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    await meter.reserve('workspace', winners[0].value, 'race', [part]);
    await expect(meter.claim('workspace', winners[0].value, 'race', part)).rejects.toThrow('may already have accepted');
    await meter.reserve('separate', 'a', 'race', [part]);
    expect(rows.size).toBe(26);
  });

  it('renews committed usage in January but protects an outstanding delayed reply across rollover', async () => {
    const { meter } = fixture();
    const old = Array.from({ length: 25 }, (_, i) => link(String(i)));
    await meter.reserve('workspace', 'dest', 'dec', old);
    for (const part of old.slice(0, -1)) await meter.claim('workspace', 'dest', 'dec', part);
    jest.setSystemTime(new Date('2027-01-01T00:03:00Z'));
    await expect(meter.reserve('workspace', 'new-dest', 'all', old)).rejects.toThrow('UTC calendar month');
    await meter.reserve('workspace', 'new-dest', 'new', old.slice(0, -1));
    await meter.claim('workspace', 'dest', 'dec', old.at(-1)!);
    await expect(meter.reserve('workspace', 'new-dest', 'another', [plain('extra')])).rejects.toThrow('UTC calendar month');
  });

  it('does not reset trial usage at month rollover, and leaves paid Pro and Ultimate unmetered', async () => {
    const { meter, rows, orgs } = fixture();
    orgs.set('workspace', plan('ULTIMATE', true));
    const trial = Array.from({ length: 5 }, (_, i) => link(String(i)));
    await meter.reserve('workspace', 'dest', 'trial', trial);
    for (const part of trial) await meter.claim('workspace', 'dest', 'trial', part);
    jest.setSystemTime(new Date('2027-01-01T00:03:00Z'));
    await expect(meter.reserve('workspace', 'dest', 'more', [plain('extra')])).rejects.toThrow('trial');
    for (const tier of ['PRO', 'ULTIMATE']) {
      orgs.set('workspace', plan(tier));
      await meter.reserve('workspace', 'dest', tier, trial);
      await meter.claim('workspace', 'dest', tier, trial[0]);
    }
    expect(rows.size).toBe(5);
  });

  it('counts standalone writes including automation and does not count a retry twice', async () => {
    const { meter, rows } = fixture();
    await meter.claim('workspace', 'dest', 'standalone:plug', link('plug'), true);
    await expect(meter.claim('workspace', 'dest', 'standalone:plug', link('plug'), true))
      .rejects.toThrow('may already have accepted');
    expect([...rows.values()].map((row) => row.credits)).toEqual([200]);
  });

  it('releases only held writes on a terminal failure, not ambiguous or completed writes or AI credits', async () => {
    const { meter, rows } = fixture();
    rows.set('image', { id: 'image', organizationId: 'workspace', createdAt: new Date(), credits: 10000, type: 'ai_images' });
    await meter.reserve('workspace', 'dest', 'thread', [plain('root'), link('reply')]);
    await meter.claim('workspace', 'dest', 'thread', plain('root'));
    await meter.releaseUnsent('workspace', 'dest', 'thread');
    expect([...rows.values()].map((row) => row.credits)).toEqual([10000, 15]);
  });
});
