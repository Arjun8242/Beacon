ALTER TABLE "PendingCheck"
  ADD COLUMN "scheduledAt" TIMESTAMP(3),
  ADD COLUMN "intervalSeconds" INTEGER,
  ADD COLUMN "missedSlots" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "PendingCheck" ADD CONSTRAINT "PendingCheck_missedSlots_check" CHECK ("missedSlots" >= 0);
