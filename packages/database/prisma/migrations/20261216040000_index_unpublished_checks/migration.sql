CREATE INDEX "PendingCheck_unpublished_claimedAt_id_idx"
ON "PendingCheck" ("claimedAt", id)
WHERE outcome IS NULL AND "publishedAt" IS NULL AND "startedAt" IS NULL;
