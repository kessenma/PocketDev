CREATE TABLE `secret_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`descriptor_json` text NOT NULL,
	`hash` text NOT NULL,
	`vault_signature` text NOT NULL,
	`status` text NOT NULL,
	`detail` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`resolved_at` integer,
	`pushed_at` integer
);
--> statement-breakpoint
CREATE INDEX `idx_secret_requests_status` ON `secret_requests` (`status`);