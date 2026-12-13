import type { Redis } from 'ioredis';
import { previewHash } from './oauth-publishing-confirmation';

export const claudeReviewKey = (id: string) => 'claude-post-review:' + id;
const approvalKey = (id: string) => claudeReviewKey(id) + ':approved';
type Review = {
  grantId: string; organizationId: string; userId: string; expiresAt: number;
  preview: unknown; destinations: unknown;
};

export async function readClaudeReview(
  redis: Pick<Redis, 'get'>, id: string, userId: string, organizationId: string
) {
  const raw = await redis.get(claudeReviewKey(id));
  const review = raw ? JSON.parse(raw) as Review : null;
  return review && review.userId === userId && review.organizationId === organizationId &&
    review.expiresAt > Date.now() ? review : null;
}

export async function approveClaudeReview(
  redis: Pick<Redis, 'get' | 'set'>, id: string, userId: string, organizationId: string
) {
  const review = await readClaudeReview(redis, id, userId, organizationId);
  if (!review) return false;
  const ttl = Math.ceil((review.expiresAt - Date.now()) / 1000);
  if (ttl <= 0) return false;
  await redis.set(approvalKey(id), previewHash({
    grantId: review.grantId, organizationId, userId, previewHash: previewHash(review.preview),
  }), 'EX', ttl);
  return true;
}

export async function isClaudePostApproved(
  redis: Pick<Redis, 'get'>, id: string,
  expected: { grantId: string; organizationId: string; userId: string; previewHash: string }
) {
  return (await redis.get(approvalKey(id))) === previewHash(expected);
}
