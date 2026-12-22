ALTER TABLE "messages" ADD COLUMN "dialogue_revision" text;
--> statement-breakpoint
CREATE FUNCTION "stamp_dialogue_revision"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF ROW(OLD.tenant_id, OLD.message_id, OLD.created_at, OLD.session_id, OLD.task_id, OLD.type,
           OLD.role, OLD."index", OLD."timestamp", OLD.parent_tool_use_id, OLD.data::text)
       IS NOT DISTINCT FROM
       ROW(NEW.tenant_id, NEW.message_id, NEW.created_at, NEW.session_id, NEW.task_id, NEW.type,
           NEW.role, NEW."index", NEW."timestamp", NEW.parent_tool_use_id, NEW.data::text) THEN
      NEW.dialogue_revision := OLD.dialogue_revision;
      RETURN NEW;
    END IF;
  END IF;
  NEW.dialogue_revision := gen_random_uuid()::text;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "messages_revision" BEFORE INSERT OR UPDATE ON "messages"
FOR EACH ROW EXECUTE FUNCTION "stamp_dialogue_revision"();
