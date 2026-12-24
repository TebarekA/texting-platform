-- The nightly check against Telnyx's own message records keeps one row per day (what Telnyx charged, what
-- the check found). The rows the old 10-minute opt-out job copied from Telnyx go: Telnyx returns that list with the
-- numbers masked, so those rows named no phone, blocked nobody and only inflated the opt-out count.
CREATE TABLE "telnyx_daily" (
	"day" date PRIMARY KEY NOT NULL,
	"cost" numeric(12, 5) DEFAULT '0' NOT NULL,
	"outbound" integer DEFAULT 0 NOT NULL,
	"inbound" integer DEFAULT 0 NOT NULL,
	"auto_replies" integer DEFAULT 0 NOT NULL,
	"unknown_outbound" integer DEFAULT 0 NOT NULL,
	"replayed_inbound" integer DEFAULT 0 NOT NULL,
	"opted_out" integer DEFAULT 0 NOT NULL,
	"not_sent" integer DEFAULT 0 NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DELETE FROM "opt_outs" WHERE "source" = 'telnyx_import' AND "phone" !~ '^[+]1[0-9]{10}$';
