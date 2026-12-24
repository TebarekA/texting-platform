CREATE TABLE "checkbox_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"owner_id" integer NOT NULL,
	"box" text NOT NULL,
	"ticked" boolean NOT NULL,
	"by_user" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "followups" (
	"id" serial PRIMARY KEY NOT NULL,
	"owner_id" integer NOT NULL,
	"kind" text NOT NULL,
	"number" integer DEFAULT 1 NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"sent_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"cancel_reason" text,
	"message_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "status_history" (
	"id" serial PRIMARY KEY NOT NULL,
	"owner_id" integer NOT NULL,
	"from_status" text,
	"to_status" text NOT NULL,
	"by_user" text,
	"source" text NOT NULL,
	"reason" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "template_versions" (
	"id" serial PRIMARY KEY NOT NULL,
	"template_id" integer NOT NULL,
	"version" integer NOT NULL,
	"name" text NOT NULL,
	"body" text NOT NULL,
	"edited_by" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "campaign_targets_unique";--> statement-breakpoint
ALTER TABLE "campaign_targets" ALTER COLUMN "phone_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "campaigns" ALTER COLUMN "hours_end" SET DEFAULT 19;--> statement-breakpoint
ALTER TABLE "templates" ALTER COLUMN "kind" SET DEFAULT 'first_text';--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "agent_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "list_members" ADD COLUMN "is_new" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "lists" ADD COLUMN "summary" jsonb;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "owner_id" integer;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "phone_id" integer;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "template_version" integer;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "opt_out_line" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "sent_by_user_id" integer;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "status" text DEFAULT 'new' NOT NULL;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "status_set_by" text;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "status_set_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "assigned_user_id" integer;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "first_campaign_id" integer;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "first_text_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "our_number" text;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "cb_timeline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "cb_condition_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "cb_motivation_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "cb_price_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "unread" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "unanswered" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "unanswered_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "last_inbound_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "last_outbound_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "last_message_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "snooze_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "excluded_reason" text;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "crm_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "source" text;--> statement-breakpoint
ALTER TABLE "phones" ADD COLUMN "position" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN "script_step" text;--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN "sim_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN "updated_by" text;--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN "updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "email" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "auth_id" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "role" text DEFAULT 'agent' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "first_name" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "shift_start" integer DEFAULT 9 NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "shift_end" integer DEFAULT 17 NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "active" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "password_hash" text;--> statement-breakpoint
ALTER TABLE "checkbox_events" ADD CONSTRAINT "checkbox_events_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "followups" ADD CONSTRAINT "followups_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_history" ADD CONSTRAINT "status_history_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_versions" ADD CONSTRAINT "template_versions_template_id_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."templates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "followups_owner_idx" ON "followups" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "followups_due_idx" ON "followups" USING btree ("due_at");--> statement-breakpoint
CREATE INDEX "status_history_owner_idx" ON "status_history" USING btree ("owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "template_versions_unique" ON "template_versions" USING btree ("template_id","version");--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_phone_id_phones_id_fk" FOREIGN KEY ("phone_id") REFERENCES "public"."phones"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
DELETE FROM "campaign_targets" t USING "campaign_targets" k WHERE t."campaign_id" = k."campaign_id" AND t."owner_id" = k."owner_id" AND t."id" > k."id";--> statement-breakpoint
CREATE UNIQUE INDEX "campaign_targets_owner_unique" ON "campaign_targets" USING btree ("campaign_id","owner_id");--> statement-breakpoint
CREATE INDEX "messages_owner_idx" ON "messages" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "owners_status_idx" ON "owners" USING btree ("status");--> statement-breakpoint
CREATE INDEX "owners_assigned_idx" ON "owners" USING btree ("assigned_user_id");--> statement-breakpoint
CREATE INDEX "owners_unanswered_idx" ON "owners" USING btree ("unanswered");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_email_unique" UNIQUE("email");--> statement-breakpoint
-- Data carried over from the first model (conversation per phone -> one thread and one status per contact)
INSERT INTO "owners" ("full_name", "source") SELECT p."phone", 'unknown:' || p."id" FROM "phones" p WHERE p."owner_id" IS NULL;--> statement-breakpoint
UPDATE "phones" p SET "owner_id" = o."id" FROM "owners" o WHERE p."owner_id" IS NULL AND o."source" = 'unknown:' || p."id";--> statement-breakpoint
UPDATE "owners" SET "source" = 'unknown' WHERE "source" LIKE 'unknown:%';--> statement-breakpoint
UPDATE "phones" SET "status" = 'wrong_number' WHERE "status" = 'wrong';--> statement-breakpoint
UPDATE "phones" SET "status" = 'opted_out' WHERE "status" = 'dnc';--> statement-breakpoint
UPDATE "messages" m SET "owner_id" = p."owner_id", "phone_id" = p."id" FROM "conversations" c JOIN "phones" p ON p."id" = c."phone_id" WHERE m."conversation_id" = c."id";--> statement-breakpoint
UPDATE "messages" SET "kind" = CASE WHEN "direction" = 'inbound' THEN 'inbound' WHEN "campaign_id" IS NOT NULL THEN 'first_text' ELSE 'reply' END WHERE "kind" IS NULL;--> statement-breakpoint
UPDATE "owners" o SET
  "status" = CASE c."status"
    WHEN 'no_response' THEN 'pending_first_reply'
    WHEN 'no_status' THEN 'first_reply_received'
    WHEN 'follow_up' THEN 'stopped_replying_fu1'
    WHEN 'no_answer_2' THEN 'stopped_replying_fu2'
    WHEN 'hot_lead' THEN 'lead'
    WHEN 'warm_lead' THEN 'interested'
    WHEN 'dnc' THEN 'opted_out'
    WHEN 'opted_out' THEN 'opted_out'
    WHEN 'wrong_number' THEN 'excluded_wrong_number'
    WHEN 'not_interested' THEN 'not_interested'
    WHEN 'sold' THEN 'sold'
    ELSE 'first_reply_received' END,
  "status_set_by" = 'migration', "status_set_at" = now(),
  "our_number" = c."our_number", "unread" = c."unread",
  "last_message_at" = c."last_message_at", "last_inbound_at" = c."last_inbound_at"
FROM "conversations" c
WHERE c."owner_id" = o."id" AND c."id" = (SELECT c2."id" FROM "conversations" c2 WHERE c2."owner_id" = o."id" ORDER BY c2."last_message_at" DESC NULLS LAST, c2."id" DESC LIMIT 1);--> statement-breakpoint
UPDATE "owners" o SET "first_text_at" = f."at", "last_outbound_at" = f."last_at" FROM (SELECT "owner_id", min("created_at") AS "at", max("created_at") AS "last_at" FROM "messages" WHERE "direction" = 'outbound' AND "owner_id" IS NOT NULL GROUP BY "owner_id") f WHERE f."owner_id" = o."id";--> statement-breakpoint
UPDATE "templates" SET "kind" = CASE "kind" WHEN 'opener' THEN 'first_text' WHEN 'followup' THEN 'no_response_followup' WHEN 'reply' THEN 'quick_reply' ELSE "kind" END;--> statement-breakpoint
UPDATE "templates" SET "active" = false WHERE "kind" IN ('first_text', 'no_response_followup');--> statement-breakpoint
INSERT INTO "template_versions" ("template_id", "version", "name", "body", "edited_by") SELECT "id", 1, "name", "body", 'migration' FROM "templates";--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_auth_id_unique" UNIQUE("auth_id");