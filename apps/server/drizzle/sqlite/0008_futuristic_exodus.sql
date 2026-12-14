CREATE TABLE `ow_step_attempts` (
	`namespace_id` text NOT NULL,
	`id` text NOT NULL,
	`workflow_run_id` text NOT NULL,
	`step_name` text NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`config` text NOT NULL,
	`context` text,
	`output` text,
	`error` text,
	`child_workflow_run_namespace_id` text,
	`child_workflow_run_id` text,
	`started_at` text,
	`finished_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`step_index` integer,
	PRIMARY KEY(`namespace_id`, `id`),
	FOREIGN KEY (`namespace_id`,`workflow_run_id`) REFERENCES `ow_workflow_runs`(`namespace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`child_workflow_run_namespace_id`,`child_workflow_run_id`) REFERENCES `ow_workflow_runs`(`namespace_id`,`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `ow_step_attempts_workflow_run_created_at_idx` ON `ow_step_attempts` (`namespace_id`,`workflow_run_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `ow_step_attempts_workflow_run_step_name_created_at_idx` ON `ow_step_attempts` (`namespace_id`,`workflow_run_id`,`step_name`,`created_at`);--> statement-breakpoint
CREATE INDEX `ow_step_attempts_child_workflow_run_idx` ON `ow_step_attempts` (`child_workflow_run_namespace_id`,`child_workflow_run_id`) WHERE "ow_step_attempts"."child_workflow_run_namespace_id" IS NOT NULL AND "ow_step_attempts"."child_workflow_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `ow_step_attempts_signal_wait_idx` ON `ow_step_attempts` (`namespace_id`,"context" ->> '$.signal') WHERE "ow_step_attempts"."kind" = 'signal-wait' AND "ow_step_attempts"."status" = 'running';--> statement-breakpoint
CREATE TABLE `ow_workflow_runs` (
	`namespace_id` text NOT NULL,
	`id` text NOT NULL,
	`workflow_name` text NOT NULL,
	`version` text,
	`status` text NOT NULL,
	`idempotency_key` text,
	`config` text NOT NULL,
	`context` text,
	`input` text,
	`output` text,
	`error` text,
	`attempts` integer NOT NULL,
	`parent_step_attempt_namespace_id` text,
	`parent_step_attempt_id` text,
	`worker_id` text,
	`available_at` text,
	`deadline_at` text,
	`started_at` text,
	`finished_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`workflow_schedule_id` text,
	PRIMARY KEY(`namespace_id`, `id`),
	FOREIGN KEY (`parent_step_attempt_namespace_id`,`parent_step_attempt_id`) REFERENCES `ow_step_attempts`(`namespace_id`,`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `ow_workflow_runs_status_available_at_created_at_idx` ON `ow_workflow_runs` (`namespace_id`,`status`,`available_at`,`created_at`);--> statement-breakpoint
CREATE INDEX `ow_workflow_runs_workflow_name_idempotency_key_created_at_idx` ON `ow_workflow_runs` (`namespace_id`,`workflow_name`,`idempotency_key`,`created_at`);--> statement-breakpoint
CREATE INDEX `ow_workflow_runs_parent_step_idx` ON `ow_workflow_runs` (`parent_step_attempt_namespace_id`,`parent_step_attempt_id`) WHERE "ow_workflow_runs"."parent_step_attempt_namespace_id" IS NOT NULL AND "ow_workflow_runs"."parent_step_attempt_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `ow_workflow_runs_created_at_desc_idx` ON `ow_workflow_runs` (`namespace_id`,"created_at" DESC);--> statement-breakpoint
CREATE INDEX `ow_workflow_runs_status_created_at_desc_idx` ON `ow_workflow_runs` (`namespace_id`,`status`,"created_at" DESC);--> statement-breakpoint
CREATE INDEX `ow_workflow_runs_workflow_name_status_created_at_desc_idx` ON `ow_workflow_runs` (`namespace_id`,`workflow_name`,`status`,"created_at" DESC);--> statement-breakpoint
CREATE TABLE `ow_workflow_schedules` (
	`namespace_id` text NOT NULL,
	`id` text NOT NULL,
	`workflow_name` text NOT NULL,
	`input` text,
	`cron` text NOT NULL,
	`timezone` text NOT NULL,
	`next_run_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`namespace_id`, `id`)
);
--> statement-breakpoint
CREATE INDEX `ow_workflow_schedules_due_idx` ON `ow_workflow_schedules` (`namespace_id`,`next_run_at`,`id`) WHERE "ow_workflow_schedules"."next_run_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `ow_workflow_schedules_created_at_idx` ON `ow_workflow_schedules` (`namespace_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `ow_workflow_signals` (
	`namespace_id` text NOT NULL,
	`id` text NOT NULL,
	`signal` text NOT NULL,
	`data` text,
	`sender_idempotency_key` text,
	`workflow_run_id` text NOT NULL,
	`step_attempt_id` text NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`namespace_id`, `id`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ow_workflow_signals_step_attempt_idx` ON `ow_workflow_signals` (`namespace_id`,`step_attempt_id`);--> statement-breakpoint
CREATE INDEX `ow_workflow_signals_idempotency_idx` ON `ow_workflow_signals` (`namespace_id`,`signal`,`sender_idempotency_key`) WHERE "ow_workflow_signals"."sender_idempotency_key" IS NOT NULL;--> statement-breakpoint
ALTER TABLE `workflow_runs` ADD `not_before` text;--> statement-breakpoint
ALTER TABLE `workflow_runs` ADD `admit_priority` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `workflow_runs` ADD `durable_run_id` text;--> statement-breakpoint
ALTER TABLE `workflow_runs` ADD `wake_signal` text;--> statement-breakpoint
ALTER TABLE `workflow_runs` ADD `wake_data` text;--> statement-breakpoint
ALTER TABLE `workflow_runs` ADD `engine_version` text;