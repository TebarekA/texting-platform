-- Plan item B: a campaign may carry its own values for the per-campaign restriction keys.
-- NULL = it follows the defaults in Settings -> Restrictions.
ALTER TABLE "campaigns" ADD COLUMN "restrictions" jsonb;
