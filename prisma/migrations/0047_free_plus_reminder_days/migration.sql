-- The reminder that free Plus ends goes out 3 days before the end instead of 30. Data only.
-- Only a row still at 30 is changed; a value an admin set stays.
UPDATE "business_rules" SET "value" = '3'::jsonb, "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'COMP_PLUS_REMINDER_DAYS' AND "value" IN ('30'::jsonb, '"30"'::jsonb);
