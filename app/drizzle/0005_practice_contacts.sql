-- Practice data is hidden in Live. Contacts imported with only numbers nobody can own (a US exchange
-- never starts with 0 or 1; 555 is reserved) are marked practice, like the practice list on the hosted copy.
UPDATE "owners" SET "source" = 'practice'
WHERE ("source" IS NULL OR "source" = 'import')
  AND EXISTS (SELECT 1 FROM "phones" p WHERE p."owner_id" = "owners"."id")
  AND NOT EXISTS (SELECT 1 FROM "phones" p WHERE p."owner_id" = "owners"."id" AND p."phone" ~ '^\+1[0-9]{3}[2-9][0-9]{6}$' AND p."phone" !~ '^\+1[0-9]{3}555[0-9]{4}$');
