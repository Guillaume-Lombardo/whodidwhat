CREATE TABLE `schedules` (
	`instance` text NOT NULL,
	`project_id` integer NOT NULL,
	`selector` text NOT NULL,
	`branch` text,
	`interval_ms` integer NOT NULL,
	`state` text NOT NULL,
	`last_at` integer,
	`next_at` integer NOT NULL,
	`failures` integer DEFAULT 0 NOT NULL,
	`error` text,
	`analysis_id` integer,
	`keep_until` integer,
	PRIMARY KEY(`instance`, `project_id`, `selector`)
);
--> statement-breakpoint
ALTER TABLE `jobs` ADD `scheduled` integer DEFAULT false NOT NULL;