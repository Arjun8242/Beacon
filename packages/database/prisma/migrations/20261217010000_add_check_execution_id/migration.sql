ALTER TABLE "Check" ADD COLUMN "executionId" TEXT;

CREATE UNIQUE INDEX "Check_executionId_key" ON "Check"("executionId");

-- Preserve legacy history while requiring execution identity for new writes.
ALTER TABLE "Check" ADD CONSTRAINT "Check_executionId_required"
  CHECK ("executionId" IS NOT NULL AND length("executionId") > 0) NOT VALID;
