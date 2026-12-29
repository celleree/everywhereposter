import dayjs from 'dayjs';
import { useLaunchStore, type SelectedIntegrations } from './store';
import {
  useGuidedComposerStore,
  CAPTION_MODES,
  GUIDED_COMPOSER_STEPS,
} from './guided.composer.store';

const STORAGE_PREFIX = 'everywhereposter:create-draft:v1:';
export const MAX_BYTES = 1_000_000;
const GUIDED_FIELDS = [
  'composerStep',
  'sourceMediaId',
  'transcriptionStatus',
  'transcriptionError',
  'additionalContext',
  'captionMode',
  'sourceCaption',
  'generationStatus',
  'generatedResponse',
  'generationError',
  'generationInputFingerprint',
  'reviewDrafts',
] as const;
type GuidedState = ReturnType<typeof useGuidedComposerStore.getState>;
type Values = ReturnType<typeof useLaunchStore.getState>['global'];
type StoredValues = Array<{
  id: string;
  content: string;
  delay: number;
  media: Array<{ id: string; alt?: string; thumbnailTimestamp?: number }>;
}>;
export type Journal = {
  destinationIds: string[];
  startedAt: number;
  attemptId: string;
  durableImmediate?: true;
};
export const immediateReceiptKey = (scope: string) => `${scope}:immediate-receipt:v1`;
export function readImmediateReceipt(raw: string | null): Journal | null {
  if (raw === null) return null;
  if (raw.length > 20000) throw new Error('The saved publishing receipt is too large. It has been retained.');
  const value = JSON.parse(raw);
  if (!value ||
      Object.keys(value).sort().join(',') !== 'attemptId,destinationIds,durableImmediate,startedAt' ||
      value.durableImmediate !== true || !Number.isFinite(value.startedAt) ||
      typeof value.attemptId !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(value.attemptId) ||
      !Array.isArray(value.destinationIds) || !value.destinationIds.length || value.destinationIds.length > 100 ||
      new Set(value.destinationIds).size !== value.destinationIds.length ||
      !value.destinationIds.every((id: unknown) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id))) {
    throw new Error('The saved publishing receipt could not be verified. It has been retained.');
  }
  return value;
}
type StoredDestination = {
  id: string;
  settings: Record<string, unknown>;
  automaticYoutubeTitle?: SelectedIntegrations['automaticYoutubeTitle'];
};

function storedDestination(
  id: string,
  item: Pick<StoredDestination, 'settings' | 'automaticYoutubeTitle'>
): StoredDestination {
  const { settings, automaticYoutubeTitle: seed } = item;
  const destination: StoredDestination = { id, settings };
  if (
    seed && (seed.mediaId === null || typeof seed.mediaId === 'string') &&
    typeof seed.value === 'string' && seed.value.length <= 100 && seed.value === settings?.title
  ) {
    destination.automaticYoutubeTitle = { mediaId: seed.mediaId, value: seed.value };
  }
  return destination;
}

export type ComposerDraft = {
  version: 1;
  userId: string;
  orgId: string;
  savedAt: number;
  global: StoredValues;
  internal: Array<{
    destinationId: string;
    integrationValue: StoredValues;
    inheritRootMedia: boolean;
  }>;
  destinations: StoredDestination[];
  current: string;
  date: string;
  repeater: number | null;
  tags: Array<{ label: string; value: string }>;
  guided: Pick<GuidedState, (typeof GUIDED_FIELDS)[number]> & {
    unsupportedDestinationIds: string[];
  };
  timing: 'now' | 'schedule';
  journal: Journal | null;
};

// Draft data is JSON, never a serialized user, integration, file, ref or provider cache.
export function draftJson(value: unknown, depth = 0): any {
  if (depth > 12) throw new Error('Draft settings are too deeply nested.');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (value.length > 100_000)
      throw new Error('Draft text is too large to recover.');
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value) && value.length <= 100)
    return value.map((item) => draftJson(item, depth + 1));
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key, item]) =>
            !/(__proto__|constructor|prototype|password|secret|token|credential|authorization|api.?key)/i.test(
              key
            ) && item !== undefined
        )
        .map(([key, item]) => [key, draftJson(item, depth + 1)])
    );
  }
  throw new Error('This draft contains an unsupported value.');
}
const storedValues = (values: Values): StoredValues =>
  values.map((value) => ({
    id: value.id,
    content: value.content,
    delay: value.delay || 0,
    media: value.media.map((media) => {
      const editable = media as typeof media & {
        alt?: string | null;
        thumbnailTimestamp?: number | null;
      };
      return {
        id: media.id,
        ...(editable.alt != null ? { alt: editable.alt } : {}),
        ...(editable.thumbnailTimestamp != null
          ? { thumbnailTimestamp: editable.thumbnailTimestamp }
          : {}),
      };
    }),
  }));
export const composerDraftKey = (userId: string, orgId: string) =>
  `${STORAGE_PREFIX}${encodeURIComponent(userId)}:${encodeURIComponent(orgId)}`;
export function snapshotComposerDraft(
  userId: string,
  orgId: string,
  timing: ComposerDraft['timing'],
  journal: Journal | null
): ComposerDraft {
  const launch = useLaunchStore.getState();
  const guided = useGuidedComposerStore.getState();
  return draftJson({
    version: 1,
    userId,
    orgId,
    savedAt: Date.now(),
    global: storedValues(launch.global),
    internal: launch.internal.map((item) => ({
      destinationId: item.integration.id,
      integrationValue: storedValues(item.integrationValue),
      inheritRootMedia: !!item.inheritRootMedia,
    })),
    destinations: launch.selectedIntegrations.map((item) => storedDestination(item.integration.id, item)),
    current: launch.current,
    date: launch.date.toISOString(),
    repeater: launch.repeater ?? null,
    tags: launch.tags,
    guided: {
      ...Object.fromEntries(
        GUIDED_FIELDS.map((field) => [field, guided[field]])
      ),
      unsupportedDestinationIds: guided.unsupportedDestinations.map(
        ({ id }) => id
      ),
    },
    timing,
    journal,
  });
}
function requireDraft(condition: unknown): asserts condition {
  if (!condition)
    throw new Error(
      'The saved composer draft could not be read. It has been kept for recovery.'
    );
}
export function readComposerDraft(
  raw: string,
  userId: string,
  orgId: string
): ComposerDraft {
  requireDraft(raw.length <= MAX_BYTES);
  const draft = draftJson(JSON.parse(raw));
  requireDraft(
    draft &&
      draft.version === 1 &&
      draft.userId === userId &&
      draft.orgId === orgId &&
      Number.isFinite(draft.savedAt)
  );
  const valuesValid = (values: any) =>
    Array.isArray(values) &&
    values.length <= 100 &&
    values.every(
      (value: any) =>
        value &&
        typeof value.id === 'string' &&
        typeof value.content === 'string' &&
        Number.isFinite(value.delay) &&
        value.delay >= 0 &&
        Array.isArray(value.media) &&
        value.media.every(
          (media: any) =>
            media &&
            typeof media.id === 'string' &&
            /^[a-zA-Z0-9_-]{1,128}$/.test(media.id) &&
            (media.alt == null || typeof media.alt === 'string') &&
            (media.thumbnailTimestamp == null ||
              (Number.isFinite(media.thumbnailTimestamp) &&
                media.thumbnailTimestamp >= 0))
        )
    );
  requireDraft(
    valuesValid(draft.global) &&
      draft.global.length > 0 &&
      Array.isArray(draft.internal) &&
      draft.internal.every(
        (item: any) =>
          item &&
          typeof item.destinationId === 'string' &&
          typeof item.inheritRootMedia === 'boolean' &&
          valuesValid(item.integrationValue)
      )
  );
  requireDraft(
    Array.isArray(draft.destinations) &&
      draft.destinations.every(
        (item: any) =>
          item &&
          typeof item.id === 'string' &&
          item.settings &&
          !Array.isArray(item.settings) &&
          typeof item.settings === 'object'
      )
  );
  requireDraft(
    typeof draft.current === 'string' &&
      typeof draft.date === 'string' &&
      dayjs(draft.date).isValid() &&
      (draft.repeater === null || Number.isFinite(draft.repeater))
  );
  requireDraft(
    Array.isArray(draft.tags) &&
      draft.tags.every(
        (item: any) =>
          item &&
          typeof item.label === 'string' &&
          typeof item.value === 'string'
      )
  );
  const guided = draft.guided;
  requireDraft(
    guided &&
      GUIDED_COMPOSER_STEPS.includes(guided.composerStep) &&
      CAPTION_MODES.includes(guided.captionMode)
  );
  requireDraft(
    ['additionalContext', 'sourceCaption'].every(
      (key) => typeof guided[key] === 'string'
    ) &&
      (guided.sourceMediaId === null ||
        typeof guided.sourceMediaId === 'string')
  );
  requireDraft(
    ['IDLE', 'PENDING', 'PROCESSING', 'READY', 'FAILED'].includes(
      guided.transcriptionStatus
    ) &&
      ['idle', 'loading', 'complete', 'partial', 'failed'].includes(
        guided.generationStatus
      )
  );
  requireDraft(
    [
      'transcriptionError',
      'generationError',
      'generationInputFingerprint',
    ].every((key) => guided[key] === null || typeof guided[key] === 'string')
  );
  const warningsValid = (warnings: any) =>
    Array.isArray(warnings) &&
    warnings.every(
      (warning: any) =>
        warning &&
        typeof warning.code === 'string' &&
        typeof warning.message === 'string'
    );
  requireDraft(
    guided.generatedResponse === null ||
      (guided.generatedResponse &&
        Array.isArray(guided.generatedResponse.results) &&
        warningsValid(guided.generatedResponse.warnings) &&
        typeof guided.generatedResponse.requestId === 'string' &&
        ['complete', 'partial', 'failed'].includes(
          guided.generatedResponse.status
        ) &&
        guided.generatedResponse.results.every(
          (result: any) =>
            result &&
            typeof result.platform === 'string' &&
            typeof result.draft === 'string' &&
            ['generated', 'original', 'adapted'].includes(result.origin) &&
            warningsValid(result.warnings)
        ))
  );
  requireDraft(
    Array.isArray(guided.unsupportedDestinationIds) &&
      guided.unsupportedDestinationIds.every(
        (id: unknown) => typeof id === 'string'
      )
  );
  requireDraft(
    guided.reviewDrafts &&
      !Array.isArray(guided.reviewDrafts) &&
      Object.values(guided.reviewDrafts).every(
        (item: any) =>
          item &&
          [
            'destinationId',
            'caption',
            'baselineCaption',
            'originalCaption',
            'sourceFingerprint',
          ].every((key) => typeof item[key] === 'string') &&
          typeof item.enabled === 'boolean' &&
          warningsValid(item.warnings) &&
          ['generated', 'original', 'adapted'].includes(item.baselineSource) &&
          ['generated', 'original', 'adapted', 'edited'].includes(item.source)
      )
  );
  requireDraft(
    ['now', 'schedule'].includes(draft.timing) &&
      (draft.journal === null ||
        (draft.journal &&
          Number.isFinite(draft.journal.startedAt) &&
          typeof draft.journal.attemptId === 'string' &&
          (draft.journal.durableImmediate === undefined ||
            (draft.journal.durableImmediate === true && draft.timing === 'now' &&
              /^[a-zA-Z0-9_-]{16,128}$/.test(draft.journal.attemptId))) &&
          Array.isArray(draft.journal.destinationIds) &&
          draft.journal.destinationIds.every(
            (id: unknown) => typeof id === 'string'
          )))
  );
  // Only the validated envelope fields cross the persistence boundary.
  return {
    version: draft.version,
    userId: draft.userId,
    orgId: draft.orgId,
    savedAt: draft.savedAt,
    global: storedValues(draft.global),
    internal: draft.internal.map((item: any) => ({
      destinationId: item.destinationId,
      integrationValue: storedValues(item.integrationValue),
      inheritRootMedia: item.inheritRootMedia,
    })),
    destinations: draft.destinations.map((item: StoredDestination) => storedDestination(item.id, item)),
    current: draft.current,
    date: draft.date,
    repeater: draft.repeater,
    tags: draft.tags.map(({ label, value }: any) => ({ label, value })),
    timing: draft.timing,
    journal: draft.journal && {
      startedAt: draft.journal.startedAt,
      attemptId: draft.journal.attemptId,
      destinationIds: draft.journal.destinationIds,
      ...(draft.journal.durableImmediate ? { durableImmediate: true } : {}),
    },
    guided: {
      ...Object.fromEntries(
        GUIDED_FIELDS.map((field) => [field, guided[field]])
      ),
      unsupportedDestinationIds: guided.unsupportedDestinationIds,
    },
  } as ComposerDraft;
}
