-- The person who texts is called a VA on every screen. {va_name} replaces {agent_name} in saved wording.
-- The old spelling still fills in the same name, so a template saved with it keeps working.
UPDATE "templates" SET "body" = replace("body", '{agent_name}', '{va_name}') WHERE "body" LIKE '%{agent_name}%';--> statement-breakpoint
UPDATE "template_versions" SET "body" = replace("body", '{agent_name}', '{va_name}') WHERE "body" LIKE '%{agent_name}%';
