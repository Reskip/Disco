CREATE FUNCTION public.disco_sync_task_usage_ledger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
	previous_tenant text;
BEGIN
	-- Task writes can also originate from narrow internal repositories that do
	-- not establish a request tenant scope. Bind only this trigger statement to
	-- NEW.tenant_id so the forced ledger RLS policy remains effective, then
	-- restore the caller's transaction-local setting before returning.
	previous_tenant := current_setting('disco.tenant_id', true);
	PERFORM set_config('disco.tenant_id', NEW."tenant_id", true);
	INSERT INTO "task_usage_ledger" (
		"tenant_id", "task_id", "session_id", "user_id", "agent_id",
		"agentic_tool", "model", "task_created_at", "task_completed_at",
		"recorded_at", "updated_at", "input_tokens", "output_tokens",
		"total_tokens", "cache_read_tokens", "cache_creation_tokens",
		"cost_usd", "duration_ms", "token_usage_samples"
	)
	SELECT
		NEW."tenant_id",
		NEW."task_id",
		NEW."session_id",
		NEW."created_by",
		s."agent_id",
		s."agentic_tool",
		COALESCE(NULLIF(NEW."data"->>'model', ''), NULLIF(NEW."data" #>> '{normalized_sdk_response,primaryModel}', '')),
		NEW."created_at",
		NEW."completed_at",
		CURRENT_TIMESTAMP,
		CURRENT_TIMESTAMP,
		COALESCE((NEW."data" #>> '{normalized_sdk_response,tokenUsage,inputTokens}')::bigint, 0),
		COALESCE((NEW."data" #>> '{normalized_sdk_response,tokenUsage,outputTokens}')::bigint, 0),
		COALESCE((NEW."data" #>> '{normalized_sdk_response,tokenUsage,totalTokens}')::bigint, 0),
		COALESCE((NEW."data" #>> '{normalized_sdk_response,tokenUsage,cacheReadTokens}')::bigint, 0),
		COALESCE((NEW."data" #>> '{normalized_sdk_response,tokenUsage,cacheCreationTokens}')::bigint, 0),
		COALESCE((NEW."data" #>> '{normalized_sdk_response,costUsd}')::double precision, 0),
		COALESCE(
			(NEW."data" #>> '{normalized_sdk_response,durationMs}')::bigint,
			(NEW."data"->>'duration_ms')::bigint,
			0
		),
		COALESCE(NEW."data" #> '{normalized_sdk_response,tokenUsageSamples}', '[]'::jsonb)
	FROM "sessions" s
	WHERE s."tenant_id" = NEW."tenant_id" AND s."session_id" = NEW."session_id"
	ON CONFLICT ("task_id") DO UPDATE SET
		"tenant_id" = EXCLUDED."tenant_id",
		"session_id" = EXCLUDED."session_id",
		"user_id" = EXCLUDED."user_id",
		"agent_id" = EXCLUDED."agent_id",
		"agentic_tool" = EXCLUDED."agentic_tool",
		"model" = EXCLUDED."model",
		"task_created_at" = EXCLUDED."task_created_at",
		"task_completed_at" = EXCLUDED."task_completed_at",
		"updated_at" = EXCLUDED."updated_at",
		"input_tokens" = EXCLUDED."input_tokens",
		"output_tokens" = EXCLUDED."output_tokens",
		"total_tokens" = EXCLUDED."total_tokens",
		"cache_read_tokens" = EXCLUDED."cache_read_tokens",
		"cache_creation_tokens" = EXCLUDED."cache_creation_tokens",
		"cost_usd" = EXCLUDED."cost_usd",
		"duration_ms" = EXCLUDED."duration_ms",
		"token_usage_samples" = EXCLUDED."token_usage_samples";
	PERFORM set_config('disco.tenant_id', COALESCE(previous_tenant, ''), true);
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TABLE public.agentic_tool_presets (
    tenant_id text DEFAULT 'default'::text NOT NULL,
    preset_id character varying(36) NOT NULL,
    tool text NOT NULL,
    name text NOT NULL,
    description text,
    configuration jsonb NOT NULL,
    created_by character varying(36) NOT NULL,
    updated_by character varying(36) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    is_default boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE ONLY public.agentic_tool_presets FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.agents (
    tenant_id text DEFAULT 'default'::text NOT NULL,
    agent_id character varying(36) NOT NULL,
    created_by character varying(36) NOT NULL,
    display_name text NOT NULL,
    description text,
    emoji text,
    avatar_url text,
    workspace_path text NOT NULL,
    state text DEFAULT 'creating'::text NOT NULL,
    error_message text,
    archived boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE ONLY public.agents FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.app_variables (
    variable_id character varying(36) NOT NULL,
    namespace text NOT NULL,
    key text NOT NULL,
    value_text text,
    value_encrypted text,
    is_encrypted boolean DEFAULT false NOT NULL,
    content_type text DEFAULT 'text/plain'::text NOT NULL,
    metadata jsonb,
    updated_by character varying(36),
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL
);
--> statement-breakpoint
ALTER TABLE ONLY public.app_variables FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.executor_session_token_authorities (
    tenant_id text DEFAULT 'default'::text NOT NULL,
    token_fingerprint character varying(64) NOT NULL,
    token_type text NOT NULL,
    purpose text NOT NULL,
    session_id text NOT NULL,
    task_id text,
    user_id text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    max_uses integer NOT NULL,
    use_count integer DEFAULT 0 NOT NULL,
    last_used_at timestamp with time zone,
    revoked_at timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE ONLY public.executor_session_token_authorities FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.github_install_states (
    tenant_id text NOT NULL,
    state_hash character varying(64) NOT NULL,
    user_id character varying(36) NOT NULL,
    intent text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE ONLY public.github_install_states FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.group_memberships (
    group_id character varying(36) NOT NULL,
    user_id character varying(36) NOT NULL,
    added_by character varying(36),
    created_at timestamp with time zone NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL
);
--> statement-breakpoint
ALTER TABLE ONLY public.group_memberships FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.groups (
    group_id character varying(36) NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    description text,
    archived boolean DEFAULT false NOT NULL,
    created_by character varying(36),
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone,
    tenant_id text DEFAULT 'default'::text NOT NULL
);
--> statement-breakpoint
ALTER TABLE ONLY public.groups FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE SEQUENCE public.mcp_oauth_grant_generation_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
--> statement-breakpoint
CREATE TABLE public.mcp_oauth_pending_flows (
    tenant_id text DEFAULT 'default'::text NOT NULL,
    attempt_id character varying(36) NOT NULL,
    state_hash character varying(64) NOT NULL,
    user_id character varying(36) NOT NULL,
    mcp_server_id character varying(36) NOT NULL,
    oauth_mode text NOT NULL,
    subject_user_id character varying(36),
    grant_generation bigint NOT NULL,
    config_fingerprint_version integer NOT NULL,
    config_fingerprint character varying(64) NOT NULL,
    envelope_version integer NOT NULL,
    is_current boolean DEFAULT true NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    sealed_material text,
    exchange_claim_id character varying(36),
    failure_code text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    exchange_started_at timestamp with time zone,
    finished_at timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE ONLY public.mcp_oauth_pending_flows FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.mcp_servers (
    mcp_server_id character varying(36) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone,
    name text NOT NULL,
    transport text NOT NULL,
    scope text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    owner_user_id character varying(36),
    source text NOT NULL,
    data jsonb NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL
);
--> statement-breakpoint
ALTER TABLE ONLY public.mcp_servers FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.messages (
    message_id character varying(36) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    session_id character varying(36) NOT NULL,
    task_id character varying(36),
    type text NOT NULL,
    role text NOT NULL,
    index integer NOT NULL,
    "timestamp" timestamp with time zone NOT NULL,
    content_preview text,
    parent_tool_use_id text,
    data jsonb NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL
);
--> statement-breakpoint
ALTER TABLE ONLY public.messages FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.schedules (
    schedule_id character varying(36) NOT NULL,
    name text NOT NULL,
    description text,
    cron_expression text NOT NULL,
    timezone_mode text DEFAULT 'local'::text NOT NULL,
    timezone text,
    prompt text NOT NULL,
    agentic_tool_config jsonb NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    allow_concurrent_runs boolean DEFAULT false NOT NULL,
    retention integer DEFAULT 5 NOT NULL,
    last_run_at bigint,
    last_run_session_id character varying(36),
    next_run_at bigint,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    created_by character varying(36) NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    agentic_tool_preset_id character varying(36),
    mcp_server_ids jsonb,
    agent_id character varying(36)
);
--> statement-breakpoint
ALTER TABLE ONLY public.schedules FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.session_env_selections (
    session_id character varying(36) NOT NULL,
    env_var_name text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL
);
--> statement-breakpoint
ALTER TABLE ONLY public.session_env_selections FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.session_mcp_servers (
    session_id character varying(36) NOT NULL,
    mcp_server_id character varying(36) NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    added_at timestamp with time zone NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL
);
--> statement-breakpoint
ALTER TABLE ONLY public.session_mcp_servers FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.session_relationships (
    relationship_id character varying(36) NOT NULL,
    source_session_id character varying(36) NOT NULL,
    target_session_id character varying(36) NOT NULL,
    relationship_type text NOT NULL,
    created_by character varying(36) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone,
    callback_enabled boolean DEFAULT false NOT NULL,
    callback_session_id character varying(36),
    data jsonb,
    tenant_id text DEFAULT 'default'::text NOT NULL
);
--> statement-breakpoint
ALTER TABLE ONLY public.session_relationships FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.sessions (
    session_id character varying(36) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone,
    created_by character varying(36) DEFAULT 'anonymous'::character varying NOT NULL,
    status text NOT NULL,
    agentic_tool text NOT NULL,
    parent_session_id character varying(36),
    forked_from_session_id character varying(36),
    scheduled_run_at bigint,
    is_scheduled boolean DEFAULT false CONSTRAINT sessions_scheduled_from_worktree_not_null NOT NULL,
    ready_for_prompt boolean DEFAULT false NOT NULL,
    archived boolean DEFAULT false NOT NULL,
    archived_reason text,
    data jsonb NOT NULL,
    unix_username text,
    schedule_id character varying(36),
    tenant_id text DEFAULT 'default'::text NOT NULL,
    agentic_tool_preset_id character varying(36),
    scheduler_init_completed_at timestamp with time zone,
    agent_id character varying(36),
    working_directory text
);
--> statement-breakpoint
ALTER TABLE ONLY public.sessions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.task_usage_ledger (
    tenant_id text DEFAULT 'default'::text NOT NULL,
    task_id character varying(36) NOT NULL,
    session_id character varying(36) NOT NULL,
    user_id character varying(36) NOT NULL,
    agent_id character varying(36),
    agentic_tool text NOT NULL,
    model text,
    task_created_at timestamp with time zone NOT NULL,
    task_completed_at timestamp with time zone,
    recorded_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    input_tokens bigint DEFAULT 0 NOT NULL,
    output_tokens bigint DEFAULT 0 NOT NULL,
    total_tokens bigint DEFAULT 0 NOT NULL,
    cache_read_tokens bigint DEFAULT 0 NOT NULL,
    cache_creation_tokens bigint DEFAULT 0 NOT NULL,
    cost_usd double precision DEFAULT 0 NOT NULL,
    duration_ms bigint DEFAULT 0 NOT NULL,
    token_usage_samples jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE ONLY public.task_usage_ledger FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.tasks (
    task_id character varying(36) NOT NULL,
    session_id character varying(36) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    status text NOT NULL,
    created_by character varying(36) DEFAULT 'anonymous'::character varying NOT NULL,
    data jsonb NOT NULL,
    queue_position integer,
    last_executor_heartbeat_at timestamp with time zone,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    executor_connected_at timestamp with time zone,
    termination_coordination_token text,
    dispatch_timeout_observed_at timestamp with time zone,
    termination_coordination_claimed_at timestamp with time zone,
    termination_coordination_expires_at timestamp with time zone,
    termination_coordination_instance_id text,
    termination_coordination_boot_id text,
    termination_unverified_at timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE ONLY public.tasks FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.uploads (
    upload_ref text NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    created_by character varying(36) NOT NULL,
    session_id character varying(36) NOT NULL,
    storage_key text NOT NULL,
    original_name text NOT NULL,
    display_name text NOT NULL,
    content_type text NOT NULL,
    size_bytes bigint NOT NULL,
    checksum text,
    status text DEFAULT 'active'::text NOT NULL,
    provenance text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone,
    agent_id character varying(36)
);
--> statement-breakpoint
ALTER TABLE ONLY public.uploads FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.user_api_keys (
    id character varying(36) NOT NULL,
    user_id character varying(36) NOT NULL,
    name text NOT NULL,
    prefix text NOT NULL,
    key_hash text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    last_used_at timestamp with time zone,
    tenant_id text DEFAULT 'default'::text NOT NULL
);
--> statement-breakpoint
ALTER TABLE ONLY public.user_api_keys FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.user_mcp_oauth_tokens (
    user_id character varying(36),
    mcp_server_id character varying(36) NOT NULL,
    oauth_access_token text NOT NULL,
    oauth_token_expires_at timestamp with time zone,
    oauth_refresh_token text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone,
    oauth_client_id text,
    oauth_client_secret text,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    grant_generation bigint DEFAULT 0 NOT NULL,
    grant_binding_version integer,
    grant_binding_fingerprint character varying(64),
    oauth_metadata_uri text,
    oauth_resource_uri text,
    oauth_issuer text,
    oauth_authorization_endpoint text,
    oauth_token_endpoint text,
    oauth_redirect_uri text,
    refresh_status text DEFAULT 'idle'::text NOT NULL,
    refresh_generation bigint DEFAULT 0 NOT NULL,
    refresh_success_generation bigint DEFAULT 0 NOT NULL,
    refresh_claim_id character varying(36),
    refresh_claimed_at timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE ONLY public.user_mcp_oauth_tokens FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE public.users (
    user_id character varying(36) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone,
    username text CONSTRAINT users_email_not_null NOT NULL,
    password text NOT NULL,
    name text,
    emoji text,
    role text DEFAULT 'member'::text NOT NULL,
    onboarding_completed boolean DEFAULT false NOT NULL,
    data jsonb NOT NULL,
    unix_username text,
    must_change_password boolean DEFAULT false NOT NULL,
    tokens_valid_after timestamp with time zone,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    filesystem_home text
);
--> statement-breakpoint
ALTER TABLE ONLY public.users FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ONLY public.agentic_tool_presets
    ADD CONSTRAINT agentic_tool_presets_pkey PRIMARY KEY (preset_id);
--> statement-breakpoint
ALTER TABLE ONLY public.agents
    ADD CONSTRAINT agents_pkey PRIMARY KEY (agent_id);
--> statement-breakpoint
ALTER TABLE ONLY public.app_variables
    ADD CONSTRAINT app_variables_pkey PRIMARY KEY (variable_id);
--> statement-breakpoint
ALTER TABLE ONLY public.executor_session_token_authorities
    ADD CONSTRAINT executor_session_token_authorities_pkey PRIMARY KEY (token_fingerprint);
--> statement-breakpoint
ALTER TABLE ONLY public.github_install_states
    ADD CONSTRAINT github_install_states_pkey PRIMARY KEY (state_hash);
--> statement-breakpoint
ALTER TABLE ONLY public.group_memberships
    ADD CONSTRAINT group_memberships_group_id_user_id_pk PRIMARY KEY (group_id, user_id);
--> statement-breakpoint
ALTER TABLE ONLY public.groups
    ADD CONSTRAINT groups_pkey PRIMARY KEY (group_id);
--> statement-breakpoint
ALTER TABLE ONLY public.mcp_oauth_pending_flows
    ADD CONSTRAINT mcp_oauth_pending_flows_pkey PRIMARY KEY (attempt_id);
--> statement-breakpoint
ALTER TABLE ONLY public.mcp_servers
    ADD CONSTRAINT mcp_servers_pkey PRIMARY KEY (mcp_server_id);
--> statement-breakpoint
ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (message_id);
--> statement-breakpoint
ALTER TABLE ONLY public.schedules
    ADD CONSTRAINT schedules_pkey PRIMARY KEY (schedule_id);
--> statement-breakpoint
ALTER TABLE ONLY public.session_env_selections
    ADD CONSTRAINT session_env_selections_session_id_env_var_name_pk PRIMARY KEY (session_id, env_var_name);
--> statement-breakpoint
ALTER TABLE ONLY public.session_relationships
    ADD CONSTRAINT session_relationships_pkey PRIMARY KEY (relationship_id);
--> statement-breakpoint
ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (session_id);
--> statement-breakpoint
ALTER TABLE ONLY public.task_usage_ledger
    ADD CONSTRAINT task_usage_ledger_pkey PRIMARY KEY (task_id);
--> statement-breakpoint
ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_pkey PRIMARY KEY (task_id);
--> statement-breakpoint
ALTER TABLE ONLY public.uploads
    ADD CONSTRAINT uploads_pkey PRIMARY KEY (upload_ref);
--> statement-breakpoint
ALTER TABLE ONLY public.user_api_keys
    ADD CONSTRAINT user_api_keys_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (user_id);
--> statement-breakpoint
CREATE INDEX agentic_tool_presets_tenant_id_idx ON public.agentic_tool_presets USING btree (tenant_id);
--> statement-breakpoint
CREATE UNIQUE INDEX agentic_tool_presets_tenant_tool_default_unique ON public.agentic_tool_presets USING btree (tenant_id, tool) WHERE (is_default = true);
--> statement-breakpoint
CREATE UNIQUE INDEX agentic_tool_presets_tenant_tool_name_unique ON public.agentic_tool_presets USING btree (tenant_id, tool, name);
--> statement-breakpoint
CREATE INDEX agents_owner_archived_idx ON public.agents USING btree (created_by, archived);
--> statement-breakpoint
CREATE INDEX agents_owner_idx ON public.agents USING btree (created_by);
--> statement-breakpoint
CREATE INDEX agents_tenant_id_idx ON public.agents USING btree (tenant_id);
--> statement-breakpoint
CREATE INDEX app_variables_namespace_idx ON public.app_variables USING btree (namespace);
--> statement-breakpoint
CREATE INDEX app_variables_tenant_id_idx ON public.app_variables USING btree (tenant_id);
--> statement-breakpoint
CREATE UNIQUE INDEX app_variables_tenant_namespace_key_unique ON public.app_variables USING btree (tenant_id, namespace, key);
--> statement-breakpoint
CREATE INDEX executor_session_token_authorities_expires_idx ON public.executor_session_token_authorities USING btree (expires_at);
--> statement-breakpoint
CREATE INDEX executor_session_token_authorities_revoked_idx ON public.executor_session_token_authorities USING btree (revoked_at) WHERE (revoked_at IS NOT NULL);
--> statement-breakpoint
CREATE INDEX executor_session_token_authorities_tenant_session_idx ON public.executor_session_token_authorities USING btree (tenant_id, session_id);
--> statement-breakpoint
CREATE INDEX github_install_states_expires_idx ON public.github_install_states USING btree (expires_at);
--> statement-breakpoint
CREATE INDEX group_memberships_tenant_id_idx ON public.group_memberships USING btree (tenant_id);
--> statement-breakpoint
CREATE INDEX group_memberships_user_idx ON public.group_memberships USING btree (user_id);
--> statement-breakpoint
CREATE INDEX groups_archived_idx ON public.groups USING btree (archived);
--> statement-breakpoint
CREATE INDEX groups_tenant_id_idx ON public.groups USING btree (tenant_id);
--> statement-breakpoint
CREATE UNIQUE INDEX groups_tenant_slug_unique ON public.groups USING btree (tenant_id, slug);
--> statement-breakpoint
CREATE UNIQUE INDEX mcp_oauth_pending_flows_current_shared_grant_uq ON public.mcp_oauth_pending_flows USING btree (tenant_id, mcp_server_id, oauth_mode) WHERE ((is_current = true) AND (subject_user_id IS NULL));
--> statement-breakpoint
CREATE UNIQUE INDEX mcp_oauth_pending_flows_current_user_grant_uq ON public.mcp_oauth_pending_flows USING btree (tenant_id, mcp_server_id, oauth_mode, subject_user_id) WHERE ((is_current = true) AND (subject_user_id IS NOT NULL));
--> statement-breakpoint
CREATE INDEX mcp_oauth_pending_flows_grant_idx ON public.mcp_oauth_pending_flows USING btree (tenant_id, mcp_server_id, oauth_mode, subject_user_id, grant_generation);
--> statement-breakpoint
CREATE INDEX mcp_oauth_pending_flows_maintenance_idx ON public.mcp_oauth_pending_flows USING btree (status, expires_at, exchange_started_at, finished_at);
--> statement-breakpoint
CREATE UNIQUE INDEX mcp_oauth_pending_flows_state_hash_unique ON public.mcp_oauth_pending_flows USING btree (state_hash);
--> statement-breakpoint
CREATE INDEX mcp_oauth_pending_flows_tenant_server_idx ON public.mcp_oauth_pending_flows USING btree (tenant_id, mcp_server_id);
--> statement-breakpoint
CREATE INDEX mcp_oauth_pending_flows_tenant_user_idx ON public.mcp_oauth_pending_flows USING btree (tenant_id, user_id, created_at);
--> statement-breakpoint
CREATE INDEX mcp_servers_enabled_idx ON public.mcp_servers USING btree (enabled);
--> statement-breakpoint
CREATE INDEX mcp_servers_name_idx ON public.mcp_servers USING btree (name);
--> statement-breakpoint
CREATE INDEX mcp_servers_owner_idx ON public.mcp_servers USING btree (owner_user_id);
--> statement-breakpoint
CREATE INDEX mcp_servers_scope_idx ON public.mcp_servers USING btree (scope);
--> statement-breakpoint
CREATE INDEX mcp_servers_tenant_id_idx ON public.mcp_servers USING btree (tenant_id);
--> statement-breakpoint
CREATE UNIQUE INDEX mcp_servers_tenant_server_id_unique ON public.mcp_servers USING btree (tenant_id, mcp_server_id);
--> statement-breakpoint
CREATE INDEX messages_session_id_idx ON public.messages USING btree (session_id);
--> statement-breakpoint
CREATE INDEX messages_session_index_idx ON public.messages USING btree (session_id, index);
--> statement-breakpoint
CREATE INDEX messages_session_message_id_idx ON public.messages USING btree (session_id, message_id);
--> statement-breakpoint
CREATE INDEX messages_session_timestamp_idx ON public.messages USING btree (session_id, "timestamp");
--> statement-breakpoint
CREATE INDEX messages_task_id_idx ON public.messages USING btree (task_id);
--> statement-breakpoint
CREATE INDEX messages_task_message_id_idx ON public.messages USING btree (task_id, message_id);
--> statement-breakpoint
CREATE INDEX messages_tenant_id_idx ON public.messages USING btree (tenant_id);
--> statement-breakpoint
CREATE INDEX messages_tenant_timestamp_idx ON public.messages USING btree (tenant_id, "timestamp");
--> statement-breakpoint
CREATE INDEX messages_timestamp_idx ON public.messages USING btree ("timestamp");
--> statement-breakpoint
CREATE INDEX schedules_agent_idx ON public.schedules USING btree (agent_id);
--> statement-breakpoint
CREATE INDEX schedules_agentic_tool_preset_idx ON public.schedules USING btree (agentic_tool_preset_id);
--> statement-breakpoint
CREATE INDEX schedules_created_by_idx ON public.schedules USING btree (created_by);
--> statement-breakpoint
CREATE INDEX schedules_enabled_next_run_idx ON public.schedules USING btree (enabled, next_run_at);
--> statement-breakpoint
CREATE INDEX schedules_tenant_id_idx ON public.schedules USING btree (tenant_id);
--> statement-breakpoint
CREATE INDEX session_env_selections_session_idx ON public.session_env_selections USING btree (session_id);
--> statement-breakpoint
CREATE INDEX session_env_selections_tenant_id_idx ON public.session_env_selections USING btree (tenant_id);
--> statement-breakpoint
CREATE INDEX session_mcp_servers_enabled_idx ON public.session_mcp_servers USING btree (session_id, enabled);
--> statement-breakpoint
CREATE UNIQUE INDEX session_mcp_servers_pk ON public.session_mcp_servers USING btree (tenant_id, session_id, mcp_server_id);
--> statement-breakpoint
CREATE INDEX session_mcp_servers_server_idx ON public.session_mcp_servers USING btree (mcp_server_id);
--> statement-breakpoint
CREATE INDEX session_mcp_servers_session_idx ON public.session_mcp_servers USING btree (session_id);
--> statement-breakpoint
CREATE INDEX session_mcp_servers_tenant_id_idx ON public.session_mcp_servers USING btree (tenant_id);
--> statement-breakpoint
CREATE INDEX session_relationships_callback_idx ON public.session_relationships USING btree (callback_session_id);
--> statement-breakpoint
CREATE INDEX session_relationships_source_idx ON public.session_relationships USING btree (source_session_id);
--> statement-breakpoint
CREATE UNIQUE INDEX session_relationships_source_target_type_unique ON public.session_relationships USING btree (source_session_id, target_session_id, relationship_type);
--> statement-breakpoint
CREATE INDEX session_relationships_target_idx ON public.session_relationships USING btree (target_session_id);
--> statement-breakpoint
CREATE INDEX session_relationships_tenant_id_idx ON public.session_relationships USING btree (tenant_id);
--> statement-breakpoint
CREATE INDEX session_relationships_tenant_source_idx ON public.session_relationships USING btree (tenant_id, source_session_id);
--> statement-breakpoint
CREATE INDEX session_relationships_tenant_target_idx ON public.session_relationships USING btree (tenant_id, target_session_id);
--> statement-breakpoint
CREATE INDEX sessions_agent_idx ON public.sessions USING btree (agent_id);
--> statement-breakpoint
CREATE INDEX sessions_agentic_tool_idx ON public.sessions USING btree (agentic_tool);
--> statement-breakpoint
CREATE INDEX sessions_agentic_tool_preset_idx ON public.sessions USING btree (agentic_tool_preset_id);
--> statement-breakpoint
CREATE INDEX sessions_created_idx ON public.sessions USING btree (created_at);
--> statement-breakpoint
CREATE INDEX sessions_forked_idx ON public.sessions USING btree (forked_from_session_id);
--> statement-breakpoint
CREATE INDEX sessions_parent_idx ON public.sessions USING btree (parent_session_id);
--> statement-breakpoint
CREATE UNIQUE INDEX sessions_schedule_run_unique ON public.sessions USING btree (tenant_id, schedule_id, scheduled_run_at) WHERE ((schedule_id IS NOT NULL) AND (scheduled_run_at IS NOT NULL));
--> statement-breakpoint
CREATE INDEX sessions_scheduled_flag_idx ON public.sessions USING btree (is_scheduled);
--> statement-breakpoint
CREATE INDEX sessions_scheduler_init_pending_idx ON public.sessions USING btree (created_at, session_id) WHERE ((is_scheduled = true) AND (scheduled_run_at IS NOT NULL) AND (scheduler_init_completed_at IS NULL));
--> statement-breakpoint
CREATE INDEX sessions_status_idx ON public.sessions USING btree (status);
--> statement-breakpoint
CREATE INDEX sessions_status_ready_idx ON public.sessions USING btree (status, ready_for_prompt);
--> statement-breakpoint
CREATE INDEX sessions_tenant_id_idx ON public.sessions USING btree (tenant_id);
--> statement-breakpoint
CREATE INDEX task_usage_ledger_tenant_created_idx ON public.task_usage_ledger USING btree (tenant_id, task_created_at);
--> statement-breakpoint
CREATE INDEX task_usage_ledger_tenant_id_idx ON public.task_usage_ledger USING btree (tenant_id);
--> statement-breakpoint
CREATE INDEX task_usage_ledger_tenant_model_idx ON public.task_usage_ledger USING btree (tenant_id, model);
--> statement-breakpoint
CREATE INDEX task_usage_ledger_tenant_tool_idx ON public.task_usage_ledger USING btree (tenant_id, agentic_tool);
--> statement-breakpoint
CREATE INDEX task_usage_ledger_tenant_user_created_idx ON public.task_usage_ledger USING btree (tenant_id, user_id, task_created_at);
--> statement-breakpoint
CREATE INDEX tasks_created_idx ON public.tasks USING btree (created_at);
--> statement-breakpoint
CREATE INDEX tasks_queue_idx ON public.tasks USING btree (session_id, status, queue_position);
--> statement-breakpoint
CREATE INDEX tasks_queue_scan_idx ON public.tasks USING btree (tenant_id, session_id, created_at) WHERE (status = 'queued'::text);
--> statement-breakpoint
CREATE UNIQUE INDEX tasks_queued_position_unique ON public.tasks USING btree (session_id, queue_position) WHERE (status = 'queued'::text);
--> statement-breakpoint
CREATE INDEX tasks_runtime_dispatch_idx ON public.tasks USING btree (started_at, task_id) WHERE ((status = 'dispatching'::text) AND (executor_connected_at IS NULL) AND (started_at IS NOT NULL) AND (dispatch_timeout_observed_at IS NULL));
--> statement-breakpoint
CREATE INDEX tasks_runtime_heartbeat_idx ON public.tasks USING btree (last_executor_heartbeat_at, task_id) WHERE ((status = ANY (ARRAY['running'::text, 'awaiting_permission'::text, 'awaiting_input'::text])) AND (last_executor_heartbeat_at IS NOT NULL));
--> statement-breakpoint
CREATE INDEX tasks_runtime_termination_idx ON public.tasks USING btree (termination_coordination_expires_at, task_id) WHERE ((status = 'stopping'::text) AND (termination_unverified_at IS NULL));
--> statement-breakpoint
CREATE INDEX tasks_session_created_idx ON public.tasks USING btree (session_id, created_at);
--> statement-breakpoint
CREATE INDEX tasks_session_idx ON public.tasks USING btree (session_id);
--> statement-breakpoint
CREATE INDEX tasks_session_task_id_idx ON public.tasks USING btree (session_id, task_id);
--> statement-breakpoint
CREATE INDEX tasks_status_idx ON public.tasks USING btree (status);
--> statement-breakpoint
CREATE INDEX tasks_tenant_id_idx ON public.tasks USING btree (tenant_id);
--> statement-breakpoint
CREATE INDEX uploads_expiry_idx ON public.uploads USING btree (expires_at);
--> statement-breakpoint
CREATE INDEX uploads_tenant_owner_idx ON public.uploads USING btree (tenant_id, created_by);
--> statement-breakpoint
CREATE INDEX uploads_tenant_session_idx ON public.uploads USING btree (tenant_id, session_id);
--> statement-breakpoint
CREATE INDEX user_api_keys_prefix_idx ON public.user_api_keys USING btree (prefix);
--> statement-breakpoint
CREATE INDEX user_api_keys_tenant_id_idx ON public.user_api_keys USING btree (tenant_id);
--> statement-breakpoint
CREATE INDEX user_api_keys_user_idx ON public.user_api_keys USING btree (user_id);
--> statement-breakpoint
CREATE INDEX user_mcp_oauth_tokens_pk ON public.user_mcp_oauth_tokens USING btree (user_id, mcp_server_id);
--> statement-breakpoint
CREATE INDEX user_mcp_oauth_tokens_server_idx ON public.user_mcp_oauth_tokens USING btree (mcp_server_id);
--> statement-breakpoint
CREATE UNIQUE INDEX user_mcp_oauth_tokens_shared_server_uq ON public.user_mcp_oauth_tokens USING btree (mcp_server_id) WHERE (user_id IS NULL);
--> statement-breakpoint
CREATE INDEX user_mcp_oauth_tokens_tenant_id_idx ON public.user_mcp_oauth_tokens USING btree (tenant_id);
--> statement-breakpoint
CREATE INDEX user_mcp_oauth_tokens_user_idx ON public.user_mcp_oauth_tokens USING btree (user_id);
--> statement-breakpoint
CREATE UNIQUE INDEX user_mcp_oauth_tokens_user_server_uq ON public.user_mcp_oauth_tokens USING btree (user_id, mcp_server_id) WHERE (user_id IS NOT NULL);
--> statement-breakpoint
CREATE INDEX users_tenant_id_idx ON public.users USING btree (tenant_id);
--> statement-breakpoint
CREATE UNIQUE INDEX users_tenant_user_id_unique ON public.users USING btree (tenant_id, user_id);
--> statement-breakpoint
CREATE UNIQUE INDEX users_tenant_username_unique ON public.users USING btree (tenant_id, username);
--> statement-breakpoint
CREATE INDEX users_username_idx ON public.users USING btree (username);
--> statement-breakpoint
CREATE TRIGGER tasks_sync_usage_ledger_insert AFTER INSERT ON public.tasks FOR EACH ROW EXECUTE FUNCTION public.disco_sync_task_usage_ledger();
--> statement-breakpoint
CREATE TRIGGER tasks_sync_usage_ledger_update AFTER UPDATE OF data, completed_at, created_by, session_id ON public.tasks FOR EACH ROW EXECUTE FUNCTION public.disco_sync_task_usage_ledger();
--> statement-breakpoint
ALTER TABLE ONLY public.app_variables
    ADD CONSTRAINT app_variables_updated_by_users_user_id_fk FOREIGN KEY (updated_by) REFERENCES public.users(user_id) ON DELETE SET NULL DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.group_memberships
    ADD CONSTRAINT group_memberships_added_by_users_user_id_fk FOREIGN KEY (added_by) REFERENCES public.users(user_id) ON DELETE SET NULL DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.group_memberships
    ADD CONSTRAINT group_memberships_group_id_groups_group_id_fk FOREIGN KEY (group_id) REFERENCES public.groups(group_id) ON DELETE CASCADE DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.group_memberships
    ADD CONSTRAINT group_memberships_user_id_users_user_id_fk FOREIGN KEY (user_id) REFERENCES public.users(user_id) ON DELETE CASCADE DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.groups
    ADD CONSTRAINT groups_created_by_users_user_id_fk FOREIGN KEY (created_by) REFERENCES public.users(user_id) ON DELETE SET NULL DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.mcp_oauth_pending_flows
    ADD CONSTRAINT mcp_oauth_pending_flows_tenant_server_fk FOREIGN KEY (tenant_id, mcp_server_id) REFERENCES public.mcp_servers(tenant_id, mcp_server_id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.mcp_oauth_pending_flows
    ADD CONSTRAINT mcp_oauth_pending_flows_tenant_user_fk FOREIGN KEY (tenant_id, user_id) REFERENCES public.users(tenant_id, user_id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_session_id_sessions_session_id_fk FOREIGN KEY (session_id) REFERENCES public.sessions(session_id) ON DELETE CASCADE DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_task_id_tasks_task_id_fk FOREIGN KEY (task_id) REFERENCES public.tasks(task_id) ON DELETE SET NULL DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.schedules
    ADD CONSTRAINT schedules_agent_id_agents_agent_id_fk FOREIGN KEY (agent_id) REFERENCES public.agents(agent_id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.schedules
    ADD CONSTRAINT schedules_agentic_tool_preset_id_fkey FOREIGN KEY (agentic_tool_preset_id) REFERENCES public.agentic_tool_presets(preset_id) ON DELETE RESTRICT DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.schedules
    ADD CONSTRAINT schedules_created_by_users_user_id_fk FOREIGN KEY (created_by) REFERENCES public.users(user_id) DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.schedules
    ADD CONSTRAINT schedules_last_run_session_id_sessions_session_id_fk FOREIGN KEY (last_run_session_id) REFERENCES public.sessions(session_id) ON DELETE SET NULL DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.session_env_selections
    ADD CONSTRAINT session_env_selections_session_id_sessions_session_id_fk FOREIGN KEY (session_id) REFERENCES public.sessions(session_id) ON DELETE CASCADE DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.session_mcp_servers
    ADD CONSTRAINT session_mcp_servers_mcp_server_id_mcp_servers_mcp_server_id_fk FOREIGN KEY (mcp_server_id) REFERENCES public.mcp_servers(mcp_server_id) ON DELETE CASCADE DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.session_mcp_servers
    ADD CONSTRAINT session_mcp_servers_session_id_sessions_session_id_fk FOREIGN KEY (session_id) REFERENCES public.sessions(session_id) ON DELETE CASCADE DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.session_relationships
    ADD CONSTRAINT session_relationships_callback_session_id_sessions_session_id_f FOREIGN KEY (callback_session_id) REFERENCES public.sessions(session_id) ON DELETE SET NULL DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.session_relationships
    ADD CONSTRAINT session_relationships_source_session_id_sessions_session_id_fk FOREIGN KEY (source_session_id) REFERENCES public.sessions(session_id) ON DELETE CASCADE DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.session_relationships
    ADD CONSTRAINT session_relationships_target_session_id_sessions_session_id_fk FOREIGN KEY (target_session_id) REFERENCES public.sessions(session_id) ON DELETE CASCADE DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_agent_id_agents_agent_id_fk FOREIGN KEY (agent_id) REFERENCES public.agents(agent_id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_agentic_tool_preset_id_fkey FOREIGN KEY (agentic_tool_preset_id) REFERENCES public.agentic_tool_presets(preset_id) ON DELETE RESTRICT DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_schedule_id_schedules_schedule_id_fk FOREIGN KEY (schedule_id) REFERENCES public.schedules(schedule_id) ON DELETE SET NULL DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_session_id_sessions_session_id_fk FOREIGN KEY (session_id) REFERENCES public.sessions(session_id) ON DELETE CASCADE DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.user_api_keys
    ADD CONSTRAINT user_api_keys_user_id_users_user_id_fk FOREIGN KEY (user_id) REFERENCES public.users(user_id) ON DELETE CASCADE DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.user_mcp_oauth_tokens
    ADD CONSTRAINT user_mcp_oauth_tokens_mcp_server_id_mcp_servers_mcp_server_id_f FOREIGN KEY (mcp_server_id) REFERENCES public.mcp_servers(mcp_server_id) ON DELETE CASCADE DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.user_mcp_oauth_tokens
    ADD CONSTRAINT user_mcp_oauth_tokens_tenant_server_fk FOREIGN KEY (tenant_id, mcp_server_id) REFERENCES public.mcp_servers(tenant_id, mcp_server_id) ON DELETE CASCADE DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.user_mcp_oauth_tokens
    ADD CONSTRAINT user_mcp_oauth_tokens_tenant_user_fk FOREIGN KEY (tenant_id, user_id) REFERENCES public.users(tenant_id, user_id) ON DELETE CASCADE DEFERRABLE;
--> statement-breakpoint
ALTER TABLE ONLY public.user_mcp_oauth_tokens
    ADD CONSTRAINT user_mcp_oauth_tokens_user_id_users_user_id_fk FOREIGN KEY (user_id) REFERENCES public.users(user_id) ON DELETE CASCADE DEFERRABLE;
--> statement-breakpoint
ALTER TABLE public.agentic_tool_presets ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.agents ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.app_variables ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.executor_session_token_authorities ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY executor_session_token_maintenance ON public.executor_session_token_authorities FOR SELECT USING (((current_setting('disco.system_scope'::text, true) = 'executor_token_maintenance'::text) AND ((expires_at < (CURRENT_TIMESTAMP - '24:00:00'::interval)) OR (revoked_at < (CURRENT_TIMESTAMP - '24:00:00'::interval)))));
--> statement-breakpoint
CREATE POLICY github_install_state_callback_discovery ON public.github_install_states FOR SELECT USING ((current_setting('disco.system_scope'::text, true) = 'github_install_state_callback'::text));
--> statement-breakpoint
CREATE POLICY github_install_state_maintenance ON public.github_install_states FOR SELECT USING (((current_setting('disco.system_scope'::text, true) = 'github_install_state_maintenance'::text) AND (expires_at <= CURRENT_TIMESTAMP)));
--> statement-breakpoint
ALTER TABLE public.github_install_states ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.group_memberships ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.groups ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY mcp_oauth_callback_select ON public.mcp_oauth_pending_flows FOR SELECT USING (((current_setting('disco.system_scope'::text, true) = 'mcp_oauth_callback'::text) AND ((state_hash)::text = current_setting('disco.oauth_state_hash'::text, true))));
--> statement-breakpoint
CREATE POLICY mcp_oauth_callback_update ON public.mcp_oauth_pending_flows FOR UPDATE USING (((current_setting('disco.system_scope'::text, true) = 'mcp_oauth_callback'::text) AND ((state_hash)::text = current_setting('disco.oauth_state_hash'::text, true)) AND (status = 'pending'::text))) WITH CHECK (((current_setting('disco.system_scope'::text, true) = 'mcp_oauth_callback'::text) AND ((state_hash)::text = current_setting('disco.oauth_state_hash'::text, true)) AND (status = ANY (ARRAY['exchanging'::text, 'failed'::text, 'expired'::text]))));
--> statement-breakpoint
CREATE POLICY mcp_oauth_maintenance_delete ON public.mcp_oauth_pending_flows FOR DELETE USING (((current_setting('disco.system_scope'::text, true) = 'mcp_oauth_maintenance'::text) AND (status = ANY (ARRAY['succeeded'::text, 'failed'::text, 'ambiguous'::text, 'expired'::text])) AND (finished_at <= (CURRENT_TIMESTAMP - '24:00:00'::interval))));
--> statement-breakpoint
CREATE POLICY mcp_oauth_maintenance_select ON public.mcp_oauth_pending_flows FOR SELECT USING (((current_setting('disco.system_scope'::text, true) = 'mcp_oauth_maintenance'::text) AND (((status = 'pending'::text) AND (expires_at <= CURRENT_TIMESTAMP)) OR ((status = 'exchanging'::text) AND (exchange_started_at <= (CURRENT_TIMESTAMP - '00:02:00'::interval))) OR ((status = ANY (ARRAY['succeeded'::text, 'failed'::text, 'ambiguous'::text, 'expired'::text])) AND (finished_at <= (CURRENT_TIMESTAMP - '24:00:00'::interval))) OR ((status = ANY (ARRAY['ambiguous'::text, 'expired'::text])) AND (sealed_material IS NULL) AND (finished_at = CURRENT_TIMESTAMP)))));
--> statement-breakpoint
CREATE POLICY mcp_oauth_maintenance_update ON public.mcp_oauth_pending_flows FOR UPDATE USING (((current_setting('disco.system_scope'::text, true) = 'mcp_oauth_maintenance'::text) AND (((status = 'pending'::text) AND (expires_at <= CURRENT_TIMESTAMP)) OR ((status = 'exchanging'::text) AND (exchange_started_at <= (CURRENT_TIMESTAMP - '00:02:00'::interval)))))) WITH CHECK (((current_setting('disco.system_scope'::text, true) = 'mcp_oauth_maintenance'::text) AND (status = ANY (ARRAY['expired'::text, 'ambiguous'::text])) AND (sealed_material IS NULL)));
--> statement-breakpoint
ALTER TABLE public.mcp_oauth_pending_flows ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.mcp_servers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY scheduler_discovery ON public.schedules FOR SELECT USING (((enabled = true) AND (current_setting('disco.system_scope'::text, true) = 'scheduler_discovery'::text)));
--> statement-breakpoint
CREATE POLICY scheduler_recovery_discovery ON public.sessions FOR SELECT USING (((is_scheduled = true) AND (scheduled_run_at IS NOT NULL) AND (scheduler_init_completed_at IS NULL) AND (current_setting('disco.system_scope'::text, true) = 'scheduler_discovery'::text)));
--> statement-breakpoint
ALTER TABLE public.schedules ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.session_env_selections ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.session_mcp_servers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.session_relationships ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.sessions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY task_queue_discovery ON public.tasks FOR SELECT USING (((status = 'queued'::text) AND (current_setting('disco.system_scope'::text, true) = 'task_queue_discovery'::text)));
--> statement-breakpoint
CREATE POLICY task_runtime_discovery ON public.tasks FOR SELECT USING (((current_setting('disco.system_scope'::text, true) = 'task_runtime_discovery'::text) AND (status = ANY (ARRAY['dispatching'::text, 'running'::text, 'stopping'::text, 'awaiting_permission'::text, 'awaiting_input'::text]))));
--> statement-breakpoint
ALTER TABLE public.task_usage_ledger ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation_agentic_tool_presets ON public.agentic_tool_presets USING ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text))) WITH CHECK ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_agents ON public.agents USING ((tenant_id = NULLIF(current_setting('disco.tenant_id'::text, true), ''::text))) WITH CHECK ((tenant_id = NULLIF(current_setting('disco.tenant_id'::text, true), ''::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_app_variables ON public.app_variables USING ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text))) WITH CHECK ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_executor_session_token_authorities ON public.executor_session_token_authorities USING ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text))) WITH CHECK ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_github_install_states ON public.github_install_states USING ((tenant_id = NULLIF(current_setting('disco.tenant_id'::text, true), ''::text))) WITH CHECK ((tenant_id = NULLIF(current_setting('disco.tenant_id'::text, true), ''::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_group_memberships ON public.group_memberships USING ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text))) WITH CHECK ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_groups ON public.groups USING ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text))) WITH CHECK ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_mcp_oauth_pending_flows ON public.mcp_oauth_pending_flows USING (((COALESCE(current_setting('disco.system_scope'::text, true), ''::text) = ''::text) AND (tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text)))) WITH CHECK (((COALESCE(current_setting('disco.system_scope'::text, true), ''::text) = ''::text) AND (tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text))));
--> statement-breakpoint
CREATE POLICY tenant_isolation_mcp_servers ON public.mcp_servers USING ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text))) WITH CHECK ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_messages ON public.messages USING ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text))) WITH CHECK ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_schedules ON public.schedules USING ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text))) WITH CHECK ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_session_env_selections ON public.session_env_selections USING ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text))) WITH CHECK ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_session_mcp_servers ON public.session_mcp_servers USING ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text))) WITH CHECK ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_session_relationships ON public.session_relationships USING ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text))) WITH CHECK ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_sessions ON public.sessions USING ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text))) WITH CHECK ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_task_usage_ledger ON public.task_usage_ledger USING ((tenant_id = NULLIF(current_setting('disco.tenant_id'::text, true), ''::text))) WITH CHECK ((tenant_id = NULLIF(current_setting('disco.tenant_id'::text, true), ''::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_tasks ON public.tasks USING ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text))) WITH CHECK ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_uploads ON public.uploads USING ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text))) WITH CHECK ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_user_api_keys ON public.user_api_keys USING ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text))) WITH CHECK ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_user_mcp_oauth_tokens ON public.user_mcp_oauth_tokens USING ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text))) WITH CHECK ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_users ON public.users USING ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text))) WITH CHECK ((tenant_id = COALESCE(NULLIF(current_setting('disco.tenant_id'::text, true), ''::text), 'default'::text)));
--> statement-breakpoint
CREATE POLICY upload_maintenance_discovery ON public.uploads FOR SELECT USING (((expires_at IS NOT NULL) AND (expires_at < CURRENT_TIMESTAMP) AND (current_setting('disco.system_scope'::text, true) = 'upload_maintenance'::text)));
--> statement-breakpoint
ALTER TABLE public.uploads ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.user_api_keys ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.user_mcp_oauth_tokens ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
