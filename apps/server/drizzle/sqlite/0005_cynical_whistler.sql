ALTER TABLE `executions` ADD `transcript_path` text;--> statement-breakpoint
ALTER TABLE `executions` ADD `model` text;--> statement-breakpoint
CREATE INDEX `idx_executions_session` ON `executions` (`session_id`);--> statement-breakpoint
CREATE INDEX `idx_executions_started_at` ON `executions` ("started_at" DESC);