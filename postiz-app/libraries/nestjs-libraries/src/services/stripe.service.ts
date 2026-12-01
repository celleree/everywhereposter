import Stripe from 'stripe';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { LaunchCheckoutAttempt, Organization, Prisma, User } from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import { SubscriptionService } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { OrganizationService } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { BillingSubscribeDto } from '@gitroom/nestjs-libraries/dtos/billing/billing.subscribe.dto';
import { groupBy } from 'lodash';
import { isLaunchOffer, launchOfferForChannels, launchOffers, planDetails, pricing, purchasePlans } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { TrackService } from '@gitroom/nestjs-libraries/track/track.service';
import { UsersService } from '@gitroom/nestjs-libraries/database/prisma/users/users.service';
import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || 'sk_nothing');
const launchRequestOptions = { timeout: 10000, maxNetworkRetries: 0 };
// Stripe retains v1 idempotency keys for at least 24h. Leave a full hour for
// request latency/clock margin; an empty list never releases an uncertain POST.
const launchRetryWindowMs = 23 * 60 * 60 * 1000;
const launchCheckoutOwner = 'everywhereposter-launch-v1';
const launchQuizCouponId = 'ep_plan_quiz_15_once';
const canonicalJson = (value: any): string => JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const launchFingerprint = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const providerId = (value: any): string | undefined => typeof value === 'string' ? value : value?.id;

@Injectable()
export class StripeService {
  constructor(
    private _subscriptionService: SubscriptionService,
    private _organizationService: OrganizationService,
    private _userService: UsersService,
    private _trackService: TrackService
  ) {}

  private assertBillingEnabled() {
    if (!isBillingEnabled()) {
      throw new ServiceUnavailableException('Billing is disabled');
    }
  }

  private async assertSaleEligible(organizationId: string, body: BillingSubscribeDto) {
    const current = await this._subscriptionService.getSubscription(organizationId);
    if (current?.isLifetime) throw new ForbiddenException('Lifetime subscriptions cannot purchase an ordinary subscription');
    const legacy = ['STANDARD', 'TEAM', 'PRO', 'ULTIMATE'].includes(current?.subscriptionTier || '');
    if (body.billing !== 'LAUNCH_V1' && !legacy) {
      throw new ForbiddenException('This subscription is available only to existing legacy subscribers');
    }
    if (body.billing === 'LAUNCH_V1' && legacy) {
      throw new ForbiddenException('Legacy subscription conversion requires an explicit migration');
    }
    if (body.launchOffer !== undefined && (body.billing !== 'LAUNCH_V1' || !isLaunchOffer(body.launchOffer))) {
      throw new ForbiddenException('Invalid launch offer');
    }
    if (body.billing === 'LAUNCH_V1') {
      if (!current && !body.launchOffer) throw new ForbiddenException('Select a current launch offer');
      if (current) {
        const validCohort = current.subscriptionTier === 'LAUNCH_V1' &&
          (body.launchOffer ? launchOfferForChannels(current.totalChannels) === body.launchOffer : current.totalChannels === 0);
        if (!validCohort) throw new ForbiddenException('Existing subscriptions retain their current offer');
      }
    }
    if (body.promoCode !== undefined && body.promoCode !== '' &&
        (body.billing !== 'LAUNCH_V1' || !body.launchOffer || current)) {
      throw new ForbiddenException('This offer code is only available for a first Launch purchase');
    }
  }

  private normalizedLaunchPromoCode(value?: string) {
    if (value === undefined || value.trim() === '') return undefined;
    const normalized = value.trim().toUpperCase();
    if (normalized !== 'PLANQUIZ15') throw new BadRequestException('Offer code is invalid');
    return normalized;
  }

  private async assertLaunchQuizCoupon(price: Stripe.Price) {
    let coupon: Stripe.Coupon;
    try {
      coupon = await stripe.coupons.retrieve(launchQuizCouponId, { expand: ['applies_to'] }, launchRequestOptions);
    } catch (_error) {
      throw new ServiceUnavailableException('The approved offer code is not configured');
    }
    const productIds = coupon.applies_to?.products || [];
    if (!coupon.valid || coupon.id !== launchQuizCouponId || coupon.percent_off !== 15 ||
        coupon.amount_off !== null || coupon.duration !== 'once' || coupon.duration_in_months !== null ||
        !productIds.includes(providerId(price.product) || '')) {
      throw new ServiceUnavailableException('The approved offer code is not configured');
    }
  }

  private launchLookupKey(period: 'MONTHLY' | 'YEARLY', offer?: string) {
    const version = isLaunchOffer(offer) ? 'v2_' + launchOffers[offer].label.toLowerCase() : 'v1';
    return `everywhereposter_launch_${version}_${period.toLowerCase()}`;
  }

  private validLaunchPrice(price: Stripe.Price, period: 'MONTHLY' | 'YEARLY', offer?: string) {
    if (offer !== undefined && !isLaunchOffer(offer)) return false;
    const monthly = period === 'MONTHLY';
    const plan = planDetails(offer ?? 'LAUNCH_V1');
    return price.currency === 'usd' && price.type === 'recurring' &&
      price.unit_amount === (monthly ? plan.month_price : plan.year_price) * 100 &&
      price.recurring?.interval === (monthly ? 'month' : 'year') &&
      price.recurring?.interval_count === 1 && price.billing_scheme === 'per_unit' &&
      (!offer || (price.recurring.usage_type === 'licensed' && price.transform_quantity === null)) &&
      price.lookup_key === this.launchLookupKey(period, offer) &&
      price.metadata?.plan_version === (offer ? 'LAUNCH_V2' : 'LAUNCH_V1');
  }

  private async launchPrice(period: 'MONTHLY' | 'YEARLY', offer?: string, bounded = false) {
    const lookupKey = this.launchLookupKey(period, offer);
    const query = { active: true, lookup_keys: [lookupKey], limit: 2 };
    const prices = bounded ? await stripe.prices.list(query, launchRequestOptions) : await stripe.prices.list(query);
    if (prices.data.length !== 1 || !prices.data[0].active || !this.validLaunchPrice(prices.data[0], period, offer)) {
      throw new ServiceUnavailableException('The approved launch price is not configured');
    }
    return prices.data[0];
  }

  private assertLaunchContract(subscription: Stripe.Subscription) {
    const items = subscription.items?.data || [];
    const launchPrice = items.some(item => ['LAUNCH_V1', 'LAUNCH_V2'].includes(item.price.metadata?.plan_version) || item.price.lookup_key?.startsWith('everywhereposter_launch_'));
    if (subscription.metadata.billing !== 'LAUNCH_V1' && !launchPrice) return;
    if (subscription.metadata.billing !== 'LAUNCH_V1') throw new ForbiddenException('Launch price requires launch subscription metadata');
    const period = subscription.metadata.period;
    if ((period !== 'MONTHLY' && period !== 'YEARLY') || subscription.items?.has_more || items.length !== 1 ||
        items[0].quantity !== 1 || !this.validLaunchPrice(items[0].price, period, subscription.metadata.launchOffer)) {
      throw new ForbiddenException('Subscription does not match the approved launch price');
    }
  }

