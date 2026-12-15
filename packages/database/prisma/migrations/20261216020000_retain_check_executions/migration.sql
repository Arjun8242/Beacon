ALTER TABLE "PendingCheck"
  ADD COLUMN "publishedAt" TIMESTAMP(3),
  ADD COLUMN "startedAt" TIMESTAMP(3),
  ADD COLUMN "completedAt" TIMESTAMP(3),
  ADD COLUMN outcome TEXT,
  ADD COLUMN "reconcileAfter" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "PendingCheck" ADD CONSTRAINT "PendingCheck_outcome_check"
  CHECK (outcome IN ('COMPLETED', 'FAILED', 'MISSED', 'CANCELLED'));
CREATE INDEX "PendingCheck_outcome_reconcileAfter_idx" ON "PendingCheck"(outcome, "reconcileAfter");
