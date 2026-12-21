ALTER TABLE "messages" ADD COLUMN "dialogue_revision" text;
--> statement-breakpoint
CREATE TRIGGER "messages_revision_on_insert" AFTER INSERT ON "messages"
BEGIN
  UPDATE "messages" SET "dialogue_revision" = lower(hex(randomblob(16)))
    WHERE "message_id" = NEW."message_id";
END;
--> statement-breakpoint
CREATE TRIGGER "messages_revision_on_change"
AFTER UPDATE OF "message_id", "created_at", "session_id", "task_id", "type", "role", "index", "timestamp", "parent_tool_use_id", "data" ON "messages"
WHEN OLD."message_id" IS NOT NEW."message_id" OR OLD."created_at" IS NOT NEW."created_at"
 OR OLD."session_id" IS NOT NEW."session_id" OR OLD."task_id" IS NOT NEW."task_id"
 OR OLD."type" IS NOT NEW."type" OR OLD."role" IS NOT NEW."role"
 OR OLD."index" IS NOT NEW."index" OR OLD."timestamp" IS NOT NEW."timestamp"
 OR OLD."parent_tool_use_id" IS NOT NEW."parent_tool_use_id" OR OLD."data" IS NOT NEW."data"
BEGIN
  UPDATE "messages" SET "dialogue_revision" = lower(hex(randomblob(16)))
    WHERE "message_id" = NEW."message_id";
END;