  validateRequest(rawBody: Buffer, signature: string, endpointSecret: string) {
    return stripe.webhooks.constructEvent(rawBody, signature, endpointSecret);
  }

  async checkValidCard(
    event:
      | Stripe.CustomerSubscriptionCreatedEvent
      | Stripe.CustomerSubscriptionUpdatedEvent
  ) {
    if (!isBillingEnabled()) {
      return true;
    }

    if (event.data.object.status === 'incomplete') {
      return false;
    }

    const getOrgFromCustomer =
      await this._organizationService.getOrgByCustomerId(
        event.data.object.customer as string
      );

    if (!getOrgFromCustomer?.allowTrial) {
      return true;
    }

    console.log('Checking card');

    const paymentMethods = await stripe.paymentMethods.list({
      customer: event.data.object.customer as string,
    });

    // find the last one created
    const latestMethod = paymentMethods.data.reduce(
      (prev, current) => {
        if (prev.created < current.created) {
          return current;
        }
        return prev;
      },
      { created: -100 } as Stripe.PaymentMethod
    );

    if (!latestMethod.id) {
      return false;
    }

    try {
      const paymentIntent = await stripe.paymentIntents.create({
        amount: 100,
        currency: 'usd',
        payment_method: latestMethod.id,
        customer: event.data.object.customer as string,
        automatic_payment_methods: {
          allow_redirects: 'never',
          enabled: true,
        },
        capture_method: 'manual', // Authorize without capturing
        confirm: true, // Confirm the PaymentIntent
      });

      if (paymentIntent.status !== 'requires_capture') {
        console.error('Cant charge');
        await stripe.paymentMethods.detach(paymentMethods.data[0].id);
        await stripe.subscriptions.cancel(event.data.object.id as string);
        return false;
      }

      await stripe.paymentIntents.cancel(paymentIntent.id as string);
      return true;
    } catch (err) {
      try {
        await stripe.paymentMethods.detach(paymentMethods.data[0].id);
        await stripe.subscriptions.cancel(event.data.object.id as string);
      } catch (err) {
        /*dont do anything*/
      }
      return false;
    }
  }

  private async currentCustomerSubscriptions(customer: string, complete = false) {
    const history = await stripe.subscriptions.list({ customer, status: 'all', limit: 100 },
      { timeout: 10000, maxNetworkRetries: 0 });
    if (history.has_more || (complete && (history.has_more !== false || !Array.isArray(history.data)))) {
      throw new ServiceUnavailableException('Subscription history is incomplete');
    }
    return history.data;
  }

  private async currentLaunchForPeriodChange(customer: string, offer?: string) {
    const history = await this.currentCustomerSubscriptions(customer, true);
    const live = history.filter(sub => !['canceled', 'incomplete_expired'].includes(sub.status));
    const current = live[0];
    if (live.length !== 1 || current.customer !== customer || !['active', 'trialing'].includes(current.status) ||
        current.metadata?.service !== 'gitroom' || current.metadata.billing !== 'LAUNCH_V1' ||
        current.metadata.launchOffer !== offer) {
      throw new ConflictException('Current subscription does not match this offer');
    }
    this.assertLaunchContract(current);
    return current;
  }

  private assertNoLiveSubscriptions(history: Stripe.Subscription[], customer: string) {
    if (history.some(sub => providerId(sub.customer) !== customer ||
      !['canceled', 'incomplete_expired'].includes(sub.status))) {
      throw new ConflictException('A subscription exists or its settlement is pending; refresh billing');
    }
  }

  private async launchCustomer(organizationId: string, userId: string) {
    let binding = await this._subscriptionService.getLaunchCustomer(organizationId);
    if (!binding) throw new ConflictException('Billing organization is unavailable');
    if (!binding.paymentId) {
      // Only this immutable metadata participates in customer idempotency. An
      // orphaned race loser can never receive a Checkout request.
      const customer = await stripe.customers.create({ metadata: { service: 'gitroom', organizationId } },
        { ...launchRequestOptions, idempotencyKey: `launch-customer:${organizationId}` });
      binding = await this._subscriptionService.bindLaunchCustomer(organizationId, customer.id);
    }
    const customer = binding.paymentId!;
    const user = await this._userService.getUserById(userId);
    // Contact synchronization is optional; it cannot change the canonical ID.
    try {
      await stripe.customers.update(customer, {
        email: user.email.includes('@') ? user.email : `${user.email}@postiz.com`,
      }, launchRequestOptions);
    } catch (_error) {}
    return { customer, allowTrial: binding.allowTrial };
  }

  private launchParameters(id: string, mode: 'hosted' | 'custom', customer: string,
    price: string, body: BillingSubscribeDto, userId: string, ud: string, allowTrial: boolean) {
    const { promoCode: _promoCode, ...subscriptionMetadata } = body;
    const isUtm = body.utm ? `&utm_source=${body.utm}` : '';
    const success = process.env['FRONTEND_URL'] + `/launches?onboarding=true&check=${id}${isUtm}`;
    // JSON round-trip drops absent tracking fields before persisting/fingerprinting.
    return JSON.parse(JSON.stringify({
      ui_mode: mode, customer, client_reference_id: id, mode: 'subscription',
      ...(mode === 'custom' ? { return_url: success } : {
        success_url: success, cancel_url: process.env['FRONTEND_URL'] + `/billing?cancel=true${isUtm}`,
      }),
      payment_method_collection: 'always', payment_method_types: ['card'],
      ...(!this.normalizedLaunchPromoCode(body.promoCode) ? { allow_promotion_codes: false } : {}),
      line_items: [{ price, quantity: 1 }],
      ...(this.normalizedLaunchPromoCode(body.promoCode) ? { discounts: [{ coupon: launchQuizCouponId }] } : {}),
      subscription_data: { ...(allowTrial ? { trial_period_days: 7 } : {}),
        metadata: { ...subscriptionMetadata, service: 'gitroom', billing: 'LAUNCH_V1', userId, uniqueId: id, ud } },
      metadata: { service: launchCheckoutOwner, launchAttemptId: id,
        ...(body.datafast_session_id && body.datafast_visitor_id ? {
          datafast_session_id: body.datafast_session_id, datafast_visitor_id: body.datafast_visitor_id,
        } : {}) },
    })) as Stripe.Checkout.SessionCreateParams;
  }

