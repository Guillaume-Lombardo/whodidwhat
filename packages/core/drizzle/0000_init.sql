CREATE TABLE `analyses` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`instance` text NOT NULL,
	`project_id` integer NOT NULL,
	`branch` text NOT NULL,
	`sha` text NOT NULL,
	`algo_version` integer NOT NULL,
	`rules_hash` text NOT NULL,
	`state` text NOT NULL,
	`git_version` text NOT NULL,
	`first_parent_commits` integer NOT NULL,
	`created_at` integer NOT NULL,
	`published_at` integer,
	`duration_ms` integer,
	`superseded_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `analyses_key` ON `analyses` (`instance`,`project_id`,`branch`,`sha`,`algo_version`,`rules_hash`);--> statement-breakpoint
CREATE INDEX `analyses_branch` ON `analyses` (`instance`,`project_id`,`branch`);--> statement-breakpoint
CREATE TABLE `churn_day` (
	`analysis_id` integer NOT NULL,
	`day_utc` text NOT NULL,
	`identity_id` integer NOT NULL,
	`language` text NOT NULL,
	`excluded` integer NOT NULL,
	`added` integer NOT NULL,
	`removed` integer NOT NULL,
	FOREIGN KEY (`analysis_id`) REFERENCES `analyses`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `churn_day_analysis` ON `churn_day` (`analysis_id`,`day_utc`);--> statement-breakpoint
CREATE TABLE `commits` (
	`analysis_id` integer NOT NULL,
	`idx` integer NOT NULL,
	`sha` text NOT NULL,
	`author_date` text NOT NULL,
	`committer_date` text NOT NULL,
	`axis_date` text NOT NULL,
	`identity_id` integer NOT NULL,
	`is_merge` integer NOT NULL,
	PRIMARY KEY(`analysis_id`, `idx`),
	FOREIGN KEY (`analysis_id`) REFERENCES `analyses`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `identities` (
	`analysis_id` integer NOT NULL,
	`id` integer NOT NULL,
	`name` text NOT NULL,
	`email` text NOT NULL,
	PRIMARY KEY(`analysis_id`, `id`),
	FOREIGN KEY (`analysis_id`) REFERENCES `analyses`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`instance` text NOT NULL,
	`project_id` integer NOT NULL,
	`branch` text NOT NULL,
	`expected_sha` text NOT NULL,
	`algo_version` integer NOT NULL,
	`rules_hash` text NOT NULL,
	`state` text NOT NULL,
	`phase` text NOT NULL,
	`progress_done` integer DEFAULT 0 NOT NULL,
	`progress_total` integer DEFAULT 0 NOT NULL,
	`sha` text,
	`analysis_id` integer,
	`error_code` text,
	`error_message` text,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`analysis_id`) REFERENCES `analyses`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `jobs_branch` ON `jobs` (`instance`,`project_id`,`branch`,`created_at`);--> statement-breakpoint
CREATE TABLE `ownership_delta` (
	`analysis_id` integer NOT NULL,
	`commit_idx` integer NOT NULL,
	`identity_id` integer NOT NULL,
	`language` text NOT NULL,
	`excluded` integer NOT NULL,
	`delta` integer NOT NULL,
	FOREIGN KEY (`analysis_id`) REFERENCES `analyses`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `ownership_delta_analysis` ON `ownership_delta` (`analysis_id`,`commit_idx`);