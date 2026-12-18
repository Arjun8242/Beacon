const { Worker } = require(require.resolve('bullmq', { paths: [require.resolve('queue')] }));
const { redisConnection, QUEUE_NAMES } = require('queue');
const { persistResult } = require('../../apps/worker/dist/processor/resultPersist');

const worker = new Worker(QUEUE_NAMES.MONITOR_CHECKS, async job => {
  await persistResult({ executionId: job.data.checkId, monitorId: job.data.monitorId,
    checkStatus: 'DOWN', statusCode: 503, responseTime: 10, error: null, failureReason: null,
  });
  process.send({ committed: true });
  await new Promise(() => {});
}, { connection: redisConnection, lockDuration: 1000, stalledInterval: 500 });
worker.on('error', error => process.send({ error: error.message }));
worker.waitUntilReady().then(() => process.send({ ready: true }));