  private launchParametersFor(attempt: LaunchCheckoutAttempt) {
    if (launchFingerprint(attempt.parameters) !== attempt.requestFingerprint) {
      throw new ConflictException('Checkout request identity requires reconciliation');
    }
    return attempt.parameters as unknown as Stripe.Checkout.SessionCreateParams;
  }

  private assertLaunchLease(attempt: LaunchCheckoutAttempt) {
    // Do not dispatch a new provider mutation near the end of this short lease.
    if (!attempt.leaseUntil || attempt.leaseUntil.getTime() - Date.now() < 15000) {
      throw new ConflictException('Checkout ownership expired; retry shortly');
    }
  }

  private hasNoCheckoutRecovery(session: Stripe.Checkout.Session) {
    const policy = session.after_expiration;
    // Missing metadata is not proof that an expired link cannot be recovered.
    return policy === null || policy?.recovery === null || policy?.recovery?.enabled === false;
  }

  private async launchSessionId(attempt: LaunchCheckoutAttempt, subscriptions: Stripe.Subscription[]) {
    const history = await stripe.checkout.sessions.list({ customer: attempt.customerId, limit: 100 }, launchRequestOptions);
    if (history.has_more !== false || !Array.isArray(history.data)) {
      throw new ServiceUnavailableException('Checkout history is incomplete');
    }
    const owned = history.data.filter(s => s.client_reference_id === attempt.id || s.metadata?.launchAttemptId === attempt.id);
    if (owned.length > 1 || (attempt.sessionId && owned.some(s => s.id !== attempt.sessionId))) {
      throw new ConflictException('Multiple checkout identities require reconciliation');
    }
    for (const session of history.data) {
      if (session.mode === 'payment' || session.mode === 'setup') continue;
      if (session.mode !== 'subscription' || providerId(session.customer) !== attempt.customerId) {
        throw new ConflictException('Unknown checkout history requires reconciliation');
      }
      if (session.id === attempt.sessionId || owned.includes(session)) continue;
      if (session.status === 'expired' && this.hasNoCheckoutRecovery(session)) continue;
      const settled = session.status === 'complete' && subscriptions.some(sub =>
        sub.id === providerId(session.subscription) && providerId(sub.customer) === attempt.customerId &&
        ['canceled', 'incomplete_expired'].includes(sub.status));
      if (!settled) throw new ConflictException('An unknown checkout or settlement requires reconciliation');
    }
    return attempt.sessionId || owned[0]?.id;
  }

  private async verifiedLaunchSession(attempt: LaunchCheckoutAttempt, id: string) {
    const session = await stripe.checkout.sessions.retrieve(id, { expand: ['line_items.data.price'] }, launchRequestOptions);
    const params = this.launchParametersFor(attempt);
    const period = params.subscription_data?.metadata?.period as 'MONTHLY' | 'YEARLY';
    const hasExpectedCoupon = !!params.discounts?.some(discount => discount.coupon === launchQuizCouponId);
    const items = session.line_items;
    if (session.id !== id || (attempt.sessionId && session.id !== attempt.sessionId) ||
        session.mode !== 'subscription' || providerId(session.customer) !== attempt.customerId ||
        session.ui_mode !== params.ui_mode || session.client_reference_id !== attempt.id ||
        session.metadata?.service !== launchCheckoutOwner || session.metadata?.launchAttemptId !== attempt.id ||
        session.metadata?.requestFingerprint !== attempt.requestFingerprint ||
        !['MONTHLY', 'YEARLY'].includes(period) || !['open', 'complete', 'expired'].includes(session.status || '') ||
        !items || items.has_more !== false || items.data.length !== 1 || items.data[0].quantity !== 1 ||
        !items.data[0].price || items.data[0].price.id !== params.line_items?.[0].price ||
        !this.validLaunchPrice(items.data[0].price, period, params.subscription_data?.metadata?.launchOffer as string | undefined) ||
        (hasExpectedCoupon ? session.allow_promotion_codes !== undefined && session.allow_promotion_codes !== null
          : ![false, null].includes(session.allow_promotion_codes)) ||
        session.payment_method_collection !== 'always' || session.payment_method_types.length !== 1 ||
        session.payment_method_types[0] !== 'card' || !this.hasNoCheckoutRecovery(session)) {
      throw new ConflictException('Checkout does not match its approved immutable request');
    }
    const discounts = session.discounts || [];
    if ((hasExpectedCoupon && (discounts.length !== 1 || providerId(discounts[0]?.coupon) !== launchQuizCouponId)) ||
        (!hasExpectedCoupon && discounts.length !== 0)) {
      throw new ConflictException('Checkout discount does not match its approved immutable request');
    }
    return session;
  }

  private async closeTerminalLaunch(attempt: LaunchCheckoutAttempt, session: Stripe.Checkout.Session) {
    if (session.status === 'complete') {
      attempt = await this._subscriptionService.transitionLaunchCheckout(attempt, [attempt.state],
        { state: 'SETTLEMENT_PENDING', sessionId: session.id });
    } else if (session.status !== 'expired') {
      throw new ConflictException('Checkout expiration is pending; retry shortly');
    }
    const current = await this.currentCustomerSubscriptions(attempt.customerId, true);
    this.assertNoLiveSubscriptions(current, attempt.customerId);
    // Completion is never inferred to be harmless from an empty subscription list.
    if (session.status === 'complete' && !current.some(sub => sub.id === providerId(session.subscription))) {
      throw new ConflictException('Checkout settlement is pending; refresh billing');
    }
    await this._subscriptionService.transitionLaunchCheckout(attempt, [attempt.state], { state: 'CLOSED', sessionId: session.id });
  }

