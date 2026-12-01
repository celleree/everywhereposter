export const dynamic = 'force-dynamic';
import { checkoutSelection } from '@gitroom/frontend/components/billing/checkout-selection';
import { BillingComponent } from '@gitroom/frontend/components/billing/billing.component';
import { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';
export const metadata: Metadata = {
  title: 'EverywherePoster Billing',
  description: '',
};
type BillingSearchParams = { plan?: string | string[]; period?: string | string[] };

export default async function Page({ searchParams }: { searchParams: Promise<BillingSearchParams> }) {
  if (!isBillingEnabled()) {
    const selection = await searchParams;
    if (checkoutSelection(selection.plan, selection.period)) {
      return (
        <div className="p-[24px]">
          <h1 className="text-[24px] font-bold">Checkout is currently unavailable</h1>
          <p className="my-[12px]">Please try again later.</p>
          <a className="underline" href="https://everywhereposter.com/pricing/">Back to pricing</a>
        </div>
      );
    }
    redirect('/launches');
  }

  return (
    <div className="bg-newBgColorInner flex-1 flex-col flex p-[20px] gap-[12px]">
      <BillingComponent walletAvailable={/^(sk|rk)_test_/.test(process.env.STRIPE_SECRET_KEY || '')} />
    </div>
  );
}
