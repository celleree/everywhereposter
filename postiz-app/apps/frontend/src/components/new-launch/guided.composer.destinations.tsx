'use client';

import React, { FC, useMemo, useState } from 'react';
import clsx from 'clsx';
import { useShallow } from 'zustand/react/shallow';
import ImageWithFallback from '@gitroom/react/helpers/image.with.fallback';
import { Integrations } from '@gitroom/frontend/components/launches/calendar.context';
import { useLaunchStore } from '@gitroom/frontend/components/new-launch/store';

type GuidedPlatformIdentity = {
  key: string;
  label: string;
};

const GUIDED_PLATFORM_IDENTITIES: Record<string, GuidedPlatformIdentity> = {
  devto: { key: 'devto', label: 'Dev.to' },
  x: { key: 'x', label: 'X' },
  linkedin: { key: 'linkedin', label: 'LinkedIn' },
  'linkedin-page': { key: 'linkedin', label: 'LinkedIn' },
  reddit: { key: 'reddit', label: 'Reddit' },
  medium: { key: 'medium', label: 'Medium' },
  hashnode: { key: 'hashnode', label: 'Hashnode' },
  facebook: { key: 'facebook', label: 'Facebook' },
  instagram: { key: 'instagram', label: 'Instagram' },
  'instagram-standalone': { key: 'instagram', label: 'Instagram' },
  youtube: { key: 'youtube', label: 'YouTube' },
  tiktok: { key: 'tiktok', label: 'TikTok' },
  pinterest: { key: 'pinterest', label: 'Pinterest' },
  dribbble: { key: 'dribbble', label: 'Dribbble' },
  threads: { key: 'threads', label: 'Threads' },
  discord: { key: 'discord', label: 'Discord' },
  slack: { key: 'slack', label: 'Slack' },
  kick: { key: 'kick', label: 'Kick' },
  twitch: { key: 'twitch', label: 'Twitch' },
  mastodon: { key: 'mastodon', label: 'Mastodon' },
  bluesky: { key: 'bluesky', label: 'Bluesky' },
  lemmy: { key: 'lemmy', label: 'Lemmy' },
  wrapcast: { key: 'wrapcast', label: 'Warpcast' },
  telegram: { key: 'telegram', label: 'Telegram' },
  nostr: { key: 'nostr', label: 'Nostr' },
  vk: { key: 'vk', label: 'VK' },
  wordpress: { key: 'wordpress', label: 'WordPress' },
  listmonk: { key: 'listmonk', label: 'Listmonk' },
  gmb: { key: 'gmb', label: 'Google Business' },
  moltbook: { key: 'moltbook', label: 'Moltbook' },
  skool: { key: 'skool', label: 'Skool' },
  whop: { key: 'whop', label: 'Whop' },
  mewe: { key: 'mewe', label: 'MeWe' },
};

const formatUnknownPlatformName = (identifier: string) =>
  identifier
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase());

export const getGuidedPlatformIdentity = (
  identifier?: string
): GuidedPlatformIdentity => {
  const normalizedIdentifier = identifier || 'other';

  return (
    GUIDED_PLATFORM_IDENTITIES[normalizedIdentifier] || {
      key: normalizedIdentifier,
      label: formatUnknownPlatformName(normalizedIdentifier),
    }
  );
};

export const getGuidedAvailableIntegrations = (
  integrations: Integrations[]
) =>
  integrations.filter(
    (integration) =>
      !integration.disabled &&
      !integration.inBetweenSteps &&
      !integration.refreshNeeded
  );

const GuidedPlatformIcon: FC<{
  identifier?: string;
  platformName: string;
}> = ({ identifier, platformName }) => {
  const [failed, setFailed] = useState(false);
  const iconSource =
    identifier === 'youtube'
      ? '/icons/platforms/youtube.svg'
      : `/icons/platforms/${identifier || 'other'}.png`;

  if (failed) {
    return (
      <span
        role="img"
        aria-label={`${platformName} icon unavailable`}
        data-testid={`platform-icon-fallback-${platformName}`}
        className="absolute -bottom-[2px] -end-[4px] z-10 flex h-[18px] w-[18px] items-center justify-center rounded-[5px] border border-newBorder bg-newSettings text-[9px] font-[800] uppercase text-textColor/75"
      >
        {platformName.slice(0, 1) || '?'}
      </span>
    );
  }

  return (
    <img
      src={iconSource}
      alt={platformName}
      width={18}
      height={18}
      data-testid={`platform-icon-${platformName}`}
      onError={() => setFailed(true)}
      className="absolute -bottom-[2px] -end-[4px] z-10 h-[18px] w-[18px] rounded-[5px]"
    />
  );
};

const BrandSelection: FC<{
  label: string;
  accounts: Integrations[];
  selectedIds: Set<string>;
  disabled: boolean;
  addAccount: (account: Integrations) => void;
}> = ({ label, accounts, selectedIds, disabled, addAccount }) => {
  const remaining = accounts.filter(({ id }) => !selectedIds.has(id));
  const action = remaining.length
    ? `Add ${remaining.length} ${remaining.length === 1 ? 'account' : 'accounts'}`
    : 'All selected';

  return (
    <button
      type="button"
      disabled={disabled || !remaining.length}
      aria-label={`${action} for ${label}`}
      className="min-h-[44px] shrink-0 rounded-[9px] border border-newBorder px-[12px] text-[12px] font-[600] text-textColor hover:bg-boxHover disabled:opacity-60"
      onClick={() => remaining.forEach(addAccount)}
    >
      {action}
    </button>
  );
};

