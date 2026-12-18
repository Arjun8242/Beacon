BEGIN;
ALTER TABLE "Monitor" ADD COLUMN "lastAppliedScheduledAt" TIMESTAMP(3);
ALTER TABLE "Check" ADD COLUMN "appliedAt" TIMESTAMP(3), ADD COLUMN "applicationState" TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE "PendingCheck" ADD COLUMN "applicationDeadline" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP + INTERVAL '5 minutes'), ADD COLUMN "applicationState" TEXT NOT NULL DEFAULT 'PENDING';
-- Completed observations were applied atomically by the previous worker release.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "Check" c JOIN "PendingCheck" p ON p.id = c."executionId" WHERE p.outcome IS DISTINCT FROM 'COMPLETED')
    OR EXISTS (SELECT 1 FROM "PendingCheck" WHERE "scheduledAt" IS NULL)
    OR EXISTS (SELECT 1 FROM "PendingCheck" p WHERE p.outcome = 'COMPLETED' AND NOT EXISTS (SELECT 1 FROM "Check" c WHERE c."executionId" = p.id))
    OR EXISTS (SELECT 1 FROM "PendingCheck" done JOIN "PendingCheck" gap ON gap."monitorId" = done."monitorId" AND (gap."scheduledAt", gap.id) < (done."scheduledAt", done.id) WHERE done.outcome = 'COMPLETED' AND gap.outcome IS DISTINCT FROM 'COMPLETED')
    OR EXISTS (SELECT 1 FROM "Check" c WHERE c."executionId" IS NOT NULL AND c."executionId" NOT LIKE 'legacy:%' AND NOT EXISTS (SELECT 1 FROM "PendingCheck" p WHERE p.id = c."executionId"))
  THEN RAISE EXCEPTION 'Ambiguous history: reconcile missing scheduling metadata, orphan results, and completion evidence before migrating'; END IF;
END $$;
UPDATE "Check" SET "applicationState" = 'APPLIED', "appliedAt" = "checkedAt";
UPDATE "PendingCheck" SET "applicationDeadline" = "claimedAt" + INTERVAL '5 minutes', "applicationState" = CASE WHEN outcome = 'COMPLETED' THEN 'APPLIED' ELSE 'PENDING' END;
UPDATE "Monitor" m SET "lastAppliedScheduledAt" = (
 SELECT MAX(p."scheduledAt") FROM "PendingCheck" p WHERE p."monitorId" = m.id AND p."applicationState" = 'APPLIED'
 AND NOT EXISTS (SELECT 1 FROM "PendingCheck" prior WHERE prior."monitorId" = m.id AND prior."applicationState" = 'PENDING' AND (prior."scheduledAt", prior.id) < (p."scheduledAt", p.id))
);
ALTER TABLE "Check" ADD CONSTRAINT "Check_applicationState_check" CHECK ("applicationState" IN ('PENDING','APPLIED','SKIPPED'));
ALTER TABLE "PendingCheck" ADD CONSTRAINT "PendingCheck_applicationState_check" CHECK ("applicationState" IN ('PENDING','APPLIED','SKIPPED'));
CREATE INDEX "PendingCheck_application_pending_idx" ON "PendingCheck"("monitorId", "scheduledAt", id) WHERE "applicationState" = 'PENDING';
CREATE INDEX "PendingCheck_application_deadline_idx" ON "PendingCheck"("applicationDeadline") WHERE "applicationState" = 'PENDING';
CREATE INDEX "PendingCheck_monitorId_scheduledAt_idx" ON "PendingCheck"("monitorId", "scheduledAt");
COMMIT;
