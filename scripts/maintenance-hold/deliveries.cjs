'use strict';

const {createHash} = require('node:crypto');

// The two pinned images use the SDK's default payload converter. Keep identifiers
// and hashes in memory for this bounded release session. A lost process leaves
// the durable active claim in place, requiring independent reconciliation.
class Deliveries {
  constructor(converter, requestReview, reservePost) {
    this.requestReview = requestReview;
    this.converter = converter;
    this.reservePost = reservePost;
    this.records = new Map();
  }

  park() {
    this.uncertain = true;
    this.requestReview();
    // Leave ambiguous work outstanding for reconciliation. Returning a failure here
    // could exhaust a scheduled post's retries or record a false terminal outcome.
    return new Promise(() => {});
  }

  interceptor = ({info}) => {
    if (!['postSocial', 'postComment'].includes(info.activityType)) return {};
    return {inbound: {execute: async (input, next) => {
      const {workflowId, runId} = info.workflowExecution;
      const {activityId, activityType, attempt} = info;
      const key = JSON.stringify([runId, activityId]);
      if (info.taskQueue === 'main' || this.uncertain || this.records.has(key) || attempt !== 1) {
        return this.park();
      }
      const record = {workflowId, runId, activityId, activityType, attempt};
      const posts = input.args?.[activityType === 'postSocial' ? 1 : 3];
      if (!Array.isArray(posts) || posts.length !== 1 || typeof posts[0]?.id !== 'string') return this.park();
      record.postId = posts[0].id;
      // The workflow may schedule postSocial again with a *new* activity ID if
      // saving a previous success failed. Reserve the local destination row first.
      try {
        if (!this.reservePost(record.postId)) return this.park();
      } catch {
        return this.park();
      }
      this.records.set(key, record);
      try {
        const result = await next(input);
        const results = Array.isArray(result) ? result : [result];
        if (!results.length || results.some(item => typeof item?.postId !== 'string' || !item.postId)) {
          return this.park();
        }
        record.releaseId = results[0].postId;
        record.hash = digest(this.converter.toPayload(result).data);
        return result;
      } catch {
        return this.park();
      }
    }}};
  };

  async verify(client) {
    if (this.uncertain) throw Error('Repeated publication attempt');
    const histories = new Map();
    let saved = true;
    for (const record of this.records.values()) {
      if (!record.hash) throw Error('Provider result unavailable');
      if (!histories.has(record.runId)) {
        const handle = client.workflow.getHandle(record.workflowId, record.runId);
        histories.set(record.runId, (await handle.fetchHistory()).events);
      }
      const events = histories.get(record.runId);
      const scheduled = events.find(e => {
        const a = e.activityTaskScheduledEventAttributes;
        return a?.activityId === record.activityId && a.activityType.name === record.activityType;
      });
      if (!scheduled) throw Error('Scheduled activity unavailable');
      const matches = attrs => String(attrs?.scheduledEventId) === String(scheduled.eventId);
      const started = events.find(e => matches(e.activityTaskStartedEventAttributes));
      const completion = events.find(e => matches(e.activityTaskCompletedEventAttributes));
      const payloads = completion?.activityTaskCompletedEventAttributes.result?.payloads;
      if (started?.activityTaskStartedEventAttributes.attempt !== record.attempt ||
          payloads?.length !== 1 || !payloads[0].data || digest(payloads[0].data) !== record.hash) {
        throw Error('Durable publication receipt mismatch');
      }
      // updatePost is a separate activity on main. Keep main available until the
      // workflow has committed the matching application update for this delivery.
      const update = events.find(e => {
        const a = e.activityTaskScheduledEventAttributes;
        if (a?.activityType?.name !== 'updatePost') return false;
        const args = a.input?.payloads;
        return args?.length >= 2 && this.converter.fromPayload(args[0]) === record.postId &&
          this.converter.fromPayload(args[1]) === record.releaseId &&
          BigInt(String(e.eventId)) > BigInt(String(completion.eventId));
      });
      if (!update || !events.some(e => String(e.activityTaskCompletedEventAttributes?.scheduledEventId) === String(update.eventId))) {
        saved = false;
      }
    }
    return saved ? this.records.size : undefined;
  }
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

module.exports = {Deliveries};
