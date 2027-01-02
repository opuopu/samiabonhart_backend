-- The client's approval window after delivery goes from 72 back to 48 hours. Data only.

-- Only a row still at 72 is changed; a value an admin set stays.
UPDATE "business_rules" SET "value" = '48'::jsonb, "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'AUTO_RELEASE_HOURS' AND "value" IN ('72'::jsonb, '"72"'::jsonb);

-- Legal pages: only these phrases change, wherever they are still there. All other text stays as it is, also text
-- an admin changed. Pages from before version 1.2 already say 48 hours and are not touched.
UPDATE "legal_pages" SET
  "body" = replace(replace(replace(replace(replace("body",
    '3 days (72 hours) to approve', '48 hours to approve'),
    'within 3 days (72 hours) of delivery', 'within 48 hours of delivery'),
    'not reported within 3 days (72 hours)', 'not reported within 48 hours'),
    '(or 3 days pass after delivery)', '(or 48 hours pass after delivery)'),
    'Last updated: December 2026.', 'Last updated: January 2027.'),
  "version" = CASE WHEN "version" = '1.2' THEN '1.3' ELSE "version" END,
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "slug" IN ('terms', 'creator-terms', 'refunds')
  AND ("body" LIKE '%3 days (72 hours) to approve%'
    OR "body" LIKE '%within 3 days (72 hours) of delivery%'
    OR "body" LIKE '%not reported within 3 days (72 hours)%'
    OR "body" LIKE '%(or 3 days pass after delivery)%');
