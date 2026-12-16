import { randomUUID } from 'node:crypto';
import { prisma } from 'database';
import { monitorQueue } from 'queue';
import { env } from './config/env';

export async function reconcileChecks(): Promise<void> {
  const token = randomUUID();
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    WITH due AS (
      SELECT id FROM "PendingCheck"
      WHERE outcome IS NULL AND ("publishedAt" IS NOT NULL OR "startedAt" IS NOT NULL)
        AND "reconcileAfter" <= NOW()
        AND ("leaseUntil" IS NULL OR "leaseUntil" <= NOW())
      ORDER BY "reconcileAfter", id
      LIMIT ${env.OUTBOX_BATCH_SIZE}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE "PendingCheck" p
    SET "leaseToken" = ${token}, "leaseUntil" = NOW() + INTERVAL '60 seconds',
        "reconcileAfter" = NOW() + INTERVAL '5 minutes'
    FROM due WHERE p.id = due.id RETURNING p.id
  `;
  for (const row of rows) {
    const job = await monitorQueue.getJob(row.id);
    const state = job ? await job.getState() : 'unknown';
    // A vanished job may already have caused effects. Record missing evidence instead of replaying it.
    const outcome = state === 'failed' ? 'FAILED' :
      state === 'unknown' || state === 'completed' ? 'MISSED' : null;
    await prisma.$executeRaw`
      UPDATE "PendingCheck"
      SET outcome = ${outcome}, "completedAt" = CASE WHEN ${outcome}::text IS NULL THEN NULL ELSE NOW() END,
          "leaseToken" = NULL, "leaseUntil" = NULL
      WHERE id = ${row.id} AND "leaseToken" = ${token} AND "leaseUntil" > NOW() AND outcome IS NULL
    `;
  }
}
