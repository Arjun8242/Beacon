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
import { MonitorCheckJobSchema, type MonitorCheckJob } from 'shared';
import { env } from './config/env';
import { startExecution, finishExecution } from './processor/execution';
import { runCheck } from './processor/checkRunner';
import { persistResult } from './processor/resultPersist';
import { detectIncident } from './processor/incidentDetect';

const worker = new Worker<MonitorCheckJob>(
  QUEUE_NAMES.MONITOR_CHECKS,
  async (job) => {
    const parsed = MonitorCheckJobSchema.safeParse(job.data);
    if (!parsed.success) throw new UnrecoverableError('Invalid monitor check payload');
    const { checkId, monitorId, url } = parsed.data;
    if (checkId && !await startExecution(checkId)) return;

    if (!checkId && !job.id) throw new UnrecoverableError('Missing check execution identity');
    const executionId = checkId ?? `legacy:${job.id}`;
    const result = await runCheck(url);
    await persistResult({ executionId, monitorId, ...result });
    await detectIncident({ monitorId, checkStatus: result.checkStatus, failureReason: result.failureReason });

    if (checkId) await finishExecution(checkId, 'COMPLETED');
    console.log(JSON.stringify({
      event: 'check_complete',
      monitorId,
      status: result.checkStatus,
      statusCode: result.statusCode,
      responseTime: result.responseTime,
      failureReason: result.failureReason,
    }));
  },
  {
    connection: redisConnection,
    concurrency: env.WORKER_CONCURRENCY,
  }
);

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

