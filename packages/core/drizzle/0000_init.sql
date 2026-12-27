CREATE TABLE IF NOT EXISTS `canonical_tracks` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`isrc` text,
	`title` text NOT NULL,
	`artist` text NOT NULL,
	`album` text,
	`release_year` integer,
	`variant_kind` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `idx_canonical_tracks_user_isrc` ON `canonical_tracks` (`user_id`,`isrc`) WHERE `isrc` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_canonical_tracks_user_updated` ON `canonical_tracks` (`user_id`,`updated_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_canonical_tracks_user_title` ON `canonical_tracks` (`user_id`,`title`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_canonical_tracks_user_artist` ON `canonical_tracks` (`user_id`,`artist`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `platform_items` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`canonical_track_id` text NOT NULL,
	`platform` text NOT NULL,
	`role` text NOT NULL,
	`platform_track_id` text NOT NULL,
	`raw_title` text NOT NULL,
	`raw_artist` text NOT NULL,
	`raw_album` text,
	`raw_url` text,
	`variant_kind` text NOT NULL,
	`sync_status` text NOT NULL,
	`match_reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_platform_items_canonical_track` FOREIGN KEY (`canonical_track_id`) REFERENCES `canonical_tracks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `idx_platform_items_unique` ON `platform_items` (`user_id`,`platform`,`role`,`platform_track_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_platform_items_user_canonical` ON `platform_items` (`user_id`,`canonical_track_id`,`role`,`sync_status`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_platform_items_user_role_status` ON `platform_items` (`user_id`,`role`,`sync_status`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `sync_events` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`canonical_track_id` text,
	`source_platform` text NOT NULL,
	`target_platform` text,
	`resolution_stage` text NOT NULL,
	`status` text NOT NULL,
	`reason` text,
	`model_provider` text,
	`model_id` text,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`latency_ms` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_sync_events_canonical_track` FOREIGN KEY (`canonical_track_id`) REFERENCES `canonical_tracks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_sync_events_user_created` ON `sync_events` (`user_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_sync_events_user_canonical` ON `sync_events` (`user_id`,`canonical_track_id`,`created_at`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `platform_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`platform` text NOT NULL,
	`status` text NOT NULL,
	`encrypted_credentials` text NOT NULL,
	`cursor` text,
	`last_verified_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `idx_platform_accounts_user_platform` ON `platform_accounts` (`user_id`,`platform`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `entitlements` (
	`user_id` text PRIMARY KEY NOT NULL,
	`tier` text NOT NULL,
	`monthly_sync_limit` integer,
	`updated_at` integer NOT NULL
);
