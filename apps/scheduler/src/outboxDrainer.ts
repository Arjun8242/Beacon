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
    const rows = await prisma.$queryRaw<{ id: string; monitorId: string; url: string; method: string; configVersion: number; ageMs: number }[]>`
      WITH available AS (
        SELECT id FROM "PendingCheck"
        WHERE outcome IS NULL AND "publishedAt" IS NULL AND "startedAt" IS NULL
          AND ("leaseUntil" IS NULL OR "leaseUntil" <= NOW())
        ORDER BY "claimedAt", id
        LIMIT ${env.OUTBOX_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "PendingCheck" p
      SET "leaseToken" = ${token}, "leaseUntil" = NOW() + (60 + random() * 30) * INTERVAL '1 second'
      FROM available WHERE p.id = available.id
      RETURNING p.id, p."monitorId", p.url, p.method, p."configVersion",
        EXTRACT(EPOCH FROM (NOW() - p."claimedAt"))::double precision * 1000 AS "ageMs"
    `;
    if (!rows.length) return 0;

    console.log(JSON.stringify({
      event: 'outbox_batch_claimed',
      count: rows.length,
      oldestClaimedAgeMs: Math.max(0, ...rows.map(row => row.ageMs)),
    }));
    await addCheckJobsBulk(rows.map(row => ({
      checkId: row.id, monitorId: row.monitorId, url: row.url, method: row.method as 'GET' | 'HEAD', configVersion: row.configVersion,
    })));
    const acknowledged = await prisma.$executeRaw`
      UPDATE "PendingCheck" SET "publishedAt" = COALESCE("publishedAt", NOW()),
        "reconcileAfter" = NOW() + INTERVAL '5 minutes', "leaseUntil" = NULL, "leaseToken" = NULL
      WHERE "leaseToken" = ${token} AND "leaseUntil" > NOW()
    `;
    return acknowledged;
  } catch (error) {
    // Expired claims become available again after a publish or acknowledgement failure.
    console.error(JSON.stringify({ event: 'outbox_drain_error', error: (error as Error).message }));
    return 0;
  } finally {
    draining = false;
  }
}
