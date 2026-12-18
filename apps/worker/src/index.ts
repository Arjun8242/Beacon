// Global error handlers to prevent silent crashes in production
process.on('unhandledRejection', (err) => {
  console.error('Worker Unhandled Rejection:', err);
});

process.on('uncaughtException', (err) => {
  console.error('Worker Uncaught Exception:', err);
  process.exit(1);
});

import './config/env';
import { Worker, UnrecoverableError } from 'bullmq';
import { redisConnection, QUEUE_NAMES } from 'queue';
import { prisma } from 'database';
import { type MonitorCheckJob } from 'shared';
import { env } from './config/env';
import { finishExecution } from './processor/execution';
import { processCheck } from './processor/processCheck';
import { recoverApplications } from './processor/application';
import { drainPendingAlerts } from './processor/alertOutbox';

const worker = new Worker<MonitorCheckJob>(QUEUE_NAMES.MONITOR_CHECKS, job => processCheck(job), {
  connection: redisConnection,
  concurrency: env.WORKER_CONCURRENCY,
});

const publishAlerts = () => drainPendingAlerts().catch(error => console.error('Alert publication failed:', error));
const recoverResults = () => recoverApplications().catch(error => console.error('Application recovery failed:', error));
void recoverResults();
setInterval(recoverResults, 5000);
void publishAlerts();
setInterval(publishAlerts, 5000);

worker.on('failed', async (job, err) => {
  const maxAttempts = job?.opts?.attempts ?? 3;
  const attemptsMade = job?.attemptsMade ?? 0;

  if (job && (err instanceof UnrecoverableError || attemptsMade >= maxAttempts)) {
    console.error(JSON.stringify({ event: 'job_dead_letter', jobId: job.id, monitorId: job.data?.monitorId, attemptsMade, error: err.message }));
    try {
      if (typeof job.data?.checkId === 'string') await finishExecution(job.data.checkId, 'FAILED');
      await prisma.failedJob.create({
        data: {
          jobType: 'MONITOR_CHECK',
          monitorId: typeof job.data?.monitorId === 'string' ? job.data.monitorId : null,
          jobId: job.id ?? null,
          payload: job.data ?? {},
          errorMessage: err.message,
          attemptsMade,
          failedAt: new Date(),
        },
      });
    } catch (dbErr) {
      console.error('Failed to persist MONITOR_CHECK to FailedJob table:', dbErr);
    }
  } else {
    console.error(JSON.stringify({ event: 'job_failed', jobId: job?.id, attemptsMade, error: err.message }));
  }
});

console.log(JSON.stringify({ event: 'worker_started', concurrency: env.WORKER_CONCURRENCY }));