  private async launchCheckout(mode: 'hosted' | 'custom', ud: string, organizationId: string,
    userId: string, body: BillingSubscribeDto, allowTrial: boolean) {
    await this.assertSaleEligible(organizationId, body);
    const promoCode = this.normalizedLaunchPromoCode(body.promoCode);
    const price = await this.launchPrice(body.period, body.launchOffer, true);
    if (promoCode) await this.assertLaunchQuizCoupon(price);
    const binding = await this.launchCustomer(organizationId, userId);
    if (allowTrial && !binding.allowTrial) throw new ConflictException('Trial eligibility changed; refresh billing');
    for (let round = 0; round < 2; round++) {
      const id = randomUUID();
      const parameters = this.launchParameters(id, mode, binding.customer, price.id, body, userId, ud, allowTrial);
      let attempt = await this._subscriptionService.claimLaunchCheckout(organizationId, binding.customer, {
        id, operationKey: `launch-checkout:${id}`, parameters: parameters as unknown as Prisma.InputJsonObject,
        requestFingerprint: launchFingerprint(parameters), allowTrial,
      }, randomUUID());
      try {
        const saved = this.launchParametersFor(attempt);
        const subscriptions = await this.currentCustomerSubscriptions(binding.customer, true);
        let sessionId = await this.launchSessionId(attempt, subscriptions);
        if (!sessionId) {
          this.assertNoLiveSubscriptions(subscriptions, binding.customer);
          if (saved.ui_mode !== mode || saved.subscription_data?.metadata?.period !== body.period ||
              saved.line_items?.[0].price !== price.id || Boolean(saved.subscription_data?.trial_period_days) !== allowTrial) {
            throw new ConflictException('A different checkout request is unresolved; resume it before changing selection');
          }
          if (attempt.state !== 'PREPARED' && (!attempt.firstDispatchedAt ||
              Date.now() - attempt.firstDispatchedAt.getTime() >= launchRetryWindowMs)) {
            await this._subscriptionService.transitionLaunchCheckout(attempt, [attempt.state], { state: 'REVIEW' });
            throw new ConflictException('Checkout outcome is uncertain beyond the retry window; reconciliation required');
          }
          this.assertLaunchLease(attempt);
          if (attempt.state === 'PREPARED') {
            attempt = await this._subscriptionService.transitionLaunchCheckout(attempt, ['PREPARED'],
              { state: 'DISPATCHED', firstDispatchedAt: new Date(Date.now()) });
          }
          // Both the key and every POST parameter survive response loss/restart.
          const created = await stripe.checkout.sessions.create({ ...saved,
            metadata: { ...saved.metadata, requestFingerprint: attempt.requestFingerprint } },
            { ...launchRequestOptions, idempotencyKey: attempt.operationKey });
          if (!created.id) throw new ConflictException('Checkout response is incomplete; retry shortly');
          attempt = await this._subscriptionService.transitionLaunchCheckout(attempt, [attempt.state], { sessionId: created.id });
          sessionId = created.id;
        }
        let session = await this.verifiedLaunchSession(attempt, sessionId);
        if (!attempt.sessionId) {
          attempt = await this._subscriptionService.transitionLaunchCheckout(attempt, [attempt.state], { sessionId: session.id });
        }
        if (session.status !== 'open') {
          await this.closeTerminalLaunch(attempt, session);
          continue;
        }
        this.assertNoLiveSubscriptions(subscriptions, binding.customer);
        const sameSelection = saved.subscription_data?.metadata?.period === body.period &&
          saved.subscription_data?.metadata?.launchOffer === body.launchOffer &&
          Boolean(saved.discounts?.some(discount => discount.coupon === launchQuizCouponId)) === Boolean(promoCode);
        if (attempt.state === 'SETTLEMENT_PENDING' || saved.ui_mode !== mode ||
            Boolean(saved.subscription_data?.trial_period_days) !== allowTrial ||
            (sameSelection && saved.line_items?.[0].price !== price.id)) {
          throw new ConflictException('Checkout mode or contract changed; the existing session must finish or expire');
        }
        if (!sameSelection || attempt.state === 'EXPIRING') {
          this.assertLaunchLease(attempt);
          attempt = await this._subscriptionService.transitionLaunchCheckout(attempt, [attempt.state], { state: 'EXPIRING' });
          try {
            await stripe.checkout.sessions.expire(session.id, {},
              { ...launchRequestOptions, idempotencyKey: `launch-expire:${attempt.id}` });
          } catch (_error) {
            // Completion or response loss may win. Only a fresh terminal read
            // and subscription recheck can release this attempt's unique lane.
          }
          session = await this.verifiedLaunchSession(attempt, session.id);
          if (session.status === 'complete') {
            await this._subscriptionService.transitionLaunchCheckout(attempt, ['EXPIRING'], { state: 'SETTLEMENT_PENDING' });
            throw new ConflictException('Checkout completed before replacement; refresh billing');
          }
          await this.closeTerminalLaunch(attempt, session);
          continue;
        }
        attempt = await this._subscriptionService.transitionLaunchCheckout(attempt, [attempt.state], { state: 'OPEN' });
        if (mode === 'custom' && session.client_secret) return { client_secret: session.client_secret };
        if (mode === 'hosted' && session.url?.startsWith('https://checkout.stripe.com/')) return { url: session.url };
        throw new ConflictException('Checkout response is incomplete; retry shortly');
      } finally {
        // Release only this request's lease, never the unresolved attempt.
        await this._subscriptionService.releaseLaunchCheckout(attempt);
      }
    }
    throw new ConflictException('Checkout state changed; retry shortly');
  }

  private async reconcileLaunchEvent(event: Stripe.CustomerSubscriptionCreatedEvent | Stripe.CustomerSubscriptionUpdatedEvent | Stripe.CustomerSubscriptionDeletedEvent) {
    if (!isBillingEnabled()) return;
    const customer = event.data.object.customer as string;
    return this._subscriptionService.reconcileLaunchSubscription(customer, async () => {
      // Old event payloads may describe a recovered, cancelled, or superseded
      // subscription. Read the customer's complete current state under the lock.
      const history = await this.currentCustomerSubscriptions(customer);
      const candidates = history.filter(subscription => this.isLaunchSubscription(subscription) &&
        ['active', 'trialing', 'past_due'].includes(subscription.status));
      if (candidates.length > 1) throw new ServiceUnavailableException('Launch subscription state is ambiguous');
      const current = candidates[0];
      if (!current) return null;
      if (current.customer !== customer || current.metadata.service !== 'gitroom' || !current.metadata.uniqueId) {
        throw new ForbiddenException('Launch subscription identity does not match');
      }
      this.assertLaunchContract(current);
      if (!(await this.checkValidCard({ ...event, data: { object: current } } as Stripe.CustomerSubscriptionUpdatedEvent))) {
        throw new ServiceUnavailableException('Launch card validation has not completed');
      }
      const offer = current.metadata.launchOffer;
      return { status: current.status, identifier: current.metadata.uniqueId,
        totalChannels: isLaunchOffer(offer) ? launchOffers[offer].channels : 0,
        period: current.metadata.period as 'MONTHLY' | 'YEARLY', cancelAt: current.cancel_at };
    });
  }

