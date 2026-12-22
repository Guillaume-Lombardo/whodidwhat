DROP INDEX `analyses_key`;--> statement-breakpoint
CREATE UNIQUE INDEX `analyses_key` ON `analyses` (`instance`,`project_id`,`branch`,`sha`,`algo_version`,`rules_hash`,`state`);--> statement-breakpoint
ALTER TABLE `jobs` ADD `force` integer DEFAULT false NOT NULL;