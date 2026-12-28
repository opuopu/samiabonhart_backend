-- Creators can pick several cameras, or "Other" with their own text.
ALTER TYPE "GearCamera" ADD VALUE 'OTHER';

ALTER TABLE "creator_profiles" ADD COLUMN "gearCameras" "GearCamera"[],
ADD COLUMN "gearCameraOther" VARCHAR(80),
ALTER COLUMN "gearModel" SET DATA TYPE VARCHAR(200);

UPDATE "creator_profiles" SET "gearCameras" = ARRAY["gearCamera"] WHERE "gearCamera" IS NOT NULL;

-- "Available now" stays on for at least 8 hours. Longer values set by an admin are kept.
UPDATE "business_rules" SET "value" = '480'::jsonb, "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'AVAILABLE_NOW_MAX_MIN' AND jsonb_typeof("value") = 'number' AND ("value" #>> '{}')::numeric < 480;