export const GuidedComposerDestinations: FC<{
  disabled?: boolean;
}> = ({ disabled = false }) => {
  const {
    integrations,
    selectedIntegrations,
    addOrRemoveSelectedIntegration,
    setSelectedIntegrations,
  } = useLaunchStore(
    useShallow((state) => ({
      integrations: state.integrations,
      selectedIntegrations: state.selectedIntegrations,
      addOrRemoveSelectedIntegration: state.addOrRemoveSelectedIntegration,
      setSelectedIntegrations: state.setSelectedIntegrations,
    }))
  );

  const availableIntegrations = useMemo(
    () => getGuidedAvailableIntegrations(integrations),
    [integrations]
  );
  const selectedIds = useMemo(
    () =>
      new Set(
        selectedIntegrations.map((selected) => selected.integration.id)
      ),
    [selectedIntegrations]
  );
  const selectedCount = availableIntegrations.filter((integration) =>
    selectedIds.has(integration.id)
  ).length;
  const [groupBy, setGroupBy] = useState<'Brand' | 'Platform'>('Platform');
  const hasBrands = availableIntegrations.some(
    ({ customer }) => customer?.id && customer.name?.trim()
  );
  const byBrand = hasBrands && groupBy === 'Brand';
  const groupedIntegrations = useMemo(() => {
    const groups = new Map<
      string,
      { identity: GuidedPlatformIdentity; integrations: Integrations[] }
    >();

    availableIntegrations.forEach((integration) => {
      const { customer } = integration;
      const identity = !byBrand
        ? getGuidedPlatformIdentity(integration.identifier)
        : customer?.id && customer.name?.trim()
        ? { key: customer.id, label: customer.name }
        : { key: '', label: 'No brand assigned' };
      const existingGroup = groups.get(identity.key);

      groups.set(identity.key, {
        identity,
        integrations: [
          ...(existingGroup?.integrations || []),
          integration,
        ],
      });
    });

    return Array.from(groups.values()).sort((left, right) =>
      left.identity.label.localeCompare(right.identity.label)
    );
  }, [availableIntegrations, byBrand]);

  const selectAll = () => {
    const currentSettings = new Map(
      selectedIntegrations.map((selected) => [
        selected.integration.id,
        selected.settings,
      ])
    );

    setSelectedIntegrations(
      availableIntegrations.map((integration) => ({
        selectedIntegrations: integration,
        settings: currentSettings.get(integration.id) || {},
      }))
    );
  };

  return (
    <div className="mx-auto w-full max-w-[1600px] px-[32px] py-[24px] mobile:px-[10px] mobile:py-[12px]">
      <section className="rounded-[16px] border border-newBorder bg-newBgColorInner p-[16px] mobile:rounded-[14px] mobile:p-[12px]">
        <div className="flex items-start justify-between gap-[14px] mobile:flex-col mobile:gap-[12px]">
          <div>
            <h2 className="text-[18px] font-[700] text-textColor">
              Choose accounts
            </h2>
            <p className="mt-[3px] text-[12px] text-textColor/60">
              {selectedCount} of {availableIntegrations.length}{' '}
              {availableIntegrations.length === 1 ? 'account' : 'accounts'} selected
            </p>
          </div>

          <div className="flex gap-[8px] mobile:w-full">
            <button
              type="button"
              disabled={
                disabled ||
                availableIntegrations.length === 0 ||
                selectedCount === availableIntegrations.length
              }
              onClick={selectAll}
              className="min-h-[44px] rounded-[9px] border border-newBorder bg-newBgColor px-[14px] py-[8px] text-[12px] font-[700] text-textColor disabled:cursor-not-allowed disabled:opacity-45 mobile:flex-1"
            >
              Select all
            </button>
            <button
              type="button"
              disabled={disabled || selectedCount === 0}
              onClick={() => setSelectedIntegrations([])}
              className="min-h-[44px] rounded-[9px] border border-newBorder bg-newBgColor px-[14px] py-[8px] text-[12px] font-[700] text-textColor disabled:cursor-not-allowed disabled:opacity-45 mobile:flex-1"
            >
              Deselect all
            </button>
          </div>
        </div>

        {hasBrands && (
          <div
            role="group"
            aria-label="Group accounts by"
            className="mt-[16px] flex items-center gap-[6px] text-[13px] text-textColor"
          >
            <span className="me-[4px]">Group by</span>
            {(['Platform', 'Brand'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={groupBy === mode}
                disabled={disabled}
                onClick={() => setGroupBy(mode)}
                className={clsx(
                  'min-h-[44px] rounded-[10px] border px-[16px] font-[600] disabled:opacity-50',
                  groupBy === mode
                    ? 'border-ai bg-newBgLineColor'
                    : 'border-newBorder hover:bg-boxHover'
                )}
              >
                {mode}
              </button>
            ))}
          </div>
        )}
        {availableIntegrations.length === 0 ? (
          <div className="mt-[16px] rounded-[12px] border border-dashed border-newBorder bg-newBgColor px-[16px] py-[28px] text-center">
            <div className="text-[14px] font-[700] text-textColor">
              No connected accounts available
            </div>
            <p className="mx-auto mt-[6px] max-w-[480px] text-[12px] leading-[1.5] text-textColor/55">
              Connect at least one supported social account before continuing.
            </p>
          </div>
        ) : (
          <div className="mt-[16px] flex flex-col gap-[18px]">
            {groupedIntegrations.map(
              ({ identity, integrations: accounts }) => (
                <section key={identity.key}>
                  <div className="mb-[6px] flex items-center justify-between gap-[10px]">
                    <h3 className="break-words min-w-0 text-[13px] font-[700] text-textColor">
                      {identity.label}
                    </h3>
                    {byBrand && identity.key ? (
                      <BrandSelection
                        label={identity.label}
                        accounts={accounts}
                        selectedIds={selectedIds}
                        disabled={disabled}
                        addAccount={(account) =>
                          addOrRemoveSelectedIntegration(account, {})
                        }
                      />
                    ) : (
                      <span className="shrink-0 text-[11px] text-textColor/50">
                        {accounts.length} {accounts.length === 1 ? 'account' : 'accounts'}
                      </span>
                    )}
                  </div>
                  <div className="grid grid-cols-1 gap-[8px] md:grid-cols-2 xl:grid-cols-3">
                    {accounts.map((integration) => {
                      const selected = selectedIds.has(integration.id);
                      const existingSettings = selectedIntegrations.find(
                        (item) => item.integration.id === integration.id
                      )?.settings;
                      const platformName = getGuidedPlatformIdentity(
                        integration.identifier
                      ).label;
                      const descriptionId = `guided-destination-description-${integration.id}`;

                      return (
                        <button
                          key={integration.id}
                          type="button"
                          aria-pressed={selected}
                          aria-label={`${selected ? 'Deselect' : 'Select'} ${
                            integration.name
                          } on ${platformName}`}
                          aria-describedby={descriptionId}
                          disabled={disabled}
                          onClick={() =>
                            addOrRemoveSelectedIntegration(
                              integration,
                              existingSettings || {}
                            )
                          }
                          className={clsx(
                            'group flex min-h-[64px] w-full items-center gap-[10px] rounded-[12px] border bg-newBgColor px-[10px] py-[8px] text-start transition-all disabled:cursor-not-allowed disabled:opacity-55',
                            !disabled && 'hover:border-ai hover:bg-boxHover',
                            selected
                              ? 'border-ai bg-newBgLineColor'
                              : 'border-newBorder'
                          )}
                        >
                          <div className="relative h-[40px] w-[40px] min-w-[40px]">
                            <ImageWithFallback
                              fallbackSrc="/no-picture.jpg"
                              src={integration.picture || '/no-picture.jpg'}
                              alt={integration.name}
                              width={40}
                              height={40}
                              className={clsx(
                                'h-[40px] w-[40px] rounded-full border object-cover',
                                selected
                                  ? 'border-black'
                                  : 'border-transparent'
                              )}
                            />
                            <GuidedPlatformIcon
                              key={integration.identifier || 'other'}
                              identifier={integration.identifier}
                              platformName={platformName}
                            />
                          </div>

                          <div className="min-w-0 flex-1">
                            <div
                              className="truncate text-[14px] font-[700] text-textColor"
                              title={integration.name}
                            >
                              {integration.name}
                            </div>
                            <div
                              className="mt-[1px] truncate text-[12px] text-textColor/70"
                              title={byBrand && integration.display
                                ? `${platformName} · ${integration.display}`
                                : integration.display || platformName}
                            >
                              {byBrand && integration.display && (
                                <span className="font-[600]">{platformName} · </span>
                              )}
                              {integration.display || platformName}
                            </div>
                            {!byBrand && !!integration.customer?.name && (
                              <div
                                className="mt-[3px] inline-block max-w-full truncate rounded-full bg-newBgLineColor px-[7px] py-[2px] text-[10px] font-[600] uppercase tracking-[0.03em] text-textColor/70"
                                title={integration.customer.name}
                              >
                                {integration.customer.name}
                              </div>
                            )}
                          </div>

                          <div
                            className={clsx(
                              'flex h-[28px] min-w-[68px] items-center justify-center rounded-full border px-[8px] text-[10px] font-[700] uppercase tracking-[0.03em]',
                              selected
                                ? 'border-ai bg-newBgLineColor text-textColor'
                                : 'border-newBorder text-textColor/65'
                            )}
                          >
                            {selected ? 'Selected' : 'Select'}
                          </div>
                          <span id={descriptionId} className="sr-only">
                            Account details: {integration.display || platformName}
                            {!!integration.customer?.name &&
                              `, ${integration.customer.name}`}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )
            )}
          </div>
        )}
      </section>
    </div>
  );
};
