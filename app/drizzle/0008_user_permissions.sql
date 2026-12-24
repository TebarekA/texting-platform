-- Role control. An admin can switch on, per VA login, what she may do beyond her own texting
-- (import lists, campaigns, templates, full analytics, all conversations, move contacts, export).
-- NULL = nothing switched on, which is what every login has until an admin changes it.
ALTER TABLE "users" ADD COLUMN "permissions" jsonb;
