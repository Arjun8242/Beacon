import { prisma } from 'database';
import { CheckStatus, FailureReason } from 'shared';
import { applyObservation } from './application';

type PersistParams = {
  executionId: string; monitorId: string; checkStatus: CheckStatus; statusCode: number | null;
  configVersion?: number; responseTime: number; error: string | null; failureReason: FailureReason | null;
};

export async function persistResult(params: PersistParams) {
  const { executionId, monitorId, checkStatus, statusCode, responseTime, error, failureReason } = params;
  return prisma.$transaction(async tx => {
    const locked = await tx.$queryRaw<{ active: boolean; configVersion: number; url: string; method: string }[]>`
      SELECT active, "configVersion", url, method FROM "Monitor" WHERE id = ${monitorId} FOR UPDATE
    `;
    if (!locked.length) return false;
    const rows = await tx.$queryRaw<(import('database').PendingCheck & { expired: boolean })[]>`
      SELECT *, "applicationDeadline" <= clock_timestamp() AS expired FROM "PendingCheck" WHERE id = ${executionId} FOR UPDATE
    `;
    const execution = rows[0];
    const legacy = executionId.startsWith('legacy:');
    if (!execution && !legacy) throw new Error('Missing execution ledger record');
    if (execution && execution.monitorId !== monitorId) throw new Error('Execution monitor mismatch');
    const existing = await tx.check.findUnique({ where: { executionId } });
    if (existing && existing.monitorId !== monitorId) throw new Error('Execution monitor mismatch');
    if (existing) return false;
    if (!locked[0].active || (execution && (execution.configVersion !== locked[0].configVersion || execution.url !== locked[0].url || execution.method !== locked[0].method || (params.configVersion !== undefined && params.configVersion !== execution.configVersion)))) {
      if (execution && execution.outcome === null) await tx.pendingCheck.update({
        where: { id: executionId }, data: { outcome: 'CANCELLED', completedAt: new Date(), applicationState: 'SKIPPED' },
      });
      return false;
    }
    const skipped = !!execution && (execution.expired || (execution.outcome !== null && execution.outcome !== 'COMPLETED') || execution.applicationState !== 'PENDING');
    const check = await tx.check.create({ data: {
      executionId, monitorId, status: checkStatus, statusCode, responseTime, error, failureReason,
      applicationState: skipped ? 'SKIPPED' : 'PENDING',
    } });
    if (legacy && !execution) await applyObservation(tx, check);
    else if (!execution!.outcome) await tx.pendingCheck.update({ where: { id: executionId }, data: {
      outcome: skipped ? 'MISSED' : 'COMPLETED', completedAt: new Date(),
    } });
    return true;
  });
}
