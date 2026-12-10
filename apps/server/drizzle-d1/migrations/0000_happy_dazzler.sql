CREATE TABLE `matches` (
	`id` text PRIMARY KEY NOT NULL,
	`region` text NOT NULL,
	`status` text DEFAULT 'ACTIVE' NOT NULL,
	`created_at` integer NOT NULL,
	`finished_at` integer,
	`results_json` text
);
--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`google_sub` text NOT NULL,
	`email` text NOT NULL,
	`username` text NOT NULL,
	`weapon_bonus` integer DEFAULT 0 NOT NULL,
	`armor_bonus` integer DEFAULT 0 NOT NULL,
	`match_id` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_google_sub_unique` ON `users` (`google_sub`);--> statement-breakpoint
CREATE UNIQUE INDEX `users_username_lower_unique` ON `users` (lower("username"));