CREATE TABLE `checkpoints` (
	`scope` text NOT NULL,
	`stage` text NOT NULL,
	`job_id` text,
	`analysis_id` integer,
	`payload` text NOT NULL,
	PRIMARY KEY(`scope`, `stage`),
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`analysis_id`) REFERENCES `analyses`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `checkpoints_job` ON `checkpoints` (`job_id`);--> statement-breakpoint
CREATE INDEX `checkpoints_analysis` ON `checkpoints` (`analysis_id`);