import { PrismaRepository } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { ConflictException, Injectable } from '@nestjs/common';
import dayjs from 'dayjs';
import { Integration, Prisma } from '@prisma/client';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { IntegrationTimeDto } from '@gitroom/nestjs-libraries/dtos/integrations/integration.time.dto';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
import { PlugDto } from '@gitroom/nestjs-libraries/dtos/plugs/plug.dto';

@Injectable()
export class IntegrationRepository {
  private storage = UploadFactory.createStorage();
  constructor(
    private _integration: PrismaRepository<'integration' | '$transaction'>,
    private _posts: PrismaRepository<'post'>,
    private _plugs: PrismaRepository<'plugs'>,
    private _exisingPlugData: PrismaRepository<'exisingPlugData'>,
    private _customers: PrismaRepository<'customer'>,
    private _mentions: PrismaRepository<'mentions'>,
    private _analyticsSnapshots: PrismaRepository<'integrationAnalyticsSnapshot'>
  ) {}

  // Serialize slot-consuming writes with each other and with Stripe entitlement changes.
  // Pending page selections reserve a slot. Replacing or reconnecting an existing
  // account can succeed even when the workspace is already at its limit.
  private withChannelAllowance<T>(org: string, write: (tx: Prisma.TransactionClient) => Promise<T>) {
    return this._integration.model.$transaction(async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${org}, 2))::text`;
      const plan = await tx.subscription.findFirst({
        where: { organizationId: org, deletedAt: null, subscriptionTier: 'LAUNCH_V1', totalChannels: { gt: 0 } },
        select: { totalChannels: true },
      });
      if (!plan) return write(tx);
      const enabled: Prisma.IntegrationWhereInput = { organizationId: org, disabled: false, deletedAt: null };
      const previous = await tx.integration.count({ where: enabled });
      const result = await write(tx);
      if (await tx.integration.count({ where: enabled }) > Math.max(previous, plan.totalChannels)) {
        throw new ConflictException('You have reached the connected account limit for your plan');
      }
      return result;
    });
  }

  getMentions(platform: string, q: string) {
    return this._mentions.model.mentions.findMany({
      where: {
        platform,
        OR: [
          {
            name: {
              contains: q,
              mode: 'insensitive',
            },
          },
          {
            username: {
              contains: q,
              mode: 'insensitive',
            },
          },
        ],
      },
      orderBy: {
        name: 'asc',
      },
      take: 100,
      select: {
        name: true,
        username: true,
        image: true,
      },
    });
  }

  insertMentions(
    platform: string,
    mentions: { name: string; username: string; image: string }[]
  ) {
    if (mentions.length === 0) {
      return [] as any[];
    }
    return this._mentions.model.mentions.createMany({
      data: mentions.map((mention) => ({
        platform,
        name: mention.name,
        username: mention.username,
        image: mention.image,
      })),
      skipDuplicates: true,
    });
  }

  upsertIntegrationAnalyticsSnapshot(input: {
    organizationId: string;
    integrationId: string;
    providerIdentifier: string;
    metricName: string;
    rangeDays: number;
    snapshotDate: Date;
    value: number;
    observedAt: Date;
  }) {
    return this._analyticsSnapshots.model.integrationAnalyticsSnapshot.upsert({
      where: {
        organizationId_integrationId_metricName_rangeDays_snapshotDate: {
          organizationId: input.organizationId,
          integrationId: input.integrationId,
          metricName: input.metricName,
          rangeDays: input.rangeDays,
          snapshotDate: input.snapshotDate,
        },
      },
      create: {
        organizationId: input.organizationId,
        integrationId: input.integrationId,
        providerIdentifier: input.providerIdentifier,
        metricName: input.metricName,
        rangeDays: input.rangeDays,
        snapshotDate: input.snapshotDate,
        value: input.value,
        observedAt: input.observedAt,
      },
      update: {
        providerIdentifier: input.providerIdentifier,
        value: input.value,
        observedAt: input.observedAt,
      },
    });
  }

  getIntegrationAnalyticsSnapshots(input: {
    organizationId: string;
    integrationId: string;
    metricNames: string[];
    rangeDays: number;
    fromDate: Date;
    toDate: Date;
  }) {
    return this._analyticsSnapshots.model.integrationAnalyticsSnapshot.findMany({
      where: {
        organizationId: input.organizationId,
        integrationId: input.integrationId,
        metricName: {
          in: input.metricNames,
        },
        rangeDays: input.rangeDays,
        snapshotDate: {
          gte: input.fromDate,
          lte: input.toDate,
        },
      },
      orderBy: [
        {
          metricName: 'asc',
        },
        {
          snapshotDate: 'asc',
        },
      ],
    });
  }

  async checkPreviousConnections(org: string, id: string) {
    const findIt = await this._integration.model.integration.findMany({
      where: {
        rootInternalId: id.split('_').pop(),
      },
      select: {
        organizationId: true,
        id: true,
      },
    });

    if (findIt.some((f) => f.organizationId === org)) {
      return false;
    }

    return findIt.length > 0;
  }

  updateProviderSettings(org: string, id: string, settings: string) {
    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        additionalSettings: settings,
      },
    });
  }

  async setTimes(org: string, id: string, times: IntegrationTimeDto) {
    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: {
        postingTimes: JSON.stringify(times.time),
      },
    });
  }

  getPlug(plugId: string) {
    return this._plugs.model.plugs.findFirst({
      where: {
        id: plugId,
      },
      include: {
        integration: true,
      },
    });
  }

  async getPlugs(orgId: string, integrationId: string) {
    return this._plugs.model.plugs.findMany({
      where: {
        integrationId,
        organizationId: orgId,
        activated: true,
      },
      include: {
        integration: {
          select: {
            id: true,
            providerIdentifier: true,
          },
        },
      },
    });
  }

  async updateIntegration(id: string, params: Partial<Integration>) {
    if (
      params.picture &&
      (params.picture.indexOf(process.env.CLOUDFLARE_BUCKET_URL!) === -1 ||
        params.picture.indexOf(process.env.FRONTEND_URL!) === -1)
    ) {
      params.picture = await this.storage.uploadSimple(params.picture);
    }

    return this.withChannelAllowance(params.organizationId!, async tx => {
      const existing = await tx.integration.findUnique({
        where: {
          organizationId_internalId: {
            organizationId: params.organizationId!,
            internalId: params.internalId,
          },
        },
      });

      if (existing) {
        await tx.post.updateMany({
          where: {
            integrationId: id,
          },
          data: {
            deletedAt: new Date(),
          },
        });

        await tx.integration.update({
          where: {
            id,
          },
          data: {
            internalId: `deleted_${params.internalId}_${makeId(10)}`,
            deletedAt: new Date(),
          },
        });
      }

      return tx.integration.update({
        where: {
          ...(existing ? { id: existing.id } : { id }),
        },
        data: {
          ...params,
          disabled: false,
          disabledByBilling: false,
          deletedAt: null,
        },
      });
    });
  }

  disconnectChannel(org: string, id: string) {
    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        refreshNeeded: true,
      },
    });
  }

  async createOrUpdateIntegration(
    additionalSettings:
      | {
          title: string;
          description: string;
          type: 'checkbox' | 'text' | 'textarea';
          value: any;
          regex?: string;
        }[]
      | undefined,
    oneTimeToken: boolean,
    org: string,
    name: string,
    picture: string | undefined,
    type: 'article' | 'social',
    internalId: string,
    provider: string,
    token: string,
    refreshToken = '',
    expiresIn = 999999999,
    username?: string,
    isBetweenSteps = false,
    refresh?: string,
    timezone?: number,
    customInstanceDetails?: string
  ) {
    const postTimes = timezone
      ? {
          postingTimes: JSON.stringify([
            { time: 560 - timezone },
            { time: 850 - timezone },
            { time: 1140 - timezone },
          ]),
        }
      : {};
    const upsert = await this.withChannelAllowance(org, tx => tx.integration.upsert({
      where: {
        organizationId_internalId: {
          internalId,
          organizationId: org,
        },
      },
      create: {
        type: type as any,
        name,
        providerIdentifier: provider,
        token,
        profile: username,
        ...(picture ? { picture } : {}),
        inBetweenSteps: isBetweenSteps,
        refreshToken,
        ...(expiresIn
          ? { tokenExpiration: new Date(Date.now() + expiresIn * 1000) }
          : {}),
        internalId,
        ...postTimes,
        organizationId: org,
        refreshNeeded: false,
        rootInternalId: internalId.split('_').pop(),
        ...(customInstanceDetails ? { customInstanceDetails } : {}),
        additionalSettings: additionalSettings
          ? JSON.stringify(additionalSettings)
          : '[]',
      },
      update: {
        ...(additionalSettings
          ? { additionalSettings: JSON.stringify(additionalSettings) }
          : {}),
        ...(customInstanceDetails ? { customInstanceDetails } : {}),
        type: type as any,
        ...(!refresh
          ? {
              inBetweenSteps: isBetweenSteps,
            }
          : {}),
        ...(picture ? { picture } : {}),
        profile: username,
        providerIdentifier: provider,
        token,
        refreshToken,
        ...(expiresIn
          ? { tokenExpiration: new Date(Date.now() + expiresIn * 1000) }
          : {}),
        internalId,
        organizationId: org,
        deletedAt: null,
        refreshNeeded: false,
      },
    }));

    if (oneTimeToken) {
      const rootId =
        (
          await this._integration.model.integration.findFirst({
            where: {
              organizationId: org,
              internalId: internalId,
            },
          })
        )?.rootInternalId || internalId.split('_').pop()!;

      await this._integration.model.integration.updateMany({
        where: {
          id: {
            not: upsert.id,
          },
          rootInternalId: rootId,
        },
        data: {
          token,
          refreshToken,
          refreshNeeded: false,
          ...(expiresIn
            ? { tokenExpiration: new Date(Date.now() + expiresIn * 1000) }
            : {}),
        },
      });
    }

    return upsert;
  }

  needsToBeRefreshed() {
    return this._integration.model.integration.findMany({
      where: {
        tokenExpiration: {
          lte: dayjs().add(1, 'day').toDate(),
        },
        inBetweenSteps: false,
        deletedAt: null,
        refreshNeeded: false,
      },
    });
  }

  async setBetweenRefreshSteps(id: string) {
    return this._integration.model.integration.update({
      where: {
        id,
      },
      data: {
        inBetweenSteps: true,
      },
    });
  }
  refreshNeeded(org: string, id: string) {
    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        refreshNeeded: true,
      },
    });
  }

  updateNameAndUrl(id: string, name: string, url: string) {
    return this._integration.model.integration.update({
      where: {
        id,
      },
      data: {
        ...(name ? { name } : {}),
        ...(url ? { picture: url } : {}),
      },
    });
  }

  getIntegrationById(org: string, id: string) {
    return this._integration.model.integration.findFirst({
      where: {
        organizationId: org,
        id,
      },
    });
  }

  async getIntegrationForOrder(
    id: string,
    order: string,
    user: string,
    org: string
  ) {
    const integration = await this._posts.model.post.findFirst({
      where: {
        integrationId: id,
        submittedForOrder: {
          id: order,
          messageGroup: {
            OR: [
              { sellerId: user },
              { buyerId: user },
              { buyerOrganizationId: org },
            ],
          },
        },
      },
      select: {
        integration: {
          select: {
            id: true,
            name: true,
            picture: true,
            inBetweenSteps: true,
            providerIdentifier: true,
          },
        },
      },
    });

    return integration?.integration;
  }

  async updateOnCustomerName(org: string, id: string, name: string) {
    const customer = !name
      ? undefined
      : (await this._customers.model.customer.findFirst({
          where: {
            orgId: org,
            name,
          },
        })) ||
        (await this._customers.model.customer.create({
          data: {
            name,
            orgId: org,
          },
        }));

    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        customer: !customer
          ? { disconnect: true }
          : {
              connect: {
                id: customer.id,
              },
            },
      },
    });
  }

  updateIntegrationGroup(org: string, id: string, group: string) {
    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: !group
        ? {
            customer: {
              disconnect: true,
            },
          }
        : {
            customer: {
              connect: {
                id: group,
              },
            },
          },
    });
  }

  customers(orgId: string) {
    return this._customers.model.customer.findMany({
      where: {
        orgId,
        deletedAt: null,
      },
    });
  }

  getIntegrationsList(org: string) {
    return this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        deletedAt: null,
      },
      include: {
        customer: true,
      },
    });
  }

  async scrubIntegrationsForMetaUser(
    metaUserId: string,
    providerIdentifiers: string[]
  ) {
    const matches = await this._integration.model.integration.findMany({
      where: {
        deletedAt: null,
        providerIdentifier: {
          in: providerIdentifiers,
        },
        OR: [
          {
            rootInternalId: metaUserId,
          },
          {
            internalId: metaUserId,
          },
        ],
      },
      select: {
        id: true,
        organizationId: true,
        providerIdentifier: true,
        name: true,
        internalId: true,
        rootInternalId: true,
      },
    });

    if (!matches.length) {
      return [];
    }

    for (const match of matches) {
      const oldRootId = match.rootInternalId || match.internalId;
      await this._integration.model.integration.update({
        where: {
          id: match.id,
        },
        data: {
          deletedAt: new Date(),
          disabled: true,
          refreshNeeded: true,
          token: `deleted_${makeId(24)}`,
          refreshToken: null,
          tokenExpiration: null,
          profile: null,
          picture: null,
          name: `Deleted ${match.providerIdentifier} connection`,
          internalId: `deleted_${match.internalId}_${makeId(10)}`,
          rootInternalId: `deleted_${oldRootId}_${makeId(10)}`,
          customInstanceDetails: null,
          additionalSettings: '[]',
        },
      });
    }

    return matches;
  }

  async disableChannel(org: string, id: string) {
    await this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        disabled: true,
        disabledByBilling: false,
      },
    });
  }

  async enableChannel(org: string, id: string) {
    await this.withChannelAllowance(org, tx => tx.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        disabled: false,
        disabledByBilling: false,
      },
    }));
  }

  getPostsForChannel(org: string, id: string) {
    return this._posts.model.post.groupBy({
      by: ['group'],
      where: {
        organizationId: org,
        integrationId: id,
        deletedAt: null,
      },
    });
  }

  deleteChannel(org: string, id: string) {
    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        deletedAt: new Date(),
      },
    });
  }

  async checkForDeletedOnceAndUpdate(org: string, page: string) {
    return this._integration.model.integration.updateMany({
      where: {
        organizationId: org,
        internalId: page,
        deletedAt: {
          not: null,
        },
      },
      data: {
        internalId: makeId(10),
      },
    });
  }

  async disableIntegrations(org: string, totalChannels: number) {
    if (totalChannels <= 0) {
      return { count: 0 };
    }

    const getChannels = await this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        disabled: false,
        deletedAt: null,
      },
      take: totalChannels,
      select: {
        id: true,
      },
    });

    if (!getChannels.length) {
      return { count: 0 };
    }

    return this._integration.model.integration.updateMany({
      where: {
        organizationId: org,
        id: {
          in: getChannels.map((channel) => channel.id),
        },
        disabled: false,
        deletedAt: null,
      },
      data: {
        disabled: true,
        disabledByBilling: true,
      },
    });
  }

  async enableBillingDisabledIntegrations(
    org: string,
    totalChannels: number
  ) {
    if (totalChannels <= 0) {
      return { count: 0 };
    }

    return this.withChannelAllowance(org, async tx => {
      const getChannels = await tx.integration.findMany({
        where: {
          organizationId: org,
          disabled: true,
          disabledByBilling: true,
          deletedAt: null,
        },
        take: totalChannels,
        select: {
          id: true,
        },
      });

      if (!getChannels.length) {
        return { count: 0 };
      }

      return tx.integration.updateMany({
        where: {
          organizationId: org,
          id: {
            in: getChannels.map((channel) => channel.id),
          },
          disabled: true,
          disabledByBilling: true,
          deletedAt: null,
        },
        data: {
          disabled: false,
          disabledByBilling: false,
        },
      });
    });
  }

  getPlugsByIntegrationId(org: string, id: string) {
    return this._plugs.model.plugs.findMany({
      where: {
        organizationId: org,
        integrationId: id,
      },
    });
  }

  createOrUpdatePlug(org: string, integrationId: string, body: PlugDto) {
    return this._plugs.model.plugs.upsert({
      where: {
        organizationId: org,
        plugFunction_integrationId: {
          integrationId,
          plugFunction: body.func,
        },
      },
      create: {
        integrationId,
        organizationId: org,
        plugFunction: body.func,
        data: JSON.stringify(body.fields),
        activated: true,
      },
      update: {
        data: JSON.stringify(body.fields),
      },
      select: {
        activated: true,
      },
    });
  }

  changePlugActivation(orgId: string, plugId: string, status: boolean) {
    return this._plugs.model.plugs.update({
      where: {
        organizationId: orgId,
        id: plugId,
      },
      data: {
        activated: !!status,
      },
    });
  }

  async loadExisingData(
    methodName: string,
    integrationId: string,
    id: string[]
  ) {
    return this._exisingPlugData.model.exisingPlugData.findMany({
      where: {
        integrationId,
        methodName,
        value: {
          in: id,
        },
      },
    });
  }

  async saveExisingData(
    methodName: string,
    integrationId: string,
    value: string[]
  ) {
    return this._exisingPlugData.model.exisingPlugData.createMany({
      data: value.map((p) => ({
        integrationId,
        methodName,
        value: p,
      })),
    });
  }

  async getPostingTimes(orgId: string, integrationsId?: string) {
    return this._integration.model.integration.findMany({
      where: {
        ...(integrationsId ? { id: integrationsId } : {}),
        organizationId: orgId,
        disabled: false,
        deletedAt: null,
      },
      select: {
        postingTimes: true,
      },
    });
  }
}
