import { createRef } from 'react';
import dayjs from 'dayjs';
import type { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import type { Integrations } from '@gitroom/frontend/components/launches/calendar.context';
import { useLaunchStore } from './store';
import { useGuidedComposerStore } from './guided.composer.store';
import type { ComposerDraft } from './composer.draft.storage';

export const INTERRUPTED_GENERATION =
  'Caption generation was interrupted. Your saved edits are retained. Continue when you are ready to try again.';

export async function hydrateComposerDraft(
  draft: ComposerDraft,
  integrations: Integrations[],
  fetcher: ReturnType<typeof useFetch>,
  canCommit = () => true
) {
  const byId = new Map(
    integrations.map((integration) => [integration.id, integration])
  );
  if (
    !draft.destinations.every(({ id }) => {
      const integration = byId.get(id);
      return (
        integration && !integration.disabled && !integration.inBetweenSteps
      );
    }) ||
    !draft.internal.every((item) => byId.has(item.destinationId))
  )
    throw new Error(
      'Some saved destinations are unavailable. Your captions and settings are still saved. Reconnect the accounts and retry recovery.'
    );
  const mediaIds = [
    ...new Set(
      [
        ...draft.global,
        ...draft.internal.flatMap((item) => item.integrationValue),
      ].flatMap((value) => value.media.map(({ id }) => id))
    ),
  ];
  const media = new Map(
    await Promise.all(
      mediaIds.map(async (id) => {
        const response = await fetcher(`/media/${encodeURIComponent(id)}`, {
          method: 'GET',
        });
        const item = response.ok ? await response.json() : null;
        if (
          !item ||
          item.id !== id ||
          typeof item.path !== 'string' ||
          !item.path ||
          /^(blob:|data:|file:)/i.test(item.path)
        )
          throw new Error(
            'Some saved media is unavailable. Your captions and settings are still saved. Retry recovery when the media is available.'
          );
        return [
          id,
          {
            id,
            path: item.path,
            type: item.type,
            originalName: item.originalName,
            thumbnail: item.thumbnail,
          },
        ] as const;
      })
    )
  );
  if (!canCommit()) return;
  const values = (
    stored: ComposerDraft['global']
  ): ReturnType<typeof useLaunchStore.getState>['global'] =>
    stored.map((value) => ({
      ...value,
      media: value.media.map((item) => ({ ...media.get(item.id)!, ...item })),
    }));
  const interrupted = draft.guided.generationStatus === 'loading';
  useLaunchStore.setState({
    integrations,
    global: values(draft.global),
    internal: draft.internal.map((item) => ({
      integration: byId.get(item.destinationId)!,
      integrationValue: values(item.integrationValue),
      inheritRootMedia: item.inheritRootMedia,
    })),
    selectedIntegrations: draft.destinations.map((item) => ({
      integration: byId.get(item.id)!,
      settings: item.settings,
      automaticYoutubeTitle: item.automaticYoutubeTitle,
      ref: createRef(),
    })),
    current: byId.has(draft.current) ? draft.current : 'global',
    date: dayjs(draft.date),
    tags: draft.tags,
    repeater: draft.repeater ?? undefined,
  });
  const { unsupportedDestinationIds, ...guidedValues } = draft.guided;
  useGuidedComposerStore.setState({
    ...guidedValues,
    generationStatus: interrupted ? 'failed' : draft.guided.generationStatus,
    generationError: interrupted
      ? INTERRUPTED_GENERATION
      : draft.guided.generationError,
    generationProgress: '',
    unsupportedDestinations: draft.guided.unsupportedDestinationIds
      .map((id) => byId.get(id))
      .filter((item): item is Integrations => !!item),
    transcriptionStatus: draft.guided.sourceMediaId ? 'PROCESSING' : 'IDLE',
    reviewDrafts: Object.fromEntries(
      Object.entries(draft.guided.reviewDrafts).map(([id, item]) => [
        id,
        {
          ...item,
          regenerationStatus: 'idle',
          regenerationRequestToken: null,
          regenerationError: null,
        },
      ])
    ),
  });
}
