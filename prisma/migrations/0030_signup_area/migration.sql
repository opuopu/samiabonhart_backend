-- Sign-up opens city by city (ADR-0024).
ALTER TABLE "cities" ADD COLUMN "signupOpen" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "signupRadiusMi" INTEGER NOT NULL DEFAULT 50;

ALTER TABLE "users" ADD COLUMN "signupAreaAt" TIMESTAMP(3);

-- Everyone who already has an account stays in.
UPDATE "users" SET "signupAreaAt" = CURRENT_TIMESTAMP;

CREATE TABLE "signup_waitlist" (
    "userId" TEXT NOT NULL,
    "place" VARCHAR(80),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notifiedAt" TIMESTAMP(3),

    CONSTRAINT "signup_waitlist_pkey" PRIMARY KEY ("userId")
);

CREATE INDEX "signup_waitlist_notifiedAt_createdAt_idx" ON "signup_waitlist"("notifiedAt", "createdAt");

ALTER TABLE "signup_waitlist" ADD CONSTRAINT "signup_waitlist_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Miami first. An empty table is left alone: the server fills it on start.
INSERT INTO "cities" ("id", "name", "country", "lat", "lng")
SELECT gen_random_uuid()::text, 'Miami', 'US', 25.76, -80.19
WHERE EXISTS (SELECT 1 FROM "cities")
  AND NOT EXISTS (SELECT 1 FROM "cities" WHERE LOWER(TRIM(SPLIT_PART("name", ',', 1))) = 'miami');

UPDATE "cities" SET "signupOpen" = true, "signupRadiusMi" = 50,
  "lat" = CASE WHEN "lat" IS NULL OR "lng" IS NULL THEN 25.76 ELSE "lat" END,
  "lng" = CASE WHEN "lat" IS NULL OR "lng" IS NULL THEN -80.19 ELSE "lng" END
WHERE LOWER(TRIM(SPLIT_PART("name", ',', 1))) = 'miami';
