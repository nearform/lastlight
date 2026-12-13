CREATE TABLE "ow_step_attempts" (
	"namespace_id" text NOT NULL,
	"id" text NOT NULL,
	"workflow_run_id" text NOT NULL,
	"step_name" text NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"config" jsonb NOT NULL,
	"context" jsonb,
	"output" jsonb,
	"error" jsonb,
	"child_workflow_run_namespace_id" text,
	"child_workflow_run_id" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"step_index" integer,
	CONSTRAINT "ow_step_attempts_pkey" PRIMARY KEY("namespace_id","id")
);
--> statement-breakpoint
CREATE TABLE "ow_workflow_runs" (
	"namespace_id" text NOT NULL,
	"id" text NOT NULL,
	"workflow_name" text NOT NULL,
	"version" text,
	"status" text NOT NULL,
	"idempotency_key" text,
	"config" jsonb NOT NULL,
	"context" jsonb,
	"input" jsonb,
	"output" jsonb,
	"error" jsonb,
	"attempts" integer NOT NULL,
	"parent_step_attempt_namespace_id" text,
	"parent_step_attempt_id" text,
	"worker_id" text,
	"available_at" timestamp with time zone,
	"deadline_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"workflow_schedule_id" text,
	CONSTRAINT "ow_workflow_runs_pkey" PRIMARY KEY("namespace_id","id")
);
--> statement-breakpoint
CREATE TABLE "ow_workflow_schedules" (
	"namespace_id" text NOT NULL,
	"id" text NOT NULL,
	"workflow_name" text NOT NULL,
	"input" jsonb,
	"cron" text NOT NULL,
	"timezone" text NOT NULL,
	"next_run_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ow_workflow_schedules_pkey" PRIMARY KEY("namespace_id","id")
);
--> statement-breakpoint
CREATE TABLE "ow_workflow_signals" (
	"namespace_id" text NOT NULL,
	"id" text NOT NULL,
	"signal" text NOT NULL,
	"data" jsonb,
	"sender_idempotency_key" text,
	"workflow_run_id" text NOT NULL,
	"step_attempt_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ow_workflow_signals_pkey" PRIMARY KEY("namespace_id","id")
);
--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "not_before" text;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "admit_priority" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "durable_run_id" text;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "wake_signal" text;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "wake_data" jsonb;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "engine_version" text;--> statement-breakpoint
ALTER TABLE "ow_step_attempts" ADD CONSTRAINT "ow_step_attempts_workflow_run_fk" FOREIGN KEY ("namespace_id","workflow_run_id") REFERENCES "public"."ow_workflow_runs"("namespace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ow_step_attempts" ADD CONSTRAINT "ow_step_attempts_child_workflow_run_fk" FOREIGN KEY ("child_workflow_run_namespace_id","child_workflow_run_id") REFERENCES "public"."ow_workflow_runs"("namespace_id","id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ow_workflow_runs" ADD CONSTRAINT "ow_workflow_runs_parent_step_attempt_fk" FOREIGN KEY ("parent_step_attempt_namespace_id","parent_step_attempt_id") REFERENCES "public"."ow_step_attempts"("namespace_id","id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ow_step_attempts_workflow_run_created_at_idx" ON "ow_step_attempts" USING btree ("namespace_id","workflow_run_id","created_at");--> statement-breakpoint
CREATE INDEX "ow_step_attempts_workflow_run_step_name_created_at_idx" ON "ow_step_attempts" USING btree ("namespace_id","workflow_run_id","step_name","created_at");--> statement-breakpoint
CREATE INDEX "ow_step_attempts_child_workflow_run_idx" ON "ow_step_attempts" USING btree ("child_workflow_run_namespace_id","child_workflow_run_id") WHERE "ow_step_attempts"."child_workflow_run_namespace_id" IS NOT NULL AND "ow_step_attempts"."child_workflow_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "ow_step_attempts_signal_wait_idx" ON "ow_step_attempts" USING btree ("namespace_id",("context"->>'signal')) WHERE "ow_step_attempts"."kind" = 'signal-wait' AND "ow_step_attempts"."status" = 'running';--> statement-breakpoint
CREATE INDEX "ow_workflow_runs_status_available_at_created_at_idx" ON "ow_workflow_runs" USING btree ("namespace_id","status","available_at","created_at");--> statement-breakpoint
CREATE INDEX "ow_workflow_runs_workflow_name_idempotency_key_created_at_idx" ON "ow_workflow_runs" USING btree ("namespace_id","workflow_name","idempotency_key","created_at");--> statement-breakpoint
CREATE INDEX "ow_workflow_runs_parent_step_idx" ON "ow_workflow_runs" USING btree ("parent_step_attempt_namespace_id","parent_step_attempt_id") WHERE "ow_workflow_runs"."parent_step_attempt_namespace_id" IS NOT NULL AND "ow_workflow_runs"."parent_step_attempt_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "ow_workflow_runs_created_at_desc_idx" ON "ow_workflow_runs" USING btree ("namespace_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "ow_workflow_runs_status_created_at_desc_idx" ON "ow_workflow_runs" USING btree ("namespace_id","status","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "ow_workflow_runs_workflow_name_status_created_at_desc_idx" ON "ow_workflow_runs" USING btree ("namespace_id","workflow_name","status","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "ow_workflow_schedules_due_idx" ON "ow_workflow_schedules" USING btree ("namespace_id","next_run_at","id") WHERE "ow_workflow_schedules"."next_run_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "ow_workflow_schedules_created_at_idx" ON "ow_workflow_schedules" USING btree ("namespace_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "ow_workflow_signals_step_attempt_idx" ON "ow_workflow_signals" USING btree ("namespace_id","step_attempt_id");--> statement-breakpoint
CREATE INDEX "ow_workflow_signals_idempotency_idx" ON "ow_workflow_signals" USING btree ("namespace_id","signal","sender_idempotency_key") WHERE "ow_workflow_signals"."sender_idempotency_key" IS NOT NULL;