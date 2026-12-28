-- Markets: creators may join from any city and are shown once their city is On (ADR-0025).
ALTER TABLE "cities" ADD COLUMN "label" VARCHAR(80), ADD COLUMN "region" VARCHAR(40);

ALTER TABLE "creator_profiles" ADD COLUMN "marketOpen" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "notifyOnOpen" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "openToldAt" TIMESTAMP(3);

ALTER TABLE "signup_waitlist" ADD COLUMN "consentAt" TIMESTAMP(3);

-- Three markets around Miami. An empty table is left alone: the server fills it on start.
UPDATE "cities" SET "label" = 'Miami-Dade', "region" = 'FL', "signupRadiusMi" = 25
WHERE LOWER(TRIM(SPLIT_PART("name", ',', 1))) = 'miami';

INSERT INTO "cities" ("id", "name", "country", "region", "lat", "lng", "signupOpen", "signupRadiusMi")
SELECT gen_random_uuid()::text, v."name", 'US', 'FL', v."lat", v."lng", true, 25
FROM (VALUES ('Broward', 26.12, -80.14), ('Palm Beach', 26.71, -80.05)) AS v("name", "lat", "lng")
WHERE EXISTS (SELECT 1 FROM "cities")
  AND NOT EXISTS (SELECT 1 FROM "cities" c WHERE LOWER(TRIM(SPLIT_PART(c."name", ',', 1))) = LOWER(v."name"));
