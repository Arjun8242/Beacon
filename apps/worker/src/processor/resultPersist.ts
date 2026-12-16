import { prisma } from 'database';
import { CheckStatus, FailureReason } from 'shared';
import { detectIncident } from './incidentDetect';

type PersistParams = {
  executionId: string;
  monitorId: string;
  checkStatus: CheckStatus;
  statusCode: number | null;
  responseTime: number;
  error: string | null;
  failureReason: FailureReason | null;
};

export async function persistResult(params: PersistParams) {
  const { executionId, monitorId, checkStatus, statusCode, responseTime, error, failureReason } = params;

  return prisma.$transaction(async tx => {
    // Serialize all result effects for one monitor before locking its execution.
    await tx.$queryRaw`SELECT id FROM "Monitor" WHERE id = ${monitorId} FOR UPDATE`;
    const executions = await tx.$queryRaw<{ outcome: string | null; monitorId: string }[]>`
      SELECT outcome, "monitorId" FROM "PendingCheck" WHERE id = ${executionId} FOR UPDATE
    `;
    if (executions[0] && executions[0].monitorId !== monitorId) throw new Error('Execution monitor mismatch');
    const existing = await tx.check.findUnique({ where: { executionId } });
    if (existing && existing.monitorId !== monitorId) throw new Error('Execution monitor mismatch');
    if (existing || executions[0]?.outcome) return false;

    const check = await tx.check.create({
      data: {
        executionId,
        monitorId,
        status: checkStatus,
        statusCode,
        responseTime,
        error,
        failureReason,
      },
    });

    const monitor = await tx.monitor.update({
      where: { id: monitorId },
      data: {
        status: checkStatus, lastCheckedAt: check.checkedAt, latestResponseTime: responseTime,
        consecutiveFailures: checkStatus === CheckStatus.UP ? 0 : { increment: 1 },
      },
    });
    const alert = await detectIncident(tx, {
      monitorId, checkStatus, failureReason, failureCount: monitor.consecutiveFailures,
    });
    if (alert) await tx.pendingAlert.create({ data: { executionId, payload: JSON.parse(JSON.stringify(alert)) } });
    await tx.pendingCheck.updateMany({
      where: { id: executionId, outcome: null },
      data: { outcome: 'COMPLETED', completedAt: new Date() },
    });
    return true;
  });
}
