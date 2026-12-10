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
);
--> statement-breakpoint
CREATE INDEX `idx_battles_status_ends` ON `battles` (`status`,`round_ends_at`);--> statement-breakpoint
CREATE TABLE `match_state` (
	`id` text PRIMARY KEY NOT NULL,
	`region` text NOT NULL,
	`started_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`status` text DEFAULT 'ACTIVE' NOT NULL,
	`results_json` text
);
--> statement-breakpoint
CREATE TABLE `players` (
	`id` text PRIMARY KEY NOT NULL,
	`username` text NOT NULL,
	`x` real DEFAULT 120 NOT NULL,
	`y` real DEFAULT 120 NOT NULL,
	`current_zone_id` text,
	`battle_id` text,
	`battle_cooldown_until` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `roster` (
	`player_id` text PRIMARY KEY NOT NULL,
	`username` text NOT NULL,
	`attack` integer DEFAULT 0 NOT NULL,
	`defense` integer DEFAULT 0 NOT NULL,
	`stamina` integer DEFAULT 0 NOT NULL,
	`weapon_bonus` integer DEFAULT 0 NOT NULL,
	`armor_bonus` integer DEFAULT 0 NOT NULL,
	`place` integer,
	`eliminated_at` integer,
	`absent_since` integer,
	`has_connected` integer DEFAULT false NOT NULL,
	`x` real,
	`y` real
);
