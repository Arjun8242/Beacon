DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM "Incident" WHERE "resolvedAt" IS NULL
    GROUP BY "monitorId" HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Duplicate open incidents exist; reconcile them before applying this migration';
  END IF;
END $$;

CREATE UNIQUE INDEX "Incident_one_open_per_monitor" ON "Incident"("monitorId") WHERE "resolvedAt" IS NULL;