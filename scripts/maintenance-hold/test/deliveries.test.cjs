'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {Deliveries} = require('../deliveries.cjs');
const input = {args: [{}, [{id: 'local-id'}]]};
const converter = {fromPayload: p => JSON.parse(p.data.toString()), toPayload: result => ({data: Buffer.from(JSON.stringify(result))})};
const info = {activityType: 'postSocial', activityId: '2', attempt: 1,
  workflowExecution: {workflowId: 'post_test', runId: 'test-run'}};

test('an ambiguous response and a repeat cannot cause a second provider call', async () => {
  let calls = 0, reviews = 0;
  const deliveries = new Deliveries(converter, () => reviews++, () => true);
  const {execute} = deliveries.interceptor({info}).inbound;
  const lost = execute(input, async () => { calls++; throw Error('connection lost'); });
  const repeated = execute(input, async () => { calls++; });
  const outcome = await Promise.race([lost, repeated, Promise.resolve('parked')]);
  assert.equal(outcome, 'parked');
  assert.equal(calls, 1);
  assert.equal(reviews, 2);
  await assert.rejects(deliveries.verify({}));
});

test('a returned provider ID requires a matching result in the same run and attempt', async () => {
  const deliveries = new Deliveries(converter, assert.fail, () => true);
  const result = [{postId: 'fixture-result'}];
  await deliveries.interceptor({info}).inbound.execute(input, async () => result);
  const completion = {scheduledEventId: 3, result: {payloads: [converter.toPayload(result)]}};
  const events = [
    {eventId: 3, activityTaskScheduledEventAttributes: {activityId: '2', activityType: {name: 'postSocial'}}},
    {activityTaskStartedEventAttributes: {scheduledEventId: 3, attempt: 1}},
    {eventId: 5, activityTaskCompletedEventAttributes: completion},
    {eventId: 8, activityTaskScheduledEventAttributes: {activityType: {name: 'updatePost'},
      input: {payloads: ['local-id','fixture-result'].map(converter.toPayload)}}},
    {eventId: 9, activityTaskCompletedEventAttributes: {scheduledEventId: 8}}
  ];
  const client = {workflow: {getHandle(workflowId, runId) {
    assert.equal(workflowId, 'post_test');
    assert.equal(runId, 'test-run');
    return {fetchHistory: async () => ({events})};
  }}};
  assert.equal(await deliveries.verify(client), 1);
  events.pop();
  assert.equal(await deliveries.verify(client), undefined);
  completion.result.payloads = [converter.toPayload([{postId: 'wrong'}])];
  await assert.rejects(deliveries.verify(client));
  events.pop();
  await assert.rejects(deliveries.verify(client));
});

test('a new activity ID after provider success and a failed local update cannot send again', async () => {
  const reserved = new Set();
  const reserve = id => { if (reserved.has(id)) return false; reserved.add(id); return true; };
  let calls = 0, reviews = 0;
  const send = async () => { calls++; return [{postId: 'provider-id'}]; };
  const prior = new Deliveries(converter, assert.fail, reserve);
  await prior.interceptor({info}).inbound.execute(input, send);
  // No updatePost completion. The legacy workflow schedules another activity for the same row.
  const replacement = new Deliveries(converter, () => reviews++, reserve);
  const repeated = replacement.interceptor({info: {...info, activityId: '9'}}).inbound.execute(input, send);
  assert.equal(await Promise.race([repeated, Promise.resolve('parked')]), 'parked');
  assert.equal(calls, 1);
  assert.equal(reviews, 1);
});
