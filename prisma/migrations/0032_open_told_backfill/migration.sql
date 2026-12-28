-- Data only (ADR-0025). Approved creators whose market is On already know it: switching the city Off and On must not message them.
-- 1970-01-01 means "nothing to announce" (OPENING_SETTLED in creatorLive.ts). The place rule is the one in market.service.ts.
-- "marketOpen" is not used here, because the server only fills it when it starts.
UPDATE "creator_profiles" p SET "openToldAt" = TIMESTAMP '1970-01-01 00:00:00'
FROM "users" u
WHERE u."id" = p."userId" AND p."status" IN ('APPROVED', 'SUSPENDED') AND p."openToldAt" IS NULL
  AND EXISTS (
    SELECT 1 FROM "cities" c WHERE c."signupOpen" AND CASE
      WHEN u."lat" IS NOT NULL AND u."lng" IS NOT NULL THEN
        c."lat" IS NOT NULL AND c."lng" IS NOT NULL
        AND 3958.8 * 2 * ASIN(SQRT(LEAST(1,
          POWER(SIN(RADIANS(c."lat" - u."lat") / 2), 2)
          + COS(RADIANS(u."lat")) * COS(RADIANS(c."lat")) * POWER(SIN(RADIANS(c."lng" - u."lng") / 2), 2)
        ))) <= c."signupRadiusMi"
      ELSE
        LOWER(TRIM(SPLIT_PART(c."name", ',', 1))) <> ''
        AND LOWER(TRIM(SPLIT_PART(c."name", ',', 1))) = LOWER(TRIM(SPLIT_PART(COALESCE(NULLIF(TRIM(p."city"), ''), u."homeCity"), ',', 1)))
    END);
