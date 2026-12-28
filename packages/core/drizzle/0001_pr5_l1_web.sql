ALTER TABLE `canonical_tracks` ADD `artwork_url` text;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `user_settings` (
	`user_id` text PRIMARY KEY NOT NULL,
	`auto_sync_enabled` integer DEFAULT 1 NOT NULL,
	`ai_fallback_enabled` integer DEFAULT 1 NOT NULL,
	`updated_at` integer NOT NULL
);
