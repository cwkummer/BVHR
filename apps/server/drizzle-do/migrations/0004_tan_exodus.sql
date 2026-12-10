DROP TABLE `pending_rewards`;--> statement-breakpoint
DROP TABLE `battles`;--> statement-breakpoint
CREATE TABLE `battles` (
	`id` text PRIMARY KEY NOT NULL,
	`zone_id` text NOT NULL,
	`player1_id` text NOT NULL,
	`player2_id` text NOT NULL,
	`fighters_json` text NOT NULL,
	`rounds_json` text DEFAULT '[]' NOT NULL,
	`round` integer DEFAULT 1 NOT NULL,
	`round_started_at` integer NOT NULL,
	`round_ends_at` integer NOT NULL,
	`hp1_half` integer NOT NULL,
	`hp2_half` integer NOT NULL,
	`action1` text,
	`action2` text,
	`status` text DEFAULT 'ACTIVE' NOT NULL
);--> statement-breakpoint
CREATE INDEX `idx_battles_status_ends` ON `battles` (`status`,`round_ends_at`);--> statement-breakpoint
ALTER TABLE `roster` ADD `attack` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `roster` ADD `defense` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `roster` ADD `stamina` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `roster` ADD `weapon_bonus` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `roster` ADD `armor_bonus` integer DEFAULT 0 NOT NULL;
