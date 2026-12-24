-- Sending a Lead to the CRM is the VA's act, with a reason (send or hold); evergreen campaigns
-- re-queue their own contacts when the repeat gap has passed.
CREATE TABLE "lead_decisions" (
	"id" serial PRIMARY KEY NOT NULL,
	"owner_id" integer NOT NULL,
	"decision" text NOT NULL,
	"reason" text NOT NULL,
	"note" text,
	"by_user" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "lead_decisions" ADD CONSTRAINT "lead_decisions_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lead_decisions_owner_idx" ON "lead_decisions" USING btree ("owner_id");--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "repeat" boolean DEFAULT false NOT NULL;
