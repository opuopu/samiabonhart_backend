-- ADR-0019: response windows, Now requests, asking up to 3 creators. Additive only.

-- AlterEnum
ALTER TYPE "BookingStatus" ADD VALUE 'TAKEN';

-- CreateEnum
CREATE TYPE "BookingKind" AS ENUM ('NOW', 'SCHEDULED');

-- CreateEnum
CREATE TYPE "OnlineOffReason" AS ENUM ('EXPIRED', 'BOOKED', 'IGNORED');

-- AlterTable
ALTER TABLE "creator_profiles" ADD COLUMN     "availableUntil" TIMESTAMP(3),
ADD COLUMN     "nowIgnoredCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "onlineOffReason" "OnlineOffReason";

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "acceptClaimedAt" TIMESTAMP(3),
ADD COLUMN     "arrivalMinutes" INTEGER,
ADD COLUMN     "groupId" TEXT,
ADD COLUMN     "kind" "BookingKind" NOT NULL DEFAULT 'SCHEDULED',
ADD COLUMN     "requestedAt" TIMESTAMP(3),
ADD COLUMN     "voidPending" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "booking_groups" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "claimedBookingId" TEXT,
    "claimedAt" TIMESTAMP(3),
    "wonBookingId" TEXT,
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "booking_groups_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "booking_groups_clientId_idx" ON "booking_groups"("clientId");

-- CreateIndex
CREATE INDEX "booking_groups_closedAt_wonBookingId_idx" ON "booking_groups"("closedAt", "wonBookingId");

-- CreateIndex
CREATE INDEX "bookings_groupId_idx" ON "bookings"("groupId");

-- CreateIndex
CREATE INDEX "bookings_voidPending_idx" ON "bookings"("voidPending");

-- AddForeignKey
ALTER TABLE "booking_groups" ADD CONSTRAINT "booking_groups_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "booking_groups"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Rules, so an admin can edit them right after deploy.
INSERT INTO "business_rules" ("key", "value", "note", "updatedAt")
VALUES
  ('REQUEST_WINDOW_NOW_MIN', '20'::jsonb, 'Minutes a creator has to answer a Now request', now()),
  ('REQUEST_WINDOW_UNDER_6H_MIN', '30'::jsonb, 'Minutes to answer when the session starts in under 6 hours', now()),
  ('REQUEST_WINDOW_6_24H_MIN', '120'::jsonb, 'Minutes to answer when the session starts in 6 to 24 hours', now()),
  ('REQUEST_WINDOW_1_3D_MIN', '360'::jsonb, 'Minutes to answer when the session starts in over 24 hours, up to 3 days', now()),
  ('REQUEST_WINDOW_OVER_3D_MIN', '720'::jsonb, 'Minutes to answer when the session starts in over 3 days', now()),
  ('REQUEST_CLOSE_BEFORE_START_MIN', '30'::jsonb, 'A scheduled request closes at least this many minutes before the start', now()),
  ('REQUEST_MIN_LEAD_MIN', '60'::jsonb, 'Earliest start for a scheduled request (minutes from now)', now()),
  ('REQUEST_ASK_MAX', '3'::jsonb, 'Creators a client can ask at once (Now requests only)', now()),
  ('REQUEST_SUGGEST_AFTER_MIN', '8'::jsonb, 'Minutes before the app suggests asking another creator', now()),
  ('AVAILABLE_NOW_MAX_MIN', '120'::jsonb, 'Minutes before "Available now" turns off by itself', now()),
  ('NOW_IGNORED_LIMIT', '3'::jsonb, 'Now requests ignored in a row before "Available now" turns off', now())
ON CONFLICT ("key") DO NOTHING;
