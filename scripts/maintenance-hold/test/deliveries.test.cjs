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
  const deliveries = new Deliveries(converter, () => reviews++);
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
  const deliveries = new Deliveries(converter, assert.fail);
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
