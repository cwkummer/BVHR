CREATE TABLE `match_state` (
	`id` text PRIMARY KEY NOT NULL,
	`region` text NOT NULL,
	`started_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`status` text DEFAULT 'ACTIVE' NOT NULL,
	`results_json` text
);
--> statement-breakpoint
CREATE TABLE `roster` (
	`player_id` text PRIMARY KEY NOT NULL,
	`username` text NOT NULL,
	`place` integer,
	`eliminated_at` integer
);
