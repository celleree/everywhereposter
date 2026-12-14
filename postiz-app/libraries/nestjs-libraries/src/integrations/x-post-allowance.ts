import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import twitter from 'twitter-text';
import { BadBody } from './social.abstract';

const PAID = 'x_post_create_paid_v1';
const TRIAL = 'x_post_create_trial_v1';
const RESERVED = 'x_post_create_reserved_v1';
// Milli-US dollars (1.5¢ = 15, 20¢ = 200). This is not a customer charge.
const PAID_ALLOWANCE: Record<string, number> = { STANDARD: 5000, TEAM: 7000 };
const TRIAL_ALLOWANCE = 1000;

export const isXPostAllowanceEnabled = () =>
  process.env.X_POST_ALLOWANCE_ENABLED === 'true';

export const xPostAllowanceContext = new AsyncLocalStorage<string>();

const hash = (id: string) => createHash('sha256').update(id).digest('hex');
const prefix = (org: string, destination: string, group: string) =>
  `xpost-v1:${hash(JSON.stringify([org, destination, group]))}:`;
const rowId = (org: string, destination: string, group: string, id: string) =>
  prefix(org, destination, group) + hash(id);
const problem = (message: string) => new BadBody('x', '{}', '{}', message);

export function estimateXPostCreate(text: string) {
  return /https?:\/\/[^\s]+|\(post:[\w-]+\)/iu.test(text) || twitter.extractUrls(text).length
    ? 200 : 15;
}

type Entitlements = {
  isTrailing: boolean;
  allowTrial: boolean;
  subscription: {
    subscriptionTier: string;
    identifier: string | null;
    isLifetime: boolean;
    createdAt: Date;
    deletedAt: Date | null;
  } | null;
};

export function xAllowance(
  org: Entitlements | null,
  now: Date
): { limit: number; type?: typeof TRIAL | typeof PAID; from?: Date } {
  const subscription = org?.subscription;
  if (!org || !subscription || subscription.deletedAt) return { limit: 0 };
  if (org.isTrailing) {
    // The default new-organization flags alone do not establish a Stripe trial.
    const elapsed = now.getTime() - subscription.createdAt.getTime();
    return !org.allowTrial && !subscription.isLifetime && subscription.identifier?.startsWith('sub_')
      && elapsed >= 0 && elapsed < 7 * 24 * 60 * 60 * 1000
      ? { limit: TRIAL_ALLOWANCE, type: TRIAL }
      : { limit: 0 };
  }
  if (subscription.isLifetime || !subscription.identifier?.startsWith('sub_')) return { limit: 0 };
  const tier = subscription.subscriptionTier;
  if (tier === 'PRO' || tier === 'ULTIMATE') return { limit: Infinity };
  const limit = PAID_ALLOWANCE[tier];
  return limit ? {
    limit,
    type: PAID,
    from: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
  } : { limit: 0 };
}

export class XPostAllowance {
  constructor(private readonly prisma: Pick<PrismaClient, '$transaction'>) {}

  private operation<T>(org: string, work: (tx: Prisma.TransactionClient) => Promise<T>) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${org}, 27360))::text`;
      return work(tx);
    }, { isolationLevel: 'ReadCommitted', maxWait: 3000, timeout: 5000 });
  }

  private async entitlement(tx: Prisma.TransactionClient, org: string, now: Date) {
    const row = await tx.organization.findUnique({
      where: { id: org },
      select: {
        isTrailing: true, allowTrial: true,
        subscription: { select: {
          subscriptionTier: true, identifier: true, isLifetime: true, deletedAt: true, createdAt: true,
        } },
      },
    });
    const allowance = xAllowance(row, now);
    if (!allowance.limit) {
      throw problem('X publishing does not have an allowance for this workspace’s current subscription.');
    }
    return allowance;
  }

  private async assertRemaining(
    tx: Prisma.TransactionClient, org: string, allowance: Awaited<ReturnType<XPostAllowance['entitlement']>>, additional: number,
  ) {
    const usage = await tx.credits.aggregate({
      where: { organizationId: org, OR: [
        { type: RESERVED },
        { type: allowance.type, ...(allowance.from ? { createdAt: { gte: allowance.from } } : {}) },
      ] },
      _sum: { credits: true },
    });
    if ((usage._sum.credits || 0) + additional > allowance.limit) {
      const when = allowance.type === TRIAL ? 'during this trial. Upgrade to publish more on X'
        : 'for this UTC calendar month. Try again next month';
      throw problem(`This workspace has reached its X posting allowance ${when}.`);
    }
  }

  async reserve(
    org: string, destination: string, group: string,
    parts: { id: string; text: string }[],
  ) {
    await this.operation(org, async (tx) => {
      const now = new Date();
      const allowance = await this.entitlement(tx, org, now);
      if (allowance.limit === Infinity) return;
      const desired = parts.map(({ id, text }) => ({
        id: rowId(org, destination, group, id),
        organizationId: org, credits: estimateXPostCreate(text),
        type: RESERVED, createdAt: now,
      }));
      const existing = await tx.credits.findMany({
        where: { organizationId: org, id: { in: desired.map(({ id }) => id) } },
      });
      if (existing.length) {
        if (existing.length !== desired.length ||
            desired.some((part) => !existing.some((entry) => entry.id === part.id && entry.credits >= part.credits))) {
          throw problem('This X publication changed after its allowance was reserved. Check the scheduled post before trying again.');
        }
        return;
      }
      await this.assertRemaining(tx, org, allowance, desired.reduce((sum, part) => sum + part.credits, 0));
      await tx.credits.createMany({ data: desired });
    });
  }

  async claim(
    org: string, destination: string, group: string, part: { id: string; text: string },
    standalone = false,
  ) {
    await this.operation(org, async (tx) => {
      const now = new Date();
      const id = rowId(org, destination, group, part.id);
      const row = await tx.credits.findUnique({ where: { id } });
      if (row && row.type !== RESERVED) {
        throw problem('X may already have accepted this post. Check X before attempting another publication.');
      }
      const allowance = await this.entitlement(tx, org, now);
      if (allowance.limit === Infinity && !row) return;
      const cost = estimateXPostCreate(part.text);
      if (!row && standalone) {
        await this.assertRemaining(tx, org, allowance, cost);
        await tx.credits.create({
          data: { id, organizationId: org, credits: cost, type: allowance.type!, createdAt: now },
        });
        return;
      }
      if (!row || row.credits < cost) {
        throw problem('This X post no longer matches its allowance reservation. Check the scheduled post before trying again.');
      }
      if (allowance.limit !== Infinity) await this.assertRemaining(tx, org, allowance, 0);
      await tx.credits.update({
        where: { id }, data: { type: allowance.type ?? PAID, createdAt: now },
      });
    });
  }

  async releaseUnsent(org: string, destination: string, group: string) {
    await this.operation(org, (tx) => tx.credits.deleteMany({
      where: { organizationId: org, type: RESERVED, id: { startsWith: prefix(org, destination, group) } },
    }));
  }
}
