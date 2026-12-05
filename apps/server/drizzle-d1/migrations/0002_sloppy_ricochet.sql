-- Duel stats replace levels and the old HP/attack/defense numbers. Existing accounts keep their id, name,
-- XP and gold, but their stats are cleared (0/0/0 is not a valid stat array), so each player makes the
-- one-time stat choice before they can join a game. Written by hand: SQLite cannot change a column
-- default in place, so the table is rebuilt.
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_users` (
	`id` text PRIMARY KEY NOT NULL,
	`google_sub` text NOT NULL,
	`email` text NOT NULL,
	`username` text NOT NULL,
	`xp` integer DEFAULT 0 NOT NULL,
	`gold` integer DEFAULT 50 NOT NULL,
	`attack` integer DEFAULT 0 NOT NULL,
	`defense` integer DEFAULT 0 NOT NULL,
	`stamina` integer DEFAULT 0 NOT NULL,
	`weapon_bonus` integer DEFAULT 0 NOT NULL,
	`armor_bonus` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_users`("id", "google_sub", "email", "username", "xp", "gold") SELECT "id", "google_sub", "email", "username", "xp", "gold" FROM `users`;--> statement-breakpoint
DROP TABLE `users`;--> statement-breakpoint
ALTER TABLE `__new_users` RENAME TO `users`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `users_google_sub_unique` ON `users` (`google_sub`);--> statement-breakpoint
CREATE UNIQUE INDEX `users_username_lower_unique` ON `users` (lower("username"));
