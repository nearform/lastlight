ALTER TABLE "workflow_runs" ADD COLUMN "admitted_at" text;--> statement-breakpoint
-- Backfill: a row that is not queued has been admitted before (or was created
-- running), so its first admission must not fire run.started again.
UPDATE "workflow_runs" SET "admitted_at" = "started_at" WHERE "status" <> 'queued';