import { prisma, type Prisma, type Check } from 'database';
import { CheckStatus } from 'shared';
import { detectIncident } from './incidentDetect';

export async function applyObservation(tx: Prisma.TransactionClient, check: Check) {
  const monitor = await tx.monitor.update({ where: { id: check.monitorId }, data: {
    status: check.status, lastCheckedAt: check.checkedAt, latestResponseTime: check.responseTime,
    consecutiveFailures: check.status === CheckStatus.UP ? 0 : { increment: 1 },
  } });
  const alert = await detectIncident(tx, { monitorId: check.monitorId, checkStatus: check.status as CheckStatus,
    failureReason: check.failureReason, failureCount: monitor.consecutiveFailures });
  if (alert) await tx.pendingAlert.create({ data: { executionId: check.executionId!, payload: JSON.parse(JSON.stringify(alert)) } });
  await tx.check.update({ where: { id: check.id }, data: { applicationState: 'APPLIED', appliedAt: new Date() } });
}

export async function drainMonitor(monitorId: string) {
  await prisma.$transaction(async tx => {
    const monitors = await tx.$queryRaw<{ lastAppliedScheduledAt: Date | null; active: boolean; configVersion: number; method: string }[]>`
      SELECT "lastAppliedScheduledAt", active, "configVersion", method FROM "Monitor" WHERE id = ${monitorId} FOR UPDATE
    `;
    if (!monitors.length) return;
    if (!monitors[0].active) {
      await tx.$executeRaw`
        UPDATE "PendingCheck" SET "applicationState" = 'SKIPPED',
          outcome = CASE WHEN outcome IS NULL THEN 'CANCELLED' ELSE outcome END,
          "completedAt" = COALESCE("completedAt", NOW())
        WHERE "monitorId" = ${monitorId} AND "applicationState" = 'PENDING'
      `;
      await tx.$executeRaw`
        UPDATE "Check" SET "applicationState" = 'SKIPPED'
        WHERE "monitorId" = ${monitorId} AND "applicationState" = 'PENDING'
      `;
      return;
    }
    let cursor = monitors[0].lastAppliedScheduledAt;
    for (let i = 0; i < 100; i++) {
      const rows = await tx.$queryRaw<(import('database').PendingCheck & { expired: boolean })[]>`
        SELECT *, "applicationDeadline" <= clock_timestamp() AS expired FROM "PendingCheck"
        WHERE "monitorId" = ${monitorId} AND "applicationState" = 'PENDING'
        ORDER BY "scheduledAt" ASC NULLS FIRST, id LIMIT 1 FOR UPDATE
      `;
      const execution = rows[0];
      if (!execution) return;
      if (!execution.scheduledAt) throw new Error('Execution requires scheduling metadata reconciliation');
      const check = await tx.check.findUnique({ where: { executionId: execution.id } });
      const late = cursor !== null && execution.scheduledAt <= cursor;
      if (!late && !execution.outcome && !execution.expired) return;
      if (!execution.outcome) await tx.pendingCheck.update({ where: { id: execution.id }, data: { outcome: 'MISSED', completedAt: new Date() } });
      const apply = execution.configVersion === monitors[0].configVersion && execution.method === monitors[0].method && !late && execution.outcome === 'COMPLETED' && check?.applicationState === 'PENDING';
      if (execution.outcome === 'COMPLETED' && !check) throw new Error('Completed execution has no observation');
      if (apply) await applyObservation(tx, check!);
      else {
        if (!late) await tx.monitor.update({ where: { id: monitorId }, data: { consecutiveFailures: 0 } });
        if (check?.applicationState === 'PENDING') await tx.check.update({ where: { id: check.id }, data: { applicationState: 'SKIPPED' } });
      }
      await tx.pendingCheck.update({ where: { id: execution.id }, data: { applicationState: apply ? 'APPLIED' : 'SKIPPED' } });
      if (!late) {
        const covered = execution.missedSlots > 0n ? Number(execution.missedSlots - 1n) * (execution.intervalSeconds ?? 0) * 1000 : 0;
        cursor = new Date(execution.scheduledAt.getTime() + covered);
        await tx.monitor.update({ where: { id: monitorId }, data: { lastAppliedScheduledAt: cursor } });
      }
    }
  });
}

let recovering = false;
export async function recoverApplications() {
  if (recovering) return;
  recovering = true;
  try {
    const monitors = await prisma.$queryRaw<{ monitorId: string }[]>`
      SELECT DISTINCT p."monitorId" FROM "PendingCheck" p JOIN "Monitor" m ON m.id = p."monitorId"
      WHERE p."applicationState" = 'PENDING' AND (p.outcome IS NOT NULL OR p."applicationDeadline" <= clock_timestamp())
      AND NOT EXISTS (SELECT 1 FROM "PendingCheck" earlier WHERE earlier."monitorId" = p."monitorId"
        AND earlier."applicationState" = 'PENDING' AND earlier.outcome IS NULL
        AND earlier."applicationDeadline" > clock_timestamp()
        AND (earlier."scheduledAt", earlier.id) < (p."scheduledAt", p.id))
      ORDER BY p."monitorId" LIMIT 100
    `;
    for (const { monitorId } of monitors) await drainMonitor(monitorId);
  } finally { recovering = false; }
}
