-- No transcript copy or backfill. A legacy session starts with a null stamp.
CREATE TABLE "dialogue_changes" (
  "session_id" text PRIMARY KEY REFERENCES "sessions" ("session_id") ON DELETE CASCADE,
  "revision" text NOT NULL
);
--> statement-breakpoint
-- Both insert and content updates are stamped by the preceding revision migration.
CREATE TRIGGER "messages_change_dialogue" AFTER UPDATE OF dialogue_revision ON messages
WHEN NEW.dialogue_revision IS NOT OLD.dialogue_revision
BEGIN
  INSERT INTO dialogue_changes (session_id, revision)
    SELECT session_id, lower(hex(randomblob(16))) FROM sessions WHERE session_id IN (NEW.session_id)
    ON CONFLICT (session_id) DO UPDATE SET revision = excluded.revision;
END;
--> statement-breakpoint
CREATE TRIGGER "messages_move_dialogue" AFTER UPDATE OF session_id ON messages
WHEN NEW.session_id IS NOT OLD.session_id
BEGIN
  INSERT INTO dialogue_changes (session_id, revision)
    SELECT session_id, lower(hex(randomblob(16))) FROM sessions WHERE session_id IN (OLD.session_id)
    ON CONFLICT (session_id) DO UPDATE SET revision = excluded.revision;
END;
--> statement-breakpoint
CREATE TRIGGER "messages_remove_dialogue" AFTER DELETE ON messages
BEGIN
  INSERT INTO dialogue_changes (session_id, revision)
    SELECT session_id, lower(hex(randomblob(16))) FROM sessions WHERE session_id IN (OLD.session_id)
    ON CONFLICT (session_id) DO UPDATE SET revision = excluded.revision;
END;
--> statement-breakpoint
CREATE TRIGGER "tasks_change_dialogue" AFTER UPDATE OF task_id, session_id, created_by, data ON tasks
WHEN NEW.task_id IS NOT OLD.task_id OR NEW.session_id IS NOT OLD.session_id
  OR NEW.created_by IS NOT OLD.created_by
  OR json_extract(NEW.data, '$.metadata') IS NOT json_extract(OLD.data, '$.metadata')
BEGIN
  INSERT INTO dialogue_changes (session_id, revision)
    SELECT session_id, lower(hex(randomblob(16))) FROM sessions WHERE session_id IN (OLD.session_id, NEW.session_id)
    ON CONFLICT (session_id) DO UPDATE SET revision = excluded.revision;
END;
--> statement-breakpoint
CREATE INDEX "messages_session_created_idx" ON "messages" ("session_id", "created_at");
