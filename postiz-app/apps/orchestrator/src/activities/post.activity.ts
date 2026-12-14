import { activityInfo } from '@temporalio/activity';
import { Injectable } from '@nestjs/common';
import {
  Activity,
  ActivityMethod,
  TemporalService,
} from 'nestjs-temporal-core';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import type { FacebookPublicationOutcome } from '@gitroom/nestjs-libraries/database/prisma/posts/facebook-published.service';
import {
  NotificationService,
  NotificationType,
} from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';
import type { Integration, Post, State } from '@prisma/client';
import { stripHtmlValidation } from '@gitroom/helpers/utils/strip.html.validation';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { BadBody } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import {
  isXPostAllowanceEnabled,
  xPostAllowanceContext,
} from '@gitroom/nestjs-libraries/integrations/x-post-allowance';
import type { AuthTokenDetails, SocialProvider } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { timer } from '@gitroom/helpers/utils/timer';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { WebhooksService } from '@gitroom/nestjs-libraries/database/prisma/webhooks/webhooks.service';
import { TypedSearchAttributes } from '@temporalio/common';
import {
  organizationId,
  postId as postIdSearchParam,
} from '@gitroom/nestjs-libraries/temporal/temporal.search.attribute';
import { SubscriptionService } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';

import { ResumableUploadService } from '@gitroom/nestjs-libraries/upload/resumable-upload.service';

@Injectable()
@Activity()
export class PostActivity {
  @ActivityMethod()
  async maintainVideoUploads() {
    return this.resumableUploads.maintain();
  }

  constructor(
    private readonly resumableUploads: ResumableUploadService,
    private _postService: PostsService,
    private _notificationService: NotificationService,
    private _integrationManager: IntegrationManager,
    private _integrationService: IntegrationService,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _webhookService: WebhooksService,
    private _temporalService: TemporalService,
    private _subscriptionService: SubscriptionService
  ) {}

  @ActivityMethod()
  async getIntegrationById(orgId: string, id: string) {
    return this._integrationService.getIntegrationById(orgId, id);
  }

  @ActivityMethod()
  async searchForMissingThreeHoursPosts() {
    await this._postService.recoverSubmissionDispatches();
    const list = await this._postService.searchForMissingThreeHoursPosts();
    for (const post of list) {
      await this._temporalService.client
        .getRawClient()
        .workflow.signalWithStart('postWorkflowV102', {
          workflowId: `post_${post.id}`,
          taskQueue: 'main',
          signal: 'poke',
          workflowIdConflictPolicy: 'USE_EXISTING',
          signalArgs: [],
          args: [
            {
              taskQueue: post.integration.providerIdentifier
                .split('-')[0]
                .toLowerCase(),
              postId: post.id,
              organizationId: post.organizationId,
            },
          ],
          typedSearchAttributes: new TypedSearchAttributes([
            {
              key: postIdSearchParam,
              value: post.id,
            },
            {
              key: organizationId,
              value: post.organizationId,
            },
          ]),
        });
    }
  }

  @ActivityMethod()
  async updatePost(
    id: string,
    postId: string,
    releaseURL: string,
    facebookPublication?: FacebookPublicationOutcome
  ) {
    return this._postService.updatePost(id, postId, releaseURL, facebookPublication);
  }

  @ActivityMethod()
  async getPostsList(orgId: string, postId: string) {
    if (isBillingEnabled()) {
      const subscription = await this._subscriptionService.getSubscription(orgId);
      if (!subscription) {
        return [];
      }
    }

    const getPosts = await this._postService.getPostsRecursively(
      postId,
      true,
      orgId
    );
    if (!getPosts || getPosts.length === 0 || getPosts[0].parentPostId) {
      return [];
    }

    return getPosts;
  }

  @ActivityMethod()
  async isCommentable(integration: Integration) {
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    return !!getIntegration.comment;
  }

  @ActivityMethod()
  async postComment(
    postId: string,
    lastPostId: string | undefined,
    integration: Integration,
    posts: Post[]
  ) {
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    const newPosts = await this._postService.updateTags(
      integration.organizationId,
      posts
    );

    const preparedPosts = await Promise.all((newPosts || []).map(async (p) => ({
      id: p.id,
      message: this.publishText(getIntegration, p.content),
      settings: JSON.parse(p.settings || '{}'),
      media: await this._postService.updateMedia(
        p.id, JSON.parse(p.image || '[]'),
        getIntegration?.convertToJPEG ? getIntegration.identifier : false
      ),
    })));
    const operation = () => getIntegration.comment(
      integration.internalId, postId, lastPostId, integration.token, preparedPosts, integration
    );
    return integration.providerIdentifier === 'x' && isXPostAllowanceEnabled()
      ? xPostAllowanceContext.run(activityInfo().workflowExecution.workflowId, operation)
      : operation();
  }

  private publishText(provider: SocialProvider, content: string) {
    return stripHtmlValidation(
      provider.editor, content, true, false, !/<\/?[a-z][\s\S]*>/i.test(content), provider.mentionFormat
    );
  }

