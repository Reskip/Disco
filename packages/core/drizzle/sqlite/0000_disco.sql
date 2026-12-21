CREATE TABLE `agentic_tool_presets` (
	`preset_id` text PRIMARY KEY NOT NULL,
	`tool` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`configuration` text NOT NULL,
	`created_by` text NOT NULL,
	`updated_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
, `is_default` integer DEFAULT false NOT NULL);
--> statement-breakpoint
CREATE TABLE `agents` (
	`agent_id` text(36) PRIMARY KEY NOT NULL,
	`created_by` text(36) NOT NULL,
	`display_name` text NOT NULL,
	`description` text,
	`emoji` text,
	`avatar_url` text,
	`workspace_path` text NOT NULL,
	`state` text DEFAULT 'creating' NOT NULL,
	`error_message` text,
	`archived` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `app_variables` (
  `variable_id` text(36) PRIMARY KEY NOT NULL,
  `namespace` text NOT NULL,
  `key` text NOT NULL,
  `value_text` text,
  `value_encrypted` text,
  `is_encrypted` integer DEFAULT false NOT NULL,
  `content_type` text DEFAULT 'text/plain' NOT NULL,
  `metadata` text,
  `updated_by` text(36),
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL,
  FOREIGN KEY (`updated_by`) REFERENCES `users`(`user_id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE "executor_session_token_authorities" (
	`token_fingerprint` text PRIMARY KEY NOT NULL,
	`token_type` text NOT NULL,
	`purpose` text NOT NULL,
	`session_id` text NOT NULL,
	`task_id` text,
	`user_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`max_uses` integer NOT NULL,
	`use_count` integer DEFAULT 0 NOT NULL,
	`last_used_at` integer,
	`revoked_at` integer
);
--> statement-breakpoint
CREATE TABLE `github_install_states` (
	`state_hash` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`intent` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `group_memberships` (
  `group_id` text(36) NOT NULL,
  `user_id` text(36) NOT NULL,
  `added_by` text(36),
  `created_at` integer NOT NULL,
  PRIMARY KEY(`group_id`, `user_id`),
  FOREIGN KEY (`group_id`) REFERENCES `groups`(`group_id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`user_id`) REFERENCES `users`(`user_id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`added_by`) REFERENCES `users`(`user_id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `groups` (
  `group_id` text(36) PRIMARY KEY NOT NULL,
  `name` text NOT NULL,
  `slug` text NOT NULL,
  `description` text,
  `archived` integer DEFAULT false NOT NULL,
  `created_by` text(36),
  `created_at` integer NOT NULL,
  `updated_at` integer,
  FOREIGN KEY (`created_by`) REFERENCES `users`(`user_id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `mcp_oauth_pending_flows` (
	`attempt_id` text PRIMARY KEY NOT NULL,
	`state_hash` text NOT NULL,
	`user_id` text NOT NULL,
	`mcp_server_id` text NOT NULL,
	`oauth_mode` text NOT NULL,
	`subject_user_id` text,
	`grant_generation` integer NOT NULL,
	`config_fingerprint_version` integer NOT NULL,
	`config_fingerprint` text NOT NULL,
	`envelope_version` integer NOT NULL,
	`is_current` integer DEFAULT 1 NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`sealed_material` text,
	`exchange_claim_id` text,
	`failure_code` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`exchange_started_at` integer,
	`finished_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`user_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mcp_server_id`) REFERENCES `mcp_servers`(`mcp_server_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE "mcp_servers" (
	`mcp_server_id` text(36) PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer,
	`name` text NOT NULL,
	`transport` text NOT NULL,
	`scope` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`owner_user_id` text(36),
	`source` text NOT NULL,
	`data` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "messages" (
  `message_id` text(36) PRIMARY KEY NOT NULL,
  `created_at` integer NOT NULL,
  `session_id` text(36) NOT NULL,
  `task_id` text(36),
  `type` text NOT NULL,
  `role` text NOT NULL,
  `index` integer NOT NULL,
  `timestamp` integer NOT NULL,
  `content_preview` text,
  `parent_tool_use_id` text,
  `data` text NOT NULL,
  FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`task_id`) REFERENCES `tasks`(`task_id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `schedules` (
	`schedule_id` text(36) PRIMARY KEY NOT NULL,
	`agent_id` text(36),
	`name` text NOT NULL,
	`description` text,
	`cron_expression` text NOT NULL,
	`timezone_mode` text DEFAULT 'local' NOT NULL,
	`timezone` text,
	`prompt` text NOT NULL,
	`agentic_tool_config` text NOT NULL,
	`agentic_tool_preset_id` text(36),
	`mcp_server_ids` text,
	`enabled` integer DEFAULT true NOT NULL,
	`allow_concurrent_runs` integer DEFAULT false NOT NULL,
	`retention` integer DEFAULT 5 NOT NULL,
	`last_run_at` integer,
	`last_run_session_id` text(36),
	`next_run_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`created_by` text(36) NOT NULL,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`agent_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`agentic_tool_preset_id`) REFERENCES `agentic_tool_presets`(`preset_id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`last_run_session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`user_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `session_env_selections` (
	`session_id` text(36) NOT NULL,
	`env_var_name` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY (`session_id`, `env_var_name`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `session_mcp_servers` (
	`session_id` text(36) NOT NULL,
	`mcp_server_id` text(36) NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`added_at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mcp_server_id`) REFERENCES `mcp_servers`(`mcp_server_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `session_relationships` (
	`relationship_id` text(36) PRIMARY KEY NOT NULL,
	`source_session_id` text(36) NOT NULL,
	`target_session_id` text(36) NOT NULL,
	`relationship_type` text NOT NULL,
	`created_by` text(36) NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer,
	`callback_enabled` integer DEFAULT false NOT NULL,
	`callback_session_id` text(36),
	`data` text,
	FOREIGN KEY (`source_session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`target_session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`callback_session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	`session_id` text(36) PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer,
	`created_by` text(36) NOT NULL,
	`agent_id` text(36),
	`working_directory` text,
	`unix_username` text,
	`status` text NOT NULL,
	`agentic_tool` text NOT NULL,
	`agentic_tool_preset_id` text(36),
	`parent_session_id` text(36),
	`forked_from_session_id` text(36),
	`scheduled_run_at` integer,
	`is_scheduled` integer DEFAULT false NOT NULL,
	`schedule_id` text(36),
	`scheduler_init_completed_at` integer,
	`ready_for_prompt` integer DEFAULT false NOT NULL,
	`archived` integer DEFAULT false NOT NULL,
	`archived_reason` text,
	`data` text NOT NULL,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`agent_id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`agentic_tool_preset_id`) REFERENCES `agentic_tool_presets`(`preset_id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`schedule_id`) REFERENCES `schedules`(`schedule_id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `task_usage_ledger` (
	`task_id` text(36) PRIMARY KEY NOT NULL,
	`session_id` text(36) NOT NULL,
	`user_id` text(36) NOT NULL,
	`agent_id` text(36),
	`agentic_tool` text NOT NULL,
	`model` text,
	`task_created_at` integer NOT NULL,
	`task_completed_at` integer,
	`recorded_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`total_tokens` integer DEFAULT 0 NOT NULL,
	`cache_read_tokens` integer DEFAULT 0 NOT NULL,
	`cache_creation_tokens` integer DEFAULT 0 NOT NULL,
	`cost_usd` real DEFAULT 0 NOT NULL,
	`duration_ms` integer DEFAULT 0 NOT NULL,
	`token_usage_samples` text DEFAULT '[]' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `tasks` (
	`task_id` text(36) PRIMARY KEY NOT NULL,
	`session_id` text(36) NOT NULL,
	`created_at` integer NOT NULL,
	`completed_at` integer,
	`status` text NOT NULL,
	`created_by` text(36) DEFAULT 'anonymous' NOT NULL,
	`data` text NOT NULL, `started_at` integer, `queue_position` integer, `last_executor_heartbeat_at` integer, `executor_connected_at` integer, `termination_coordination_token` text, `dispatch_timeout_observed_at` integer, `termination_coordination_claimed_at` integer, `termination_coordination_expires_at` integer, `termination_coordination_instance_id` text, `termination_coordination_boot_id` text, `termination_unverified_at` integer,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE "uploads" (
	`upload_ref` text PRIMARY KEY NOT NULL,
	`created_by` text(36) NOT NULL,
	`session_id` text(36) NOT NULL,
	`agent_id` text(36),
	`storage_key` text NOT NULL,
	`original_name` text NOT NULL,
	`display_name` text NOT NULL,
	`content_type` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`checksum` text,
	`status` text DEFAULT 'active' NOT NULL,
	`provenance` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer
);
--> statement-breakpoint
CREATE TABLE `user_api_keys` (
	`id` text(36) PRIMARY KEY NOT NULL,
	`user_id` text(36) NOT NULL,
	`name` text NOT NULL,
	`prefix` text NOT NULL,
	`key_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`user_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE "user_mcp_oauth_tokens" (
	`user_id` text(36),
	`mcp_server_id` text(36) NOT NULL,
	`oauth_access_token` text NOT NULL,
	`oauth_token_expires_at` integer,
	`oauth_refresh_token` text,
	`oauth_client_id` text,
	`oauth_client_secret` text,
	`created_at` integer NOT NULL,
	`updated_at` integer, `grant_generation` integer DEFAULT 0 NOT NULL, `grant_binding_version` integer, `grant_binding_fingerprint` text, `oauth_metadata_uri` text, `oauth_resource_uri` text, `oauth_issuer` text, `oauth_authorization_endpoint` text, `oauth_token_endpoint` text, `oauth_redirect_uri` text, `refresh_status` text DEFAULT 'idle' NOT NULL, `refresh_generation` integer DEFAULT 0 NOT NULL, `refresh_success_generation` integer DEFAULT 0 NOT NULL, `refresh_claim_id` text, `refresh_claimed_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`user_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mcp_server_id`) REFERENCES `mcp_servers`(`mcp_server_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `users` (
	`user_id` text(36) PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer,
	"username" text NOT NULL,
	`password` text NOT NULL,
	`name` text,
	`emoji` text,
	`role` text DEFAULT 'member' NOT NULL,
	`onboarding_completed` integer DEFAULT false NOT NULL,
	`data` text NOT NULL
, `unix_username` text, `must_change_password` integer DEFAULT false NOT NULL, `tokens_valid_after` integer, `filesystem_home` text);
--> statement-breakpoint
CREATE UNIQUE INDEX `agentic_tool_presets_tenant_tool_default_unique`
ON `agentic_tool_presets` (`tool`)
WHERE `is_default` = 1;
--> statement-breakpoint
CREATE UNIQUE INDEX `agentic_tool_presets_tool_name_unique` ON `agentic_tool_presets` (`tool`,`name`);
--> statement-breakpoint
CREATE INDEX `agents_owner_archived_idx` ON `agents` (`created_by`,`archived`);
--> statement-breakpoint
CREATE INDEX `agents_owner_idx` ON `agents` (`created_by`);
--> statement-breakpoint
CREATE INDEX `app_variables_namespace_idx` ON `app_variables` (`namespace`);
--> statement-breakpoint
CREATE UNIQUE INDEX `app_variables_namespace_key_idx` ON `app_variables` (`namespace`,`key`);
--> statement-breakpoint
CREATE INDEX `executor_session_token_authorities_expires_idx`
	ON `executor_session_token_authorities` (`expires_at`);
--> statement-breakpoint
CREATE INDEX `executor_session_token_authorities_revoked_idx`
	ON `executor_session_token_authorities` (`revoked_at`)
	WHERE `revoked_at` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `executor_session_token_authorities_session_idx`
	ON `executor_session_token_authorities` (`session_id`);
--> statement-breakpoint
CREATE INDEX `github_install_states_expires_idx`
	ON `github_install_states` (`expires_at`);
--> statement-breakpoint
CREATE INDEX `group_memberships_user_idx` ON `group_memberships` (`user_id`);
--> statement-breakpoint
CREATE INDEX `groups_archived_idx` ON `groups` (`archived`);
--> statement-breakpoint
CREATE UNIQUE INDEX `groups_slug_idx` ON `groups` (`slug`);
--> statement-breakpoint
CREATE INDEX `mcp_oauth_pending_flows_grant_idx`
	ON `mcp_oauth_pending_flows` (`mcp_server_id`, `oauth_mode`, `subject_user_id`, `grant_generation`);
--> statement-breakpoint
CREATE INDEX `mcp_oauth_pending_flows_maintenance_idx`
	ON `mcp_oauth_pending_flows` (`status`, `expires_at`, `exchange_started_at`, `finished_at`);
--> statement-breakpoint
CREATE INDEX `mcp_oauth_pending_flows_server_idx`
	ON `mcp_oauth_pending_flows` (`mcp_server_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_oauth_pending_flows_state_hash_unique`
	ON `mcp_oauth_pending_flows` (`state_hash`);
--> statement-breakpoint
CREATE INDEX `mcp_oauth_pending_flows_user_idx`
	ON `mcp_oauth_pending_flows` (`user_id`, `created_at`);
--> statement-breakpoint
CREATE INDEX `mcp_servers_enabled_idx` ON `mcp_servers` (`enabled`);
--> statement-breakpoint
CREATE INDEX `mcp_servers_name_idx` ON `mcp_servers` (`name`);
--> statement-breakpoint
CREATE INDEX `mcp_servers_owner_idx` ON `mcp_servers` (`owner_user_id`);
--> statement-breakpoint
CREATE INDEX `mcp_servers_scope_idx` ON `mcp_servers` (`scope`);
--> statement-breakpoint
CREATE INDEX `messages_session_id_idx` ON `messages` (`session_id`);
--> statement-breakpoint
CREATE INDEX `messages_session_index_idx` ON `messages` (`session_id`,`index`);
--> statement-breakpoint
CREATE INDEX `messages_session_message_id_idx` ON `messages` (`session_id`,`message_id`);
--> statement-breakpoint
CREATE INDEX `messages_session_timestamp_idx` ON `messages` (`session_id`,`timestamp`);
--> statement-breakpoint
CREATE INDEX `messages_task_id_idx` ON `messages` (`task_id`);
--> statement-breakpoint
CREATE INDEX `messages_task_message_id_idx` ON `messages` (`task_id`,`message_id`);
--> statement-breakpoint
CREATE INDEX `messages_timestamp_idx` ON `messages` (`timestamp`);
--> statement-breakpoint
CREATE INDEX `schedules_agent_idx` ON `schedules` (`agent_id`);
--> statement-breakpoint
CREATE INDEX `schedules_agentic_tool_preset_idx` ON `schedules` (`agentic_tool_preset_id`);
--> statement-breakpoint
CREATE INDEX `schedules_created_by_idx` ON `schedules` (`created_by`);
--> statement-breakpoint
CREATE INDEX `schedules_enabled_next_run_idx` ON `schedules` (`enabled`,`next_run_at`);
--> statement-breakpoint
CREATE INDEX `session_env_selections_session_idx` ON `session_env_selections` (`session_id`);
--> statement-breakpoint
CREATE INDEX `session_mcp_servers_enabled_idx` ON `session_mcp_servers` (`session_id`,`enabled`);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_mcp_servers_pk`
  ON `session_mcp_servers` (`session_id`, `mcp_server_id`);
--> statement-breakpoint
CREATE INDEX `session_mcp_servers_server_idx` ON `session_mcp_servers` (`mcp_server_id`);
--> statement-breakpoint
CREATE INDEX `session_mcp_servers_session_idx` ON `session_mcp_servers` (`session_id`);
--> statement-breakpoint
CREATE INDEX `session_relationships_callback_idx` ON `session_relationships` (`callback_session_id`);
--> statement-breakpoint
CREATE INDEX `session_relationships_source_idx` ON `session_relationships` (`source_session_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_relationships_source_target_type_unique` ON `session_relationships` (`source_session_id`,`target_session_id`,`relationship_type`);
--> statement-breakpoint
CREATE INDEX `session_relationships_target_idx` ON `session_relationships` (`target_session_id`);
--> statement-breakpoint
CREATE INDEX `sessions_agent_idx` ON `sessions` (`agent_id`);
--> statement-breakpoint
CREATE INDEX `sessions_agentic_tool_idx` ON `sessions` (`agentic_tool`);
--> statement-breakpoint
CREATE INDEX `sessions_agentic_tool_preset_idx` ON `sessions` (`agentic_tool_preset_id`);
--> statement-breakpoint
CREATE INDEX `sessions_created_idx` ON `sessions` (`created_at`);
--> statement-breakpoint
CREATE INDEX `sessions_forked_idx` ON `sessions` (`forked_from_session_id`);
--> statement-breakpoint
CREATE INDEX `sessions_parent_idx` ON `sessions` (`parent_session_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_schedule_run_unique` ON `sessions` (`schedule_id`,`scheduled_run_at`)
	WHERE `schedule_id` IS NOT NULL AND `scheduled_run_at` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `sessions_scheduled_flag_idx` ON `sessions` (`is_scheduled`);
--> statement-breakpoint
CREATE INDEX `sessions_scheduler_init_pending_idx` ON `sessions` (`created_at`,`session_id`)
	WHERE `is_scheduled` = 1
		AND `scheduled_run_at` IS NOT NULL
		AND `scheduler_init_completed_at` IS NULL;
--> statement-breakpoint
CREATE INDEX `sessions_status_idx` ON `sessions` (`status`);
--> statement-breakpoint
CREATE INDEX `sessions_status_ready_idx` ON `sessions` (`status`,`ready_for_prompt`);
--> statement-breakpoint
CREATE INDEX `task_usage_ledger_created_idx` ON `task_usage_ledger` (`task_created_at`);
--> statement-breakpoint
CREATE INDEX `task_usage_ledger_model_idx` ON `task_usage_ledger` (`model`);
--> statement-breakpoint
CREATE INDEX `task_usage_ledger_tool_idx` ON `task_usage_ledger` (`agentic_tool`);
--> statement-breakpoint
CREATE INDEX `task_usage_ledger_user_created_idx` ON `task_usage_ledger` (`user_id`,`task_created_at`);
--> statement-breakpoint
CREATE INDEX `tasks_created_idx` ON `tasks` (`created_at`);
--> statement-breakpoint
CREATE INDEX `tasks_queue_idx` ON `tasks` (`session_id`,`status`,`queue_position`);
--> statement-breakpoint
CREATE INDEX "tasks_queue_scan_idx"
  ON "tasks" ("session_id", "created_at")
  WHERE "status" = 'queued';
--> statement-breakpoint
CREATE UNIQUE INDEX `tasks_queued_position_unique`
  ON `tasks` (`session_id`, `queue_position`)
  WHERE `status` = 'queued';
--> statement-breakpoint
CREATE INDEX `tasks_runtime_dispatch_idx` ON `tasks` (`started_at`, `task_id`)
  WHERE `status` = 'dispatching' AND `executor_connected_at` IS NULL
    AND `started_at` IS NOT NULL AND `dispatch_timeout_observed_at` IS NULL;
--> statement-breakpoint
CREATE INDEX `tasks_runtime_heartbeat_idx` ON `tasks` (`last_executor_heartbeat_at`, `task_id`)
  WHERE `status` IN ('running', 'awaiting_permission', 'awaiting_input')
    AND `last_executor_heartbeat_at` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `tasks_runtime_termination_idx` ON `tasks` (`termination_coordination_expires_at`, `task_id`)
  WHERE `status` = 'stopping' AND `termination_unverified_at` IS NULL;
--> statement-breakpoint
CREATE INDEX `tasks_session_idx` ON `tasks` (`session_id`);
--> statement-breakpoint
CREATE INDEX `tasks_session_task_id_idx` ON `tasks` (`session_id`,`task_id`);
--> statement-breakpoint
CREATE INDEX `tasks_status_idx` ON `tasks` (`status`);
--> statement-breakpoint
CREATE INDEX `uploads_expiry_idx` ON `uploads` (`expires_at`);
--> statement-breakpoint
CREATE INDEX `uploads_owner_idx` ON `uploads` (`created_by`);
--> statement-breakpoint
CREATE INDEX `uploads_session_idx` ON `uploads` (`session_id`);
--> statement-breakpoint
CREATE INDEX `user_api_keys_prefix_idx` ON `user_api_keys` (`prefix`);
--> statement-breakpoint
CREATE INDEX `user_api_keys_user_idx` ON `user_api_keys` (`user_id`);
--> statement-breakpoint
CREATE INDEX `user_mcp_oauth_tokens_pk` ON `user_mcp_oauth_tokens` (`user_id`,`mcp_server_id`);
--> statement-breakpoint
CREATE INDEX `user_mcp_oauth_tokens_server_idx` ON `user_mcp_oauth_tokens` (`mcp_server_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_mcp_oauth_tokens_shared_server_uq`
	ON `user_mcp_oauth_tokens` (`mcp_server_id`)
	WHERE `user_id` IS NULL;
--> statement-breakpoint
CREATE INDEX `user_mcp_oauth_tokens_user_idx` ON `user_mcp_oauth_tokens` (`user_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_mcp_oauth_tokens_user_server_uq`
	ON `user_mcp_oauth_tokens` (`user_id`, `mcp_server_id`)
	WHERE `user_id` IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` ("username");
--> statement-breakpoint
CREATE INDEX `users_unix_username_idx` ON `users` (`unix_username`);
--> statement-breakpoint
CREATE INDEX `users_username_idx` ON `users` (`username`);
--> statement-breakpoint
CREATE TRIGGER `tasks_sync_usage_ledger_insert`
AFTER INSERT ON `tasks`
BEGIN
	INSERT INTO `task_usage_ledger` (
		`task_id`, `session_id`, `user_id`, `agent_id`, `agentic_tool`, `model`,
		`task_created_at`, `task_completed_at`, `recorded_at`, `updated_at`,
		`input_tokens`, `output_tokens`, `total_tokens`, `cache_read_tokens`,
		`cache_creation_tokens`, `cost_usd`, `duration_ms`, `token_usage_samples`
	)
	SELECT
		NEW.`task_id`, NEW.`session_id`, NEW.`created_by`, s.`agent_id`, s.`agentic_tool`,
		COALESCE(NULLIF(json_extract(NEW.`data`, '$.model'), ''), NULLIF(json_extract(NEW.`data`, '$.normalized_sdk_response.primaryModel'), '')),
		NEW.`created_at`, NEW.`completed_at`,
		CAST(unixepoch('subsec') * 1000 AS integer),
		CAST(unixepoch('subsec') * 1000 AS integer),
		COALESCE(CAST(json_extract(NEW.`data`, '$.normalized_sdk_response.tokenUsage.inputTokens') AS integer), 0),
		COALESCE(CAST(json_extract(NEW.`data`, '$.normalized_sdk_response.tokenUsage.outputTokens') AS integer), 0),
		COALESCE(CAST(json_extract(NEW.`data`, '$.normalized_sdk_response.tokenUsage.totalTokens') AS integer), 0),
		COALESCE(CAST(json_extract(NEW.`data`, '$.normalized_sdk_response.tokenUsage.cacheReadTokens') AS integer), 0),
		COALESCE(CAST(json_extract(NEW.`data`, '$.normalized_sdk_response.tokenUsage.cacheCreationTokens') AS integer), 0),
		COALESCE(CAST(json_extract(NEW.`data`, '$.normalized_sdk_response.costUsd') AS real), 0),
		COALESCE(CAST(json_extract(NEW.`data`, '$.normalized_sdk_response.durationMs') AS integer), CAST(json_extract(NEW.`data`, '$.duration_ms') AS integer), 0),
		COALESCE(json_extract(NEW.`data`, '$.normalized_sdk_response.tokenUsageSamples'), '[]')
	FROM `sessions` s WHERE s.`session_id` = NEW.`session_id`
	ON CONFLICT(`task_id`) DO UPDATE SET
		`session_id` = excluded.`session_id`, `user_id` = excluded.`user_id`,
		`agent_id` = excluded.`agent_id`, `agentic_tool` = excluded.`agentic_tool`,
		`model` = excluded.`model`, `task_created_at` = excluded.`task_created_at`,
		`task_completed_at` = excluded.`task_completed_at`, `updated_at` = excluded.`updated_at`,
		`input_tokens` = excluded.`input_tokens`, `output_tokens` = excluded.`output_tokens`,
		`total_tokens` = excluded.`total_tokens`, `cache_read_tokens` = excluded.`cache_read_tokens`,
		`cache_creation_tokens` = excluded.`cache_creation_tokens`, `cost_usd` = excluded.`cost_usd`,
		`duration_ms` = excluded.`duration_ms`, `token_usage_samples` = excluded.`token_usage_samples`;
END;
--> statement-breakpoint
CREATE TRIGGER `tasks_sync_usage_ledger_update`
AFTER UPDATE OF `data`, `completed_at`, `created_by`, `session_id` ON `tasks`
BEGIN
	INSERT INTO `task_usage_ledger` (
		`task_id`, `session_id`, `user_id`, `agent_id`, `agentic_tool`, `model`,
		`task_created_at`, `task_completed_at`, `recorded_at`, `updated_at`,
		`input_tokens`, `output_tokens`, `total_tokens`, `cache_read_tokens`,
		`cache_creation_tokens`, `cost_usd`, `duration_ms`, `token_usage_samples`
	)
	SELECT
		NEW.`task_id`, NEW.`session_id`, NEW.`created_by`, s.`agent_id`, s.`agentic_tool`,
		COALESCE(NULLIF(json_extract(NEW.`data`, '$.model'), ''), NULLIF(json_extract(NEW.`data`, '$.normalized_sdk_response.primaryModel'), '')),
		NEW.`created_at`, NEW.`completed_at`,
		CAST(unixepoch('subsec') * 1000 AS integer),
		CAST(unixepoch('subsec') * 1000 AS integer),
		COALESCE(CAST(json_extract(NEW.`data`, '$.normalized_sdk_response.tokenUsage.inputTokens') AS integer), 0),
		COALESCE(CAST(json_extract(NEW.`data`, '$.normalized_sdk_response.tokenUsage.outputTokens') AS integer), 0),
		COALESCE(CAST(json_extract(NEW.`data`, '$.normalized_sdk_response.tokenUsage.totalTokens') AS integer), 0),
		COALESCE(CAST(json_extract(NEW.`data`, '$.normalized_sdk_response.tokenUsage.cacheReadTokens') AS integer), 0),
		COALESCE(CAST(json_extract(NEW.`data`, '$.normalized_sdk_response.tokenUsage.cacheCreationTokens') AS integer), 0),
		COALESCE(CAST(json_extract(NEW.`data`, '$.normalized_sdk_response.costUsd') AS real), 0),
		COALESCE(CAST(json_extract(NEW.`data`, '$.normalized_sdk_response.durationMs') AS integer), CAST(json_extract(NEW.`data`, '$.duration_ms') AS integer), 0),
		COALESCE(json_extract(NEW.`data`, '$.normalized_sdk_response.tokenUsageSamples'), '[]')
	FROM `sessions` s WHERE s.`session_id` = NEW.`session_id`
	ON CONFLICT(`task_id`) DO UPDATE SET
		`session_id` = excluded.`session_id`, `user_id` = excluded.`user_id`,
		`agent_id` = excluded.`agent_id`, `agentic_tool` = excluded.`agentic_tool`,
		`model` = excluded.`model`, `task_created_at` = excluded.`task_created_at`,
		`task_completed_at` = excluded.`task_completed_at`, `updated_at` = excluded.`updated_at`,
		`input_tokens` = excluded.`input_tokens`, `output_tokens` = excluded.`output_tokens`,
		`total_tokens` = excluded.`total_tokens`, `cache_read_tokens` = excluded.`cache_read_tokens`,
		`cache_creation_tokens` = excluded.`cache_creation_tokens`, `cost_usd` = excluded.`cost_usd`,
		`duration_ms` = excluded.`duration_ms`, `token_usage_samples` = excluded.`token_usage_samples`;
END;
