-- DATA migration, not DDL (#502). A row that is not queued has been admitted
-- before (or was created running), so its first admission must not fire
-- run.started again: stamp `admitted_at` from `started_at`. On a fresh
-- database it matches zero rows.
UPDATE "workflow_runs" SET "admitted_at" = "started_at" WHERE "status" <> 'queued' AND "admitted_at" IS NULL;
