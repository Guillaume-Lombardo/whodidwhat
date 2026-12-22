CREATE TABLE `personal_spaces` (
	`instance` text NOT NULL,
	`user_id` integer NOT NULL,
	`revision` text NOT NULL,
	`data` text NOT NULL,
	PRIMARY KEY(`instance`, `user_id`)
);
