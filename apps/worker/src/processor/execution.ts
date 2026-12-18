import { prisma } from 'database';

export async function startExecution(checkId: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ outcome: string | null }[]>`
    UPDATE "PendingCheck" SET "startedAt" = COALESCE("startedAt", NOW()),
      "reconcileAfter" = NOW() + INTERVAL '5 minutes'
    WHERE id = ${checkId} AND outcome IS NULL RETURNING outcome
  `;
  if (rows.length) return true;
  const existing = await prisma.pendingCheck.findUnique({ where: { id: checkId }, select: { id: true } });
  if (!existing) throw new Error('Missing execution ledger record');
  return false;
}

export async function finishExecution(checkId: string, outcome: 'COMPLETED' | 'FAILED'): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "PendingCheck" SET outcome = ${outcome}, "completedAt" = NOW()
    WHERE id = ${checkId} AND outcome IS NULL
  `;
}


export async function cancelStaleExecution(checkId: string, monitorId: string): Promise<void> {
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Monitor" WHERE id = ${monitorId} FOR UPDATE`;
    await tx.pendingCheck.updateMany({ where: { id: checkId, monitorId, applicationState: 'PENDING' },
      data: { outcome: 'CANCELLED', completedAt: new Date(), applicationState: 'SKIPPED' } });
  });
}
