import { AiWalletService } from '@gitroom/nestjs-libraries/database/prisma/ai-wallet/ai-wallet.service';
import { Ability, AbilityBuilder, AbilityClass } from '@casl/ability';
import { Injectable } from '@nestjs/common';
import { channelAllowance, pricing } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { SubscriptionService } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import dayjs from 'dayjs';
import { WebhooksService } from '@gitroom/nestjs-libraries/database/prisma/webhooks/webhooks.service';
import { AuthorizationActions, Sections } from './permission.exception.class';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';

export type AppAbility = Ability<[AuthorizationActions, Sections]>;

@Injectable()
export class PermissionsService {
  constructor(
    private _subscriptionService: SubscriptionService,
    private _postsService: PostsService,
    private _integrationService: IntegrationService,
    private _webhooksService: WebhooksService,
    private _wallet?: AiWalletService
  ) {}
  async getPackageOptions(orgId: string) {
    const subscription =
      await this._subscriptionService.getSubscriptionByOrganizationId(orgId);

    const tier =
      subscription?.subscriptionTier ||
      (!isBillingEnabled() ? 'PRO' : 'FREE');

    const { channel, ...all } = pricing[tier];
    return {
      subscription,
      options: {
        ...all,
        ...{ channel: tier === 'FREE' ? channel : -10 },
      },
    };
  }

  async check(
    orgId: string,
    created_at: Date,
    permission: 'USER' | 'ADMIN' | 'SUPERADMIN',
    requestedPermission: Array<[AuthorizationActions, Sections]>,
    refreshChannelId?: string,
    guidedRequestKey?: string
  ) {
    const { can, build } = new AbilityBuilder<
      Ability<[AuthorizationActions, Sections]>
    >(Ability as AbilityClass<AppAbility>);

    const packageOptions = await this.getPackageOptions(orgId);
    if (
      requestedPermission.length === 0 ||
      (!isBillingEnabled() && packageOptions.subscription?.subscriptionTier !== 'LAUNCH_V1')
    ) {
      for (const [action, section] of requestedPermission) {
        can(action, section);
      }
      return build({
        detectSubjectType: (item) =>
          // eslint-disable-next-line @typescript-eslint/ban-ts-comment
          // @ts-ignore
          item.constructor,
      });
    }

    const recoveringText = requestedPermission.some(([, section]) => section === Sections.GUIDED_COPY) &&
      /^[a-zA-Z0-9_-]{16,80}$/.test(guidedRequestKey || '') &&
      await this._wallet?.existingTextRequest(orgId, guidedRequestKey!);
    const { subscription, options } = packageOptions;
    for (const [action, section] of requestedPermission) {
      // Existing owned work may reach bookkeeping after revocation/quota changes.
      // The prepaid context still requires a current grant for every new dispatch.
      if (recoveringText && [Sections.GUIDED_COPY, Sections.POSTS_PER_MONTH].includes(section)) {
        can(action, section); continue;
      }
      // check for the amount of channels
      if (section === Sections.CHANNEL) {
        if (channelAllowance(subscription) === Infinity) { can(action, section); continue; }
        // Refreshing an existing channel doesn't add a new one, so skip the limit check
        // but only if the channel actually belongs to this org
        const cappedLaunch = subscription?.subscriptionTier === 'LAUNCH_V1';
        if (refreshChannelId && !cappedLaunch) {
          const existingIntegration =
            await this._integrationService.getIntegrationById(
              orgId,
              refreshChannelId
            );
          if (existingIntegration) {
            can(action, section);
            continue;
          }
        }

        const integrations = await this._integrationService.getIntegrationsList(orgId);
        // The Channels screen sends the provider's internal ID on reconnect.
        if (cappedLaunch && refreshChannelId && integrations.some(channel => !channel.disabled &&
            (channel.id === refreshChannelId || channel.internalId === refreshChannelId))) {
          can(action, section);
          continue;
        }
        const totalChannels = integrations.filter(f => cappedLaunch ? !f.disabled && !f.inBetweenSteps : !f.refreshNeeded).length;

        if (
          (options.channel && options.channel > totalChannels) ||
          (subscription?.totalChannels || 0) > totalChannels
        ) {
          can(action, section);
          continue;
        }
      }

      if (section === Sections.WEBHOOKS) {
        const totalWebhooks = await this._webhooksService.getTotal(orgId);
        if (totalWebhooks < options.webhooks) {
          can(AuthorizationActions.Create, section);
          continue;
        }
      }

      // check for posts per month
      if (section === Sections.POSTS_PER_MONTH) {
        if (options.unlimited_posts) { can(action, section); continue; }
        const createdAt =
          (await this._subscriptionService.getSubscription(orgId))?.createdAt ||
          created_at;
        const totalMonthPast = Math.abs(
          dayjs(createdAt).diff(dayjs(), 'month')
        );
        const checkFrom = dayjs(createdAt).add(totalMonthPast, 'month');
        const count = await this._postsService.countPostsFromDay(
          orgId,
          checkFrom.toDate()
        );

        if (count < options.posts_per_month) {
          can(action, section);
          continue;
        }
      }

      if (section === Sections.TEAM_MEMBERS && options.team_members) {
        can(action, section);
        continue;
      }

      if (
        section === Sections.ADMIN &&
        ['ADMIN', 'SUPERADMIN'].includes(permission)
      ) {
        can(action, section);
        continue;
      }

      if (
        section === Sections.COMMUNITY_FEATURES &&
        options.community_features
      ) {
        can(action, section);
        continue;
      }

      if (
        section === Sections.FEATURED_BY_GITROOM &&
        options.featured_by_gitroom
      ) {
        can(action, section);
        continue;
      }

      // Local editing does not dispatch paid inference or require wallet credits.
      if (section === Sections.LOCAL_VIDEO_EDIT && (options.ai || subscription?.subscriptionTier === 'LAUNCH_V1')) {
        can(action, section);
        continue;
      }
      if (section === Sections.GUIDED_COPY && (options.ai || options.prepaid_ai)) {
        can(action, section);
        continue;
      }
      if (section === Sections.AI && options.ai) {
        can(action, section);
        continue;
      }

      if (
        section === Sections.IMPORT_FROM_CHANNELS &&
        options.import_from_channels
      ) {
        can(action, section);
      }
    }

    return build({
      detectSubjectType: (item) =>
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore
        item.constructor,
    });
  }
}