  async createSubscription(event: Stripe.CustomerSubscriptionCreatedEvent) {
    this.assertLaunchContract(event.data.object);
    if (event.data.object.metadata.billing === 'LAUNCH_V1') return this.reconcileLaunchEvent(event);
    const {
      uniqueId,
      billing,
      period,
    } = event.data.object.metadata as {
      billing: 'STANDARD' | 'PRO' | 'TEAM' | 'ULTIMATE' | 'LAUNCH_V1';
      period: 'MONTHLY' | 'YEARLY';
      uniqueId: string;
    };

    try {
      const check = await this.checkValidCard(event);
      if (!check) {
        return { ok: false };
      }
    } catch (err) {
      return { ok: false };
    }

    return this._subscriptionService.createOrUpdateSubscription(
      event.data.object.status !== 'active',
      uniqueId,
      event.data.object.customer as string,
      pricing[billing].channel!,
      billing,
      period,
      event.data.object.cancel_at,
      undefined, undefined, undefined,
      async () => !(await this.currentCustomerSubscriptions(event.data.object.customer as string))
        .some(subscription => this.isLaunchSubscription(subscription))
    );
  }
  async updateSubscription(event: Stripe.CustomerSubscriptionUpdatedEvent) {
    this.assertLaunchContract(event.data.object);
    if (event.data.object.metadata.billing === 'LAUNCH_V1') return this.reconcileLaunchEvent(event);
    const {
      uniqueId,
      billing,
      period,
    } = event.data.object.metadata as {
      billing: 'STANDARD' | 'PRO' | 'TEAM' | 'ULTIMATE' | 'LAUNCH_V1';
      period: 'MONTHLY' | 'YEARLY';
      uniqueId: string;
    };

    const check = await this.checkValidCard(event);
    if (!check) {
      return { ok: false };
    }

    return this._subscriptionService.createOrUpdateSubscription(
      event.data.object.status !== 'active',
      uniqueId,
      event.data.object.customer as string,
      pricing[billing].channel!,
      billing,
      period,
      event.data.object.cancel_at,
      undefined, undefined, undefined,
      async () => !(await this.currentCustomerSubscriptions(event.data.object.customer as string))
        .some(subscription => this.isLaunchSubscription(subscription))
    );
  }

  async deleteSubscription(event: Stripe.CustomerSubscriptionDeletedEvent) {
    if (this.isLaunchSubscription(event.data.object)) return this.reconcileLaunchEvent(event);
    await this._subscriptionService.deleteSubscription(
      event.data.object.customer as string,
      true
    );
  }

  async createOrGetCustomer(organization: Organization) {
    this.assertBillingEnabled();
    if (organization.paymentId) {
      return organization.paymentId;
    }

    const users = await this._organizationService.getTeam(organization.id);
    const customer = await stripe.customers.create({
      email: users.users[0].user.email.indexOf('@') > -1 ? users.users[0].user.email : `${users.users[0].user.email}@postiz.com`,
      name: organization.name,
    });
    const canonical = await this._subscriptionService.bindLaunchCustomer(
      organization.id,
      customer.id
    );
    return canonical.paymentId!;
  }

  async getPackages(organizationId: string) {
    const sub = await this._subscriptionService.getSubscription(organizationId);
    if (!sub || sub.subscriptionTier === 'LAUNCH_V1') {
      const plans = purchasePlans(sub?.subscriptionTier, sub?.totalChannels);
      const items = plans.map(([key, plan]) => ({ name: isLaunchOffer(key) ? launchOffers[key].label : 'Launch', plan }));
      return {
        month: items.map(({ name, plan }) => ({ name, recurring: 'month', price: plan.month_price })),
        year: items.map(({ name, plan }) => ({ name, recurring: 'year', price: plan.year_price })),
      };
    }
    const products = await stripe.prices.list({
      active: true,
      expand: ['data.tiers', 'data.product'],
      lookup_keys: [
        'standard_monthly',
        'standard_yearly',
        'pro_monthly',
        'pro_yearly',
      ],
    });

    const productsList = groupBy(
      products.data.map((p) => ({
        name: (p.product as Stripe.Product)?.name,
        recurring: p?.recurring?.interval!,
        price: p?.tiers?.[0]?.unit_amount! / 100,
      })),
      'recurring'
    );

    return { ...productsList };
  }

  async prorate(organizationId: string, body: BillingSubscribeDto) {
    this.assertBillingEnabled();
    const org = await this._organizationService.getOrgById(organizationId);
    await this.assertSaleEligible(organizationId, body);
    const priceData = pricing[body.billing];
    const findPrice = body.billing === 'LAUNCH_V1'
      ? await this.launchPrice(body.period, body.launchOffer)
      : await (async () => {
    const allProducts = await stripe.products.list({
      active: true,
      expand: ['data.prices'],
    });

    const findProduct =
      allProducts.data.find(
        (product) => product.name.toUpperCase() === body.billing.toUpperCase()
      ) ||
      (await stripe.products.create({
        active: true,
        name: body.billing,
      }));

    const pricesList = await stripe.prices.list({
      active: true,
      product: findProduct!.id,
    });

    const findPrice =
      pricesList.data.find(
        (p) =>
          p?.recurring?.interval?.toLowerCase() ===
            (body.period === 'MONTHLY' ? 'month' : 'year') &&
          p?.nickname === body.billing + ' ' + body.period &&
          p?.unit_amount ===
            (body.period === 'MONTHLY'
              ? priceData.month_price
              : priceData.year_price) *
              100
      ) ||
      (await stripe.prices.create({
        active: true,
        product: findProduct!.id,
        currency: 'usd',
        nickname: body.billing + ' ' + body.period,
        unit_amount:
          (body.period === 'MONTHLY'
            ? priceData.month_price
            : priceData.year_price) * 100,
        recurring: {
          interval: body.period === 'MONTHLY' ? 'month' : 'year',
        },
      }));
    return findPrice;
    })();
    const customer = await this.createOrGetCustomer(org!);

    const proration_date = Math.floor(Date.now() / 1000);

    const currentUserSubscription = body.billing === 'LAUNCH_V1'
      ? { data: [await this.currentLaunchForPeriodChange(customer, body.launchOffer)] }
      : { data: (await stripe.subscriptions.list({ customer, status: 'all' })).data
          .filter(sub => sub.status === 'active' || sub.status === 'trialing') };

    try {
      const price = await stripe.invoices.createPreview({
        customer,
        subscription: currentUserSubscription?.data?.[0]?.id,
        subscription_details: {
          proration_behavior: 'create_prorations',
          billing_cycle_anchor: 'now',
          items: [
            {
              id: currentUserSubscription?.data?.[0]?.items?.data?.[0]?.id,
              price: findPrice?.id!,
              quantity: 1,
            },
          ],
          proration_date: proration_date,
        },
      });

      return {
        price: price?.amount_remaining ? price?.amount_remaining / 100 : 0,
      };
    } catch (err) {
      return { price: 0 };
    }
  }

  async getCustomerSubscriptions(organizationId: string) {
    const org = (await this._organizationService.getOrgById(organizationId))!;
    const customer = org.paymentId;
    return stripe.subscriptions.list({
      customer: customer!,
      status: 'all',
    });
  }

  async setToCancel(organizationId: string) {
    this.assertBillingEnabled();
    const id = makeId(10);
    const org = await this._organizationService.getOrgById(organizationId);
    const customer = await this.createOrGetCustomer(org!);
    const currentUserSubscription = {
      data: (
        await stripe.subscriptions.list({
          customer,
          status: 'all',
          expand: ['data.latest_invoice'],
        })
      ).data.filter((f) => f.status !== 'canceled'),
    };

    const sub = currentUserSubscription.data[0];

    // If the user is toggling back (un-cancelling), just remove the cancel
    if (sub.cancel_at_period_end) {
      const { cancel_at } = await stripe.subscriptions.update(sub.id, {
        cancel_at_period_end: false,
        metadata: { service: 'gitroom', id },
      });

      return {
        id,
        cancel_at: cancel_at ? new Date(cancel_at * 1000) : undefined,
      };
    }

    // Check if the latest invoice has a failed payment
    const latestInvoice = sub.latest_invoice as Stripe.Invoice | null;
    const hasFailedPayment =
      sub.status === 'past_due' ||
      latestInvoice?.status === 'open' ||
      latestInvoice?.status === 'uncollectible';

    if (hasFailedPayment) {
      // Payment already failed — cancel immediately and delete subscription
      await stripe.subscriptions.cancel(sub.id);
      await this._subscriptionService.deleteSubscription(customer);

      return {
        id,
        cancel_at: new Date(),
      };
    }

    // Payment succeeded — cancel at end of billing period
    const { cancel_at } = await stripe.subscriptions.update(sub.id, {
      cancel_at_period_end: true,
      metadata: { service: 'gitroom', id },
    });

    return {
      id,
      cancel_at: cancel_at ? new Date(cancel_at * 1000) : undefined,
    };
  }

  async getCustomerByOrganizationId(organizationId: string) {
    const org = (await this._organizationService.getOrgById(organizationId))!;
    return org.paymentId;
  }

  private isLaunchSubscription(subscription: Stripe.Subscription) {
    return subscription.metadata?.billing === 'LAUNCH_V1' || subscription.items?.data?.some(item =>
      ['LAUNCH_V1', 'LAUNCH_V2'].includes(item.price.metadata?.plan_version) ||
      item.price.lookup_key?.startsWith('everywhereposter_launch_'));
  }

  async createBillingPortalLink(customer: string) {
    this.assertBillingEnabled();
    // Cancelled subscriptions retain their version at Stripe after local
    // entitlement deletion. Do not expose them to an unrestricted portal.
    const history = await stripe.subscriptions.list({ customer, status: 'all', limit: 100 });
    let configuration: string | undefined;
    if (history.has_more || history.data.some(subscription => this.isLaunchSubscription(subscription))) {
      configuration = process.env.STRIPE_LAUNCH_PORTAL_CONFIGURATION;
      if (!configuration || !/^bpc_[a-zA-Z0-9]+$/.test(configuration)) {
        throw new ServiceUnavailableException('Billing management is temporarily unavailable');
      }
      const config = await stripe.billingPortal.configurations.retrieve(configuration);
      const features = config.features;
      if (!config.active || config.metadata?.plan_version !== 'LAUNCH_V1' ||
          features.subscription_update.enabled !== false ||
          features.payment_method_update.enabled !== true ||
          features.subscription_cancel.enabled !== true ||
          features.subscription_cancel.mode !== 'at_period_end' ||
          features.subscription_cancel.proration_behavior !== 'none' ||
          (features.subscription_cancel as any).retention) {
        throw new ServiceUnavailableException('Billing management is temporarily unavailable');
      }
    }
    return stripe.billingPortal.sessions.create({
      customer, ...(configuration ? { configuration } : {}),
      return_url: process.env['FRONTEND_URL'] + '/billing',
    });
  }

  /**
   * Find an active promotion code with autoapply: true metadata
   * Only returns codes that are active and not expired
   * Returns the promotion code string (not the ID) for frontend auto-apply
   */
  private async findAutoApplyPromotionCode(): Promise<string | null> {
    try {
      const promotionCodes = await stripe.promotionCodes.list({
        active: true,
        limit: 100,
      });

      const now = Math.floor(Date.now() / 1000);

      for (const promoCode of promotionCodes.data) {
        const coupon =
          typeof promoCode.promotion.coupon === 'string'
            ? null
            : promoCode.promotion.coupon;

        // Check if it has autoapply metadata set to true (check both promo and coupon metadata)
        const autoApply = Object.assign(
          {},
          promoCode.metadata,
          coupon?.metadata
        )?.autoapply;
        if (autoApply !== 'true') continue;

        // Check if the promotion code has expired
        if (promoCode.expires_at && promoCode.expires_at < now) continue;

        // Check if the coupon has expired (redeem_by)
        if (coupon?.redeem_by && coupon.redeem_by < now) continue;

        // Check if max redemptions reached
        if (
          promoCode.max_redemptions &&
          promoCode.times_redeemed >= promoCode.max_redemptions
        )
          continue;

        // Found a valid auto-apply promotion code - return the code string for frontend
        return promoCode.code;
      }

      return null;
    } catch (err) {
      console.error('Error finding auto-apply promotion code:', err);
      return null;
    }
  }

  private async createEmbeddedCheckout(
    ud: string,
    uniqueId: string,
    customer: string,
    body: BillingSubscribeDto,
    price: string,
    userId: string,
    allowTrial: boolean
  ) {
    const user = await this._userService.getUserById(userId);

    try {
      await stripe.customers.update(customer, {
        email: user.email.indexOf('@') > -1 ? user.email : `${user.email}@postiz.com`,
        ...(body.dub
          ? {
              metadata: {
                dubCustomerExternalId: userId,
                dubClickId: body.dub,
              },
            }
          : {}),
      });
    } catch (err) {}

    // Check for auto-apply promotion code (only for monthly plans)
    let autoApplyPromoCode: string | null = null;
    if (body.period === 'MONTHLY' && body.billing !== 'LAUNCH_V1') {
      autoApplyPromoCode = await this.findAutoApplyPromotionCode();
    }

    const isUtm = body.utm ? `&utm_source=${body.utm}` : '';
    const { client_secret } = await stripe.checkout.sessions.create({
      ui_mode: 'custom',
      customer,
      return_url:
        process.env['FRONTEND_URL'] +
        `/launches?onboarding=true&check=${uniqueId}${isUtm}`,
      mode: 'subscription',
      payment_method_collection: 'always',
      payment_method_types: ['card'],
      subscription_data: {
        ...(allowTrial ? { trial_period_days: 7 } : {}),
        metadata: {
          service: 'gitroom',
          ...body,
          userId,
          uniqueId,
          ud,
        },
      },
      ...(body.datafast_session_id && body.datafast_visitor_id
        ? {
            metadata: {
              datafast_visitor_id: body.datafast_visitor_id,
              datafast_session_id: body.datafast_session_id,
            },
          }
        : {}),
      allow_promotion_codes: body.period === 'MONTHLY' && body.billing !== 'LAUNCH_V1',
      line_items: [
        {
          price,
          quantity: 1,
        },
      ],
    });

    // Return auto-apply promo code for frontend to apply
    return {
      client_secret,
      ...(autoApplyPromoCode ? { auto_apply_coupon: autoApplyPromoCode } : {}),
    };
  }

  private async createCheckoutSession(
    ud: string,
    uniqueId: string,
    customer: string,
    body: BillingSubscribeDto,
    price: string,
    userId: string,
    allowTrial: boolean
  ) {
    const isUtm = body.utm ? `&utm_source=${body.utm}` : '';

    if (body.dub) {
      await stripe.customers.update(customer, {
        metadata: {
          dubCustomerExternalId: userId,
          dubClickId: body.dub,
        },
      });
    }

    const { url } = await stripe.checkout.sessions.create({
      customer,
      cancel_url: process.env['FRONTEND_URL'] + `/billing?cancel=true${isUtm}`,
      success_url:
        process.env['FRONTEND_URL'] +
        `/launches?onboarding=true&check=${uniqueId}${isUtm}`,
      mode: 'subscription',
      payment_method_collection: 'always',
      payment_method_types: ['card'],
      subscription_data: {
        ...(allowTrial ? { trial_period_days: 7 } : {}),
        metadata: {
          service: 'gitroom',
          ...body,
          userId,
          uniqueId,
          ud,
        },
      },
      allow_promotion_codes: body.period === 'MONTHLY' && body.billing !== 'LAUNCH_V1',
      line_items: [
        {
          price,
          quantity: 1,
        },
      ],
    });

    return { url };
  }

  async finishTrial(paymentId: string) {
    this.assertBillingEnabled();
    const list = (
      await stripe.subscriptions.list({
        customer: paymentId,
      })
    ).data.filter((f) => f.status === 'trialing');

    return stripe.subscriptions.update(list[0].id, {
      trial_end: 'now',
    });
  }

  async checkDiscount(customer: string) {
    if (!process.env.STRIPE_DISCOUNT_ID) {
      return false;
    }

    const list = await stripe.charges.list({
      customer,
      limit: 1,
    });

    if (!list.data.filter((f) => f.amount > 1000).length) {
      return false;
    }

    const currentUserSubscription = {
      data: (
        await stripe.subscriptions.list({
          customer,
          status: 'all',
          expand: ['data.discounts'],
        })
      ).data.find((f) => f.status === 'active' || f.status === 'trialing'),
    };

    if (!currentUserSubscription.data || this.isLaunchSubscription(currentUserSubscription.data)) {
      return false;
    }

    if (
      currentUserSubscription.data?.items.data[0]?.price.recurring?.interval ===
        'year' ||
      currentUserSubscription.data?.discounts.length
    ) {
      return false;
    }

    return true;
  }

  async applyDiscount(customer: string) {
    this.assertBillingEnabled();
    const check = await this.checkDiscount(customer);
    if (!check) {
      return false;
    }

    const currentUserSubscription = {
      data: (
        await stripe.subscriptions.list({
          customer,
          status: 'all',
          expand: ['data.discounts'],
        })
      ).data.find((f) => f.status === 'active' || f.status === 'trialing'),
    };

    // The provider subscription can change between eligibility and mutation.
    if (!currentUserSubscription.data || this.isLaunchSubscription(currentUserSubscription.data)) return false;

    await stripe.subscriptions.update(currentUserSubscription.data.id, {
      discounts: [
        {
          coupon: process.env.STRIPE_DISCOUNT_ID!,
        },
      ],
    });

    return true;
  }

  async checkSubscription(organizationId: string, subscriptionId: string) {
    const orgValue = await this._subscriptionService.checkSubscription(
      organizationId,
      subscriptionId
    );

    if (orgValue) {
      return 2;
    }

    const getCustomerSubscriptions = await this.getCustomerSubscriptions(
      organizationId
    );
    if (getCustomerSubscriptions.data.length === 0) {
      return 0;
    }

    if (
      getCustomerSubscriptions.data.find(
        (p) => p.metadata.uniqueId === subscriptionId
      )?.canceled_at
    ) {
      return 1;
    }

    return 0;
  }

  async embedded(
    uniqueId: string,
    organizationId: string,
    userId: string,
    body: BillingSubscribeDto,
    allowTrial: boolean
  ) {
    this.assertBillingEnabled();
    if (body.billing === 'LAUNCH_V1') {
      return this.launchCheckout('custom', uniqueId, organizationId, userId, body, allowTrial);
    }
    const id = makeId(10);
    const priceData = pricing[body.billing];
    const org = await this._organizationService.getOrgById(organizationId);
    await this.assertSaleEligible(organizationId, body);
    const findPrice = await (async () => {
    const allProducts = await stripe.products.list({
      active: true,
      expand: ['data.prices'],
    });

    const findProduct =
      allProducts.data.find(
        (product) => product.name.toUpperCase() === body.billing.toUpperCase()
      ) ||
      (await stripe.products.create({
        active: true,
        name: body.billing,
      }));

    const pricesList = await stripe.prices.list({
      active: true,
      product: findProduct!.id,
    });

    const findPrice =
      pricesList.data.find(
        (p) =>
          p?.recurring?.interval?.toLowerCase() ===
            (body.period === 'MONTHLY' ? 'month' : 'year') &&
          p?.unit_amount ===
            (body.period === 'MONTHLY'
              ? priceData.month_price
              : priceData.year_price) *
              100
      ) ||
      (await stripe.prices.create({
        active: true,
        product: findProduct!.id,
        currency: 'usd',
        nickname: body.billing + ' ' + body.period,
        unit_amount:
          (body.period === 'MONTHLY'
            ? priceData.month_price
            : priceData.year_price) * 100,
        recurring: {
          interval: body.period === 'MONTHLY' ? 'month' : 'year',
        },
      }));
    return findPrice;
    })();
    const customer = await this.createOrGetCustomer(org!);

    return this.createEmbeddedCheckout(
      uniqueId,
      id,
      customer,
      body,
      findPrice!.id,
      userId,
      allowTrial
    );
  }

  async subscribe(
    uniqueId: string,
    organizationId: string,
    userId: string,
    body: BillingSubscribeDto,
    allowTrial: boolean
  ) {
    this.assertBillingEnabled();
    if (body.billing === 'LAUNCH_V1' && !(await this._subscriptionService.getSubscription(organizationId))) {
      return this.launchCheckout('hosted', uniqueId, organizationId, userId, body, allowTrial);
    }
    const id = makeId(10);
    const priceData = pricing[body.billing];
    const org = await this._organizationService.getOrgById(organizationId);
    await this.assertSaleEligible(organizationId, body);
    const findPrice = body.billing === 'LAUNCH_V1'
      ? await this.launchPrice(body.period, body.launchOffer)
      : await (async () => {
    const allProducts = await stripe.products.list({
      active: true,
      expand: ['data.prices'],
    });

    const findProduct =
      allProducts.data.find(
        (product) => product.name.toUpperCase() === body.billing.toUpperCase()
      ) ||
      (await stripe.products.create({
        active: true,
        name: body.billing,
      }));

    const pricesList = await stripe.prices.list({
      active: true,
      product: findProduct!.id,
    });

    const findPrice =
      pricesList.data.find(
        (p) =>
          p?.recurring?.interval?.toLowerCase() ===
            (body.period === 'MONTHLY' ? 'month' : 'year') &&
          p?.unit_amount ===
            (body.period === 'MONTHLY'
              ? priceData.month_price
              : priceData.year_price) *
              100
      ) ||
      (await stripe.prices.create({
        active: true,
        product: findProduct!.id,
        currency: 'usd',
        nickname: body.billing + ' ' + body.period,
        unit_amount:
          (body.period === 'MONTHLY'
            ? priceData.month_price
            : priceData.year_price) * 100,
        recurring: {
          interval: body.period === 'MONTHLY' ? 'month' : 'year',
        },
      }));
    return findPrice;
    })();
    const customer = await this.createOrGetCustomer(org!);

    const getCurrentSubscriptions =
      await this._subscriptionService.getSubscription(organizationId);

    if (!getCurrentSubscriptions) {
      // A subscription may have disappeared since the initial routing read.
      if (body.billing === 'LAUNCH_V1') {
        return this.launchCheckout('hosted', uniqueId, organizationId, userId, body, allowTrial);
      }
      return this.createCheckoutSession(
        uniqueId,
        id,
        customer,
        body,
        findPrice!.id,
        userId,
        allowTrial
      );
    }

    const currentUserSubscription = body.billing === 'LAUNCH_V1'
      ? { data: [await this.currentLaunchForPeriodChange(customer, body.launchOffer)] }
      : { data: (await stripe.subscriptions.list({ customer, status: 'all' })).data
          .filter(sub => sub.status === 'active' || sub.status === 'trialing') };

    try {
      await stripe.subscriptions.update(currentUserSubscription.data[0].id, {
        cancel_at_period_end: false,
        metadata: {
          service: 'gitroom',
          ...body,
          userId,
          id,
          uniqueId: id,
          ud: uniqueId,
        },
        proration_behavior: 'always_invoice',
        items: [
          {
            id: currentUserSubscription.data[0].items.data[0].id,
            price: findPrice!.id,
            quantity: 1,
          },
        ],
      });

      return { id };
    } catch (err) {
      const { url } = await this.createBillingPortalLink(customer);
      return {
        portal: url,
      };
    }
  }

  async paymentSucceeded(event: Stripe.InvoicePaymentSucceededEvent) {
    // get subscription from payment
    const subscriptionId =
      event.data.object.parent?.subscription_details?.subscription;
    if (!subscriptionId) {
      return { ok: true };
    }
    const subscription = await stripe.subscriptions.retrieve(
      typeof subscriptionId === 'string' ? subscriptionId : subscriptionId.id
    );

    const { userId, ud } = subscription.metadata;
    const user = await this._userService.getUserById(userId);
    if (user && user.ip && user.agent) {
      this._trackService.track(ud, user.ip, user.agent, TrackEnum.Purchase, {
        value: event.data.object.amount_paid / 100,
      });
    }

    return { ok: true };
  }

  async getCharges(organizationId: string) {
    const org = await this._organizationService.getOrgById(organizationId);
    if (!org?.paymentId) {
      return [];
    }

    const charges = await stripe.charges.list({
      customer: org.paymentId,
      limit: 100,
    });

    const chargeList = charges.data
      .filter((f) => f.status === 'succeeded')
      .map((charge) => ({
        id: charge.id,
        amount: charge.amount,
        currency: charge.currency,
        created: charge.created,
        status: charge.status,
        refunded: charge.refunded,
        amount_refunded: charge.amount_refunded,
        description: charge.description,
        receipt_url: charge.receipt_url || null,
        invoice: (charge as any).invoice || null,
      }));

    const invoiceIds = chargeList
      .map((c) => c.invoice)
      .filter((id): id is string => !!id && typeof id === 'string');

    const invoicePdfMap: Record<string, string> = {};
    for (const invoiceId of invoiceIds) {
      try {
        const inv = await stripe.invoices.retrieve(invoiceId);
        if (inv.invoice_pdf) {
          invoicePdfMap[invoiceId] = inv.invoice_pdf;
        }
      } catch {
        // ignore if invoice can't be fetched
      }
    }

    return chargeList.map((charge) => ({
      ...charge,
      invoice_pdf:
        charge.invoice && invoicePdfMap[charge.invoice as string]
          ? invoicePdfMap[charge.invoice as string]
          : null,
    }));
  }

  async refundCharges(organizationId: string, chargeIds: string[]) {
    this.assertBillingEnabled();
    // This route cannot distinguish safely allocated subscription/payment value
    // from wallet funding. Refuse all legacy charge refunds before provider access.
    throw new ForbiddenException('Charge refunds are disabled until financial reconciliation is approved.');
  }

  async cancelSubscription(organizationId: string) {
    this.assertBillingEnabled();
    const org = await this._organizationService.getOrgById(organizationId);
    if (!org?.paymentId) {
      throw new Error('No payment customer found for this organization');
    }

    const customer = org.paymentId;

    const subscriptions = (
      await stripe.subscriptions.list({
        customer,
        status: 'all',
      })
    ).data.filter((f) => f.status !== 'canceled');

    if (!subscriptions.length) {
      throw new Error('No active subscription found');
    }

    await stripe.subscriptions.cancel(subscriptions[0].id);
    await this._subscriptionService.deleteSubscription(customer);

    return { cancelled: true };
  }

  async lifetimeDeal(organizationId: string, code: string) {
    this.assertBillingEnabled();
    const getCurrentSubscription =
      await this._subscriptionService.getSubscriptionByOrganizationId(
        organizationId
      );
    if (getCurrentSubscription && !getCurrentSubscription?.isLifetime) {
      throw new Error('You already have a non lifetime subscription');
    }

    try {
      const testCode = AuthService.fixedDecryption(code);
      const nextPackage = !getCurrentSubscription ? 'STANDARD' : 'PRO';
      const findPricing = pricing[nextPackage];

      await this._subscriptionService.createOrUpdateSubscription(
        false,
        makeId(10),
        organizationId,
        getCurrentSubscription?.subscriptionTier === 'PRO'
          ? getCurrentSubscription.totalChannels + 5
          : findPricing.channel!,
        nextPackage,
        'MONTHLY',
        null,
        testCode,
        organizationId,
        getCurrentSubscription || null
      );
      return {
        success: true,
      };
    } catch (err) {
      console.log(err);
      return {
        success: false,
      };
    }
  }
}
