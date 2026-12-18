import { UnrecoverableError, type Job } from 'bullmq';
import { prisma } from 'database';
import { redisConnection } from 'queue';
import { MonitorCheckJobSchema, type MonitorCheckJob } from 'shared';
import { startExecution, cancelStaleExecution } from './execution';
import { runCheck } from './checkRunner';
import { persistResult } from './resultPersist';
import { drainMonitor } from './application';

type CheckJob = Pick<Job<MonitorCheckJob>, 'id' | 'data'>;

export async function processCheck(job: CheckJob, probe = runCheck): Promise<void> {
  const parsed = MonitorCheckJobSchema.safeParse(job.data);
  if (!parsed.success) throw new UnrecoverableError('Invalid monitor check payload');
  const { checkId, monitorId, url, configVersion } = parsed.data;
  if (!checkId && !job.id) throw new UnrecoverableError('Missing check execution identity');
  const executionId = checkId ?? `legacy:${job.id}`;
  const monitor = await prisma.monitor.findUnique({ where: { id: monitorId }, select: { active: true, configVersion: true, url: true } });
  if (!monitor?.active) { await drainMonitor(monitorId); return; }
  if (checkId) {
    const execution = await prisma.pendingCheck.findUnique({ where: { id: checkId },
      select: { configVersion: true, url: true } });
    if (!execution) throw new Error('Missing execution ledger record');
    if (execution.configVersion !== monitor.configVersion || execution.url !== monitor.url ||
      (configVersion !== undefined && configVersion !== execution.configVersion) || url !== execution.url) {
      await cancelStaleExecution(checkId, monitorId);
      return;
    }
  } else if (url !== monitor.url) return;
  const existing = await prisma.check.findUnique({ where: { executionId }, select: { monitorId: true } });
  if (existing && existing.monitorId !== monitorId) throw new UnrecoverableError('Execution monitor mismatch');
  if (!existing && (!checkId || await startExecution(checkId))) {
    const result = await probe(url);
    const inserted = await persistResult({ executionId, monitorId, configVersion: monitor.configVersion, ...result });
    if (inserted) console.log(JSON.stringify({
      event: 'check_complete', executionId, monitorId, status: result.checkStatus,
      statusCode: result.statusCode, responseTime: result.responseTime, failureReason: result.failureReason,
    }));
  }
  await drainMonitor(monitorId);
  // Invalidation is safe to repeat and cannot overwrite a newer cached status.
  await redisConnection.del(`status:${monitorId}`, `failures:${monitorId}`);
}
