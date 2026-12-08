CREATE TABLE `analysis_rules` (
	`id` integer PRIMARY KEY NOT NULL,
	`rules_hash` text NOT NULL,
	`exclude_paths` text NOT NULL
);
