ALTER TABLE `roster` ADD `absent_since` integer;--> statement-breakpoint
ALTER TABLE `roster` ADD `has_connected` integer DEFAULT false NOT NULL;