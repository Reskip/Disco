-- No transcript copy or backfill. A legacy session starts with a null stamp.
CREATE TABLE "dialogue_changes" (
  "tenant_id" text NOT NULL,
  "session_id" varchar(36) PRIMARY KEY REFERENCES "sessions" ("session_id") ON DELETE CASCADE,
  "revision" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dialogue_changes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "dialogue_changes" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation_dialogue_changes" ON "dialogue_changes"
  USING ("tenant_id" = NULLIF(current_setting('disco.tenant_id', true), ''))
  WITH CHECK ("tenant_id" = NULLIF(current_setting('disco.tenant_id', true), ''));
--> statement-breakpoint
CREATE FUNCTION "touch_dialogue_changes"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Order both sides of a move consistently. A cascading session deletion
  -- has already removed the parent, so never recreate its stamp.
  INSERT INTO dialogue_changes (tenant_id, session_id, revision)
    SELECT tenant_id, session_id, gen_random_uuid()::text
    FROM sessions
    WHERE (tenant_id, session_id) IN ((OLD.tenant_id, OLD.session_id), (NEW.tenant_id, NEW.session_id))
    ORDER BY session_id
    ON CONFLICT (session_id) DO UPDATE SET revision = excluded.revision;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "messages_touch_dialogue" AFTER INSERT OR DELETE ON "messages"
FOR EACH ROW EXECUTE FUNCTION "touch_dialogue_changes"();
--> statement-breakpoint
CREATE TRIGGER "messages_change_dialogue" AFTER UPDATE ON "messages"
FOR EACH ROW WHEN (OLD.dialogue_revision IS DISTINCT FROM NEW.dialogue_revision)
EXECUTE FUNCTION "touch_dialogue_changes"();
--> statement-breakpoint
-- Task provenance changes can make existing messages enter or leave a widget.
CREATE TRIGGER "tasks_change_dialogue" AFTER UPDATE OF tenant_id, task_id, session_id, created_by, data ON "tasks"
FOR EACH ROW WHEN (
  ROW(OLD.tenant_id, OLD.task_id, OLD.session_id, OLD.created_by, OLD.data->'metadata')
  IS DISTINCT FROM
  ROW(NEW.tenant_id, NEW.task_id, NEW.session_id, NEW.created_by, NEW.data->'metadata')
) EXECUTE FUNCTION "touch_dialogue_changes"();
--> statement-breakpoint
CREATE INDEX "messages_session_created_idx" ON "messages" ("session_id", "created_at");
