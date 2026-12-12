ALTER TABLE "executions" ADD COLUMN "transcript_path" text;--> statement-breakpoint
ALTER TABLE "executions" ADD COLUMN "model" text;--> statement-breakpoint
CREATE INDEX "idx_executions_session" ON "executions" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "idx_executions_started_at" ON "executions" USING btree ("started_at" DESC NULLS LAST);