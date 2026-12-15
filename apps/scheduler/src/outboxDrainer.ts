import { randomUUID } from 'node:crypto';
import { prisma } from 'database';
import { addCheckJobsBulk } from 'queue';
import { env } from './config/env';

let draining = false;

export async function drainStaleOutbox(): Promise<number> {
  if (draining) return 0;
  draining = true;
  const token = randomUUID();
  try {
    const rows = await prisma.$queryRaw<{ id: string; monitorId: string; url: string }[]>`
      WITH available AS (
        SELECT id FROM "PendingCheck"
        WHERE outcome IS NULL AND "publishedAt" IS NULL AND "startedAt" IS NULL
          AND ("leaseUntil" IS NULL OR "leaseUntil" <= NOW())
        ORDER BY "claimedAt", id
        LIMIT ${env.OUTBOX_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "PendingCheck" p
      SET "leaseToken" = ${token}, "leaseUntil" = NOW() + INTERVAL '60 seconds'
      FROM available WHERE p.id = available.id
      RETURNING p.id, p."monitorId", p.url
    `;
    if (!rows.length) return 0;

    await addCheckJobsBulk(rows.map(row => ({
      checkId: row.id, monitorId: row.monitorId, url: row.url,
    })));
    await prisma.$executeRaw`
      UPDATE "PendingCheck" SET "publishedAt" = COALESCE("publishedAt", NOW()),
        "reconcileAfter" = NOW() + INTERVAL '5 minutes', "leaseUntil" = NULL, "leaseToken" = NULL
      WHERE "leaseToken" = ${token} AND "leaseUntil" > NOW()
    `;
    return rows.length;
  } catch (error) {
    // Expired claims become available again after a publish or acknowledgement failure.
    console.error(JSON.stringify({ event: 'outbox_drain_error', error: (error as Error).message }));
    return 0;
  } finally {
    draining = false;
  }
}
