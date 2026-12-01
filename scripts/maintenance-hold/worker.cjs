'use strict';

// Run as the sole orchestrator in the pinned app image, from /app/apps/orchestrator.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const {performance} = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const appRequire = createRequire('/app/package.json');
const {Deliveries} = require('./deliveries.cjs');
const state = '/maintenance';
const epoch = randomUUID();
const file = name => path.join(state, name);
const report = (event, details = {}) => console.log(JSON.stringify({event, epoch, ...details}));

function flushDirectory() {
  const fd = fs.openSync(state, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function permit() {
  try { return fs.readFileSync(file('open'), 'utf8') === epoch + '\n'; }
  catch (err) { if (err.code === 'ENOENT') return false; throw err; }
}

function claim() {
  const fd = fs.openSync(file('active'), 'wx', 0o600);
  try { fs.writeFileSync(fd, epoch + '\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  flushDirectory();
}

async function main() {
  if (fs.existsSync(file('active'))) throw Error('Unsettled previous worker; reconcile before opening');
  delete process.env.RUN_CRON; // The companion owns only the worker role.
  const { NestFactory } = appRequire('@nestjs/core');
  const { Runtime } = appRequire('@temporalio/worker');
  const { TEMPORAL_MODULE_OPTIONS, TemporalWorkerManagerService } = appRequire('nestjs-temporal-core');
  const dayjs = appRequire('dayjs');
  dayjs.extend(appRequire('dayjs/plugin/utc'));
  require('node:dns').setDefaultResultOrder('ipv4first');
  Runtime.install({ shutdownSignals: [] });
  // The hold is a file transition. Supervisors must never use TERM + an automatic KILL as a drain.
  const { AppModule } = appRequire('/app/apps/orchestrator/dist/apps/orchestrator/src/app.module.js');
  const app = await NestFactory.create(AppModule);
  let stopRequested = false;
  const closeAdmission = () => {
    stopRequested = true;
    if (permit()) {
      fs.unlinkSync(file('open'));
      flushDirectory();
    }
  };
  const deliveries = new Deliveries(appRequire('@temporalio/common').defaultPayloadConverter, () => {
    report('RECONCILIATION_REQUIRED');
    closeAdmission();
  });
  const options = app.get(TEMPORAL_MODULE_OPTIONS);
  const defs = options.workers;
  const queues = new Set(defs.map(def => def.taskQueue));
  if (queues.size !== 32 || defs.length !== queues.size || !queues.has('main')) throw Error('Unexpected worker topology');
  options.allowConnectionFailure = false;
  for (const def of defs) {
    if (def.taskQueue === 'main' && !def.workflowBundle) throw Error('Missing main workflow bundle');
    def.autoStart = false;
    def.autoRestart = false;
    if (def.workerOptions?.interceptors || def.workerOptions?.dataConverter) throw Error('Unknown worker configuration');
    def.workerOptions = {...def.workerOptions, shutdownGraceTime: '24 hours',
      interceptors: {activity: [deliveries.interceptor]}};
  }
  await app.init();
  const manager = app.get(TemporalWorkerManagerService);
  const workers = defs.map(def => manager.getWorker(def.taskQueue));
  if (workers.some(w => !w || w.getState() !== 'INITIALIZED')) throw Error('Worker unexpectedly active');
  report('READY_HELD', {queues: workers.length});
  while (!permit()) await delay(100);
  // A crash leaves this durable claim, including a crash before completion was recorded.
  claim();
  const runs = [];
  let failure = false;
  const stop = () => {
    for (const worker of workers) if (worker.getState() === 'RUNNING') worker.shutdown();
  };
  if (permit()) {
    for (const worker of workers) runs.push(worker.run().catch(() => { failure = true; stop(); closeAdmission(); }));
    report('POLLING', {queues: runs.length});
  }
  try {
    while (runs.length && !failure && !stopRequested && permit()) await delay(100);
  } catch {
    failure = true;
  }
  const mainIndex = defs.findIndex(def => def.taskQueue === 'main');
  report('DRAINING');
  for (const [index, worker] of workers.entries()) {
    if (index !== mainIndex && worker.getState() === 'RUNNING') worker.shutdown();
  }
  await Promise.all(runs.filter((_, index) => index !== mainIndex));
  try {
    if (failure) throw Error('Worker failed');
    const {Client, Connection} = appRequire('@temporalio/client');
    const {namespace, ...connectionOptions} = options.connection;
    const connection = await Connection.connect(connectionOptions);
    try {
      const client = new Client({namespace, connection});
      const deadline = performance.now() + 120000;
      for (;;) {
        const count = await deliveries.verify(client);
        if (count !== undefined) {
          report('DELIVERIES_SETTLED', {count});
          break;
        }
        if (performance.now() >= deadline) throw Error('Application publication update outstanding');
        await delay(500);
      }
    } finally { await connection.close(); }
  } finally {
    stop();
    await Promise.all(runs);
  }
  if (failure || workers.some(w => runs.length && w.getState() !== 'STOPPED')) throw Error('Unclean worker shutdown');
  report('POLLING_STOPPED', {queues: runs.length});
  await app.close();
  if (fs.existsSync(file('open')) || fs.readFileSync(file('active'), 'utf8') !== epoch + '\n') {
    throw Error('Admission or claim changed while draining');
  }
  fs.unlinkSync(file('active'));
  flushDirectory();
  report('CLOSED_HELD');
}

// Redis and telemetry packages may retain idle handles after Nest closes. All native
// run promises, the verifier connection and Nest shutdown have settled before success.
main().then(() => process.exit(0), err => {
  console.error('MAINTENANCE STOP', err.message);
  process.exit(1);
});
