'use strict';
const {Connection, Client} = require('/app/node_modules/@temporalio/client');
(async () => {
  const [namespace, op, name] = process.argv.slice(2);
  if (!/^drainlab-[0-9a-f]{12}$/.test(namespace) || !['alpha','beta','gamma'].includes(name)) throw Error('input');
  const connection = await Connection.connect({address:'temporal:7233'});
  try {
    const client = new Client({connection, namespace});
    const workflowId = 'post_' + name;
    if (op === 'start') {
      const h = await client.workflow.start('postWorkflowV102', {
        taskQueue:'main', workflowId, workflowExecutionTimeout:'12 minutes',
        args:[{taskQueue:'mastodon',postId:name,organizationId:'fixture-org',postNow:name!=='beta'}],
      });
      console.log(h.firstExecutionRunId);
      return;
    }
    if (op !== 'history' || !/^[a-f0-9-]{36}$/.test(process.argv[5])) throw Error('run required');
    const h = client.workflow.getHandle(workflowId, process.argv[5]);
    const events = (await h.fetchHistory()).events;
    const post = events.filter(e=>e.activityTaskScheduledEventAttributes?.activityType?.name==='postSocial');
    const deliveries = post.map(e => {
      const completed = events.find(c=>String(c.activityTaskCompletedEventAttributes?.scheduledEventId)===String(e.eventId));
      const started = events.find(s=>String(s.activityTaskStartedEventAttributes?.scheduledEventId)===String(e.eventId));
      const body = completed?.activityTaskCompletedEventAttributes?.result?.payloads?.[0]?.data;
      return {attempt:started?.activityTaskStartedEventAttributes?.attempt || 0,
              ack:body ? JSON.parse(Buffer.from(body).toString()).map(p=>p.postId) : []};
    });
    const desc = await connection.workflowService.describeWorkflowExecution({
      namespace, execution:{workflowId, runId:process.argv[5]}
    });
    const fired = events.findIndex(e=>e.timerFiredEventAttributes);
    const later = fired >= 0 ? events.slice(fired+1) : [];
    const scheduled = later.find(e=>e.workflowTaskScheduledEventAttributes);
    const parkedAfterTimer = !!scheduled && desc.pendingWorkflowTask?.state === 1 &&
      !later.some(e=>e.workflowTaskStartedEventAttributes || e.workflowTaskCompletedEventAttributes);
    console.log(JSON.stringify({
      parkedAfterTimer,
      timer:events.some(e=>e.timerStartedEventAttributes), fired:events.some(e=>e.timerFiredEventAttributes),
      completed:events.some(e=>e.workflowExecutionCompletedEventAttributes),deliveries,
      failed:events.some(e=>e.activityTaskFailedEventAttributes || e.activityTaskTimedOutEventAttributes ||
                            e.workflowTaskFailedEventAttributes || e.workflowExecutionFailedEventAttributes)
    }));
  } finally {await connection.close();}
})().catch(e=>{ console.error(e.message); process.exitCode=1; });
