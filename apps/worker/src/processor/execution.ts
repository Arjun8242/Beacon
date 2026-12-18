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