  private async reserveXThread(integration: Integration, first: Post, provider: SocialProvider, group: string) {
    const allowance = this._integrationManager.xPostAllowance;
    if (!allowance) throw new BadBody('x', '{}', '{}', 'X posting allowance is unavailable. Please try again later.');
    const original = await this._postService.getPostsRecursively(first.id, false, integration.organizationId);
    if (!original.length || original.some((part) => part.integrationId !== integration.id)) {
      throw new BadBody('x', '{}', '{}', 'This X publication changed. Check the scheduled post before trying again.');
    }
    const normalized = await this._postService.updateTags(integration.organizationId, [first, ...original.slice(1)]);
    // Internal post-link substitutions can resolve to URLs after the root publishes.
    const parts = normalized.map((part, index) => ({
      id: part.id,
      text: /\(post:[\w-]+\)/.test((index ? original[index] : first).content)
        ? '(post:resolved-later)'
        : this.publishText(provider, part.content),
    }));
    await allowance.reserve(integration.organizationId, integration.id, group, parts);
  }

  @ActivityMethod()
  async postSocial(integration: Integration, posts: Post[]) {
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    const newPosts = await this._postService.updateTags(
      integration.organizationId,
      posts
    );

    const workflowId = activityInfo().workflowExecution.workflowId;
    const meter = integration.providerIdentifier === 'x' && isXPostAllowanceEnabled();
    if (meter) await this.reserveXThread(integration, posts[0], getIntegration, workflowId);
    const preparedPosts = await Promise.all(
        (newPosts || []).map(async (p) => ({
          id: p.id,
          message: this.publishText(getIntegration, p.content),
          settings: JSON.parse(p.settings || '{}'),
          media: await this._postService.updateMedia(
            p.id,
            JSON.parse(p.image || '[]'),
            getIntegration?.convertToJPEG ? getIntegration.identifier : false
          ),
        }))
      );
    const operation = () => getIntegration.post(integration.internalId, integration.token, preparedPosts, integration);
    const postNow = await this._postService.runSubmissionProvider(
      integration.organizationId, posts[0].id, integration.id, workflowId,
      () => meter ? xPostAllowanceContext.run(workflowId, operation) : operation()
    );

    await this._temporalService.client
      .getRawClient()
      .workflow.start('streakWorkflow', {
        args: [{ organizationId: integration.organizationId }],
        workflowId: `streak_${integration.organizationId}`,
        taskQueue: 'main',
        workflowIdConflictPolicy: 'TERMINATE_EXISTING',
        typedSearchAttributes: new TypedSearchAttributes([
          {
            key: organizationId,
            value: integration.organizationId,
          },
        ]),
      });

    return postNow;
  }

  @ActivityMethod()
  async inAppNotification(
    orgId: string,
    subject: string,
    message: string,
    sendEmail = false,
    digest = false,
    type: NotificationType = 'success'
  ) {
    return this._notificationService.inAppNotification(
      orgId,
      subject,
      message,
      sendEmail,
      digest,
      type
    );
  }

  @ActivityMethod()
  async globalPlugs(integration: Integration) {
    return this._postService.checkPlugs(
      integration.organizationId,
      integration.providerIdentifier,
      integration.id
    );
  }

  @ActivityMethod()
  async changeState(id: string, state: State, err?: any, body?: any) {
    const changed = await this._postService.changeState(id, state, err, body);
    if (state === 'ERROR' && changed?.integration?.providerIdentifier === 'x' && isXPostAllowanceEnabled()) {
      await this._integrationManager.xPostAllowance?.releaseUnsent(
        changed.organizationId, changed.integrationId, activityInfo().workflowExecution.workflowId
      );
    }
    return changed;
  }

  @ActivityMethod()
  async internalPlugs(integration: Integration, settings: any) {
    return this._postService.checkInternalPlug(
      integration,
      integration.organizationId,
      integration.id,
      settings
    );
  }

  @ActivityMethod()
  async sendWebhooks(postId: string, orgId: string, integrationId: string) {
    const webhooks = (await this._webhookService.getWebhooks(orgId)).filter(
      (f) => {
        return (
          f.integrations.length === 0 ||
          f.integrations.some((i) => i.integration.id === integrationId)
        );
      }
    );

    const post = await this._postService.getPostByForWebhookId(postId);
    return Promise.all(
      webhooks.map(async (webhook) => {
        try {
          await fetch(webhook.url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(post),
          });
        } catch (e) {
          /**empty**/
        }
      })
    );
  }
  @ActivityMethod()
  async processPlug(data: {
    plugId: string;
    postId: string;
    delay: number;
    totalRuns: number;
    currentRun: number;
  }) {
    return this._integrationService.processPlugs(data);
  }

  @ActivityMethod()
  async processInternalPlug(data: {
    post: string;
    originalIntegration: string;
    integration: string;
    plugName: string;
    orgId: string;
    delay: number;
    information: any;
  }) {
    return this._integrationService.processInternalPlug(data);
  }

  @ActivityMethod()
  async refreshToken(
    integration: Integration
  ): Promise<false | AuthTokenDetails> {
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    try {
      const refresh = await this._refreshIntegrationService.refresh(
        integration
      );
      if (!refresh) {
        return false;
      }

      if (getIntegration.refreshWait) {
        await timer(10000);
      }

      return refresh;
    } catch (err) {
      await this._refreshIntegrationService.setBetweenSteps(integration);
      return false;
    }
  }

  @ActivityMethod()
  async refreshTokenWithCause(
    integration: Integration,
    cause: string
  ): Promise<false | AuthTokenDetails> {
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    try {
      const refresh = await this._refreshIntegrationService.refresh(
        integration,
        cause
      );
      if (!refresh) {
        return false;
      }

      if (getIntegration.refreshWait) {
        await timer(10000);
      }

      return refresh;
    } catch (err) {
      await this._refreshIntegrationService.setBetweenSteps(
        integration,
        cause
      );
      return false;
    }
  }
}
