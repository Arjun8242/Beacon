ALTER TABLE "Monitor" ADD COLUMN "consecutiveFailures" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "PendingAlert" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "executionId" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "publishedAt" TIMESTAMP(3)
);
CREATE UNIQUE INDEX "PendingAlert_executionId_key" ON "PendingAlert"("executionId");
CREATE INDEX "PendingAlert_publishedAt_createdAt_idx" ON "PendingAlert"("publishedAt", "createdAt");
