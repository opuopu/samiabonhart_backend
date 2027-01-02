-- Plus perks: a list saved before the perk names changed can hold an old name, and then every save is refused. Data only.

-- RADIUS_100 is RADIUS_ANYWHERE now. Any other unknown name is removed, as is a repeated one. The order stays.
-- A list with no known name left gets the standard list. A list that is already right is not touched.
UPDATE "business_rules" AS r SET "value" = n."value", "updatedAt" = CURRENT_TIMESTAMP
FROM (
  SELECT b."key", COALESCE(
    jsonb_agg(to_jsonb(p."name") ORDER BY p."pos") FILTER (WHERE p."name" IS NOT NULL),
    '["RADIUS_ANYWHERE","OTHER_CITIES","MESSAGE_BEFORE_BOOKING","VIEWER_NAMES","PRIVATE_BROWSING","ALL_PROFILE_STYLES","MEETUPS","FEATURED"]'::jsonb
  ) AS "value"
  FROM "business_rules" b
  LEFT JOIN LATERAL (
    SELECT x."name", MIN(x."ord") AS "pos"
    FROM (
      SELECT CASE WHEN e."item" = '"RADIUS_100"'::jsonb THEN 'RADIUS_ANYWHERE' ELSE e."item" #>> '{}' END AS "name", e."ord"
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(b."value") = 'array' THEN b."value" ELSE '[]'::jsonb END) WITH ORDINALITY AS e("item", "ord")
    ) x
    WHERE x."name" IN ('RADIUS_ANYWHERE', 'OTHER_CITIES', 'MESSAGE_BEFORE_BOOKING', 'VIEWER_NAMES', 'PRIVATE_BROWSING', 'ALL_PROFILE_STYLES', 'MEETUPS', 'FEATURED')
    GROUP BY x."name"
  ) p ON TRUE
  WHERE b."key" = 'PLUS_PERKS' AND jsonb_typeof(b."value") = 'array' AND b."value" <> '[]'::jsonb
  GROUP BY b."key"
) n
WHERE r."key" = n."key" AND r."value" IS DISTINCT FROM n."value";
