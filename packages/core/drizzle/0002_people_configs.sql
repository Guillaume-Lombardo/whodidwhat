CREATE TABLE `people_configs` (
	`instance` text NOT NULL,
	`user_id` integer NOT NULL,
	`revision` integer NOT NULL,
	`data` text NOT NULL,
	`previous` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`instance`, `user_id`)
);
