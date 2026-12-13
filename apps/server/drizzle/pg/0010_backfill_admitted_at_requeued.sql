-- DATA migration, not DDL (#502 follow-up). 0009 stamped every row past the
-- queue, but a run admitted and then requeued before the upgrade (an approval
-- resume, a usage-limit or quota requeue) sits `queued` with admitted_at NULL,
-- and its next admission would report run.started as if it were new. Such a
-- run has phase history; a never-admitted queued run has none. On a fresh
-- database it matches zero rows.
UPDATE "workflow_runs" SET "admitted_at" = "started_at" WHERE "status" = 'queued' AND "admitted_at" IS NULL AND "phase_history" <> '[]'::jsonb;
