// Shared wire contract. The server owns classification. The client separately
// validates the action and binds the response to its saved submission identity.
export const CLOSED_WORKFLOW_STATES: readonly string[] = [
  'COMPLETED', 'FAILED', 'CANCELLED', 'TERMINATED', 'TIMED_OUT',
];

const states = [
  'unavailable', 'uncertain', 'published', 'reconnect-required',
  'failed-before-provider', 'failed', 'processing',
] as const;

export type SubmissionDestination = {
  integrationId: string;
  postId: string;
  generation: number;
  providerState: string;
  postState: string;
  workflowState: string;
  state: (typeof states)[number];
  recoverability: 'locked' | 'complete' | 'resume-dispatch' | 'retry-before-provider';
};

export type SubmissionStatus = {
  submissionId: string;
  destinations: SubmissionDestination[];
};

export function validSubmissionAction(item: SubmissionDestination) {
  switch (item.recoverability) {
    case 'locked':
      return true;
    case 'complete':
      return item.state === 'published' && item.providerState === 'SUCCEEDED' &&
        item.postState === 'PUBLISHED';
    case 'resume-dispatch':
      return item.providerState === 'READY' && item.state === 'processing' &&
        item.postState === 'QUEUE';
    case 'retry-before-provider':
      return item.providerState === 'READY' && item.state === 'failed-before-provider' &&
        ['ERROR', 'QUEUE'].includes(item.postState) && CLOSED_WORKFLOW_STATES.includes(item.workflowState);
    default:
      return false;
  }
}

export function readSubmissionStatus(
  response: unknown,
  journal: { attemptId: string; destinationIds: string[] }
): SubmissionStatus {
  const value = response as SubmissionStatus;
  const ids = new Set(journal.destinationIds);
  if (!value || value.submissionId !== journal.attemptId || !Array.isArray(value.destinations) ||
      value.destinations.length !== ids.size || !ids.size || ids.size !== journal.destinationIds.length ||
      new Set(value.destinations.map(item => item?.postId)).size !== ids.size ||
      !value.destinations.every(item => item && ids.delete(item.integrationId) &&
        typeof item.postId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(item.postId) &&
        Number.isSafeInteger(item.generation) && item.generation > 0 &&
        ['READY', 'IN_FLIGHT', 'UNCERTAIN', 'SUCCEEDED'].includes(item.providerState) &&
        typeof item.postState === 'string' && typeof item.workflowState === 'string' &&
        states.includes(item.state) && validSubmissionAction(item))) {
    throw new Error('The publishing status could not be verified. Your attempt remains locked.');
  }
  return value;
}
