-- Duels are resolved in full when they start, so a battle row now holds the result and the round log
-- instead of turn counters and deadlines. Battles are transient (they last seconds), so the table is simply
-- recreated; an unfinished old-style battle is dropped and its players become free again on recovery.
DROP INDEX `idx_battles_status_deadline`;--> statement-breakpoint
DROP TABLE `battles`;--> statement-breakpoint
CREATE TABLE `battles` (
	`id` text PRIMARY KEY NOT NULL,
	`zone_id` text NOT NULL,
	`player1_id` text NOT NULL,
	`player2_id` text NOT NULL,
	`winner_id` text NOT NULL,
	`started_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`reveal_json` text NOT NULL,
	`status` text DEFAULT 'ACTIVE' NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_battles_status_ends` ON `battles` (`status`,`ends_at`);--> statement-breakpoint
ALTER TABLE `players` DROP COLUMN `hp`;--> statement-breakpoint
ALTER TABLE `players` DROP COLUMN `max_hp`;--> statement-breakpoint
ALTER TABLE `players` DROP COLUMN `attack`;--> statement-breakpoint
ALTER TABLE `players` DROP COLUMN `defense`;
