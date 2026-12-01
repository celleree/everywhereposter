import {
  isLaunchOffer,
  type LaunchOffer,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';

export type CheckoutSelection = { offer: LaunchOffer; period: 'MONTHLY' | 'YEARLY' };

export function checkoutSelection(plan: unknown, period: unknown): CheckoutSelection | undefined {
  if (typeof plan !== 'string' || (period !== 'monthly' && period !== 'yearly')) return;

  const offer = 'LAUNCH_' + plan.toUpperCase();
  if (isLaunchOffer(offer)) {
    return { offer, period: period === 'yearly' ? 'YEARLY' : 'MONTHLY' };
  }
}
