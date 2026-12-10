CREATE TABLE `matches` (
	`id` text PRIMARY KEY NOT NULL,
	`region` text NOT NULL,
	`status` text DEFAULT 'ACTIVE' NOT NULL,
	`created_at` integer NOT NULL,
	`finished_at` integer,
	`results_json` text
);
--> statement-breakpoint
ALTER TABLE `users` ADD `match_id` text;