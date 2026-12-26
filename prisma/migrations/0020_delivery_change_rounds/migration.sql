-- Deliver, then get paid (client notes 2026-12-24): change rounds on a delivery. Additive only.

-- AlterEnum
ALTER TYPE "BookingStatus" ADD VALUE 'CHANGES_REQUESTED';

-- CreateEnum
CREATE TYPE "ChangeReason" AS ENUM ('EDIT', 'LENGTH', 'MUSIC', 'CROP', 'OTHER');

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "changeRounds" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "deliveries" ADD COLUMN     "round" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "change_requests" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "round" INTEGER NOT NULL,
    "reason" "ChangeReason" NOT NULL,
    "details" TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answeredAt" TIMESTAMP(3),

    CONSTRAINT "change_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "change_requests_bookingId_round_key" ON "change_requests"("bookingId", "round");

-- AddForeignKey
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Auto-release moves from 48 to 72 hours after the latest delivery (owner asked 2026-12-24).
-- Only a row still at the old default is changed; a value an admin set stays.
UPDATE "business_rules" SET "value" = '72'::jsonb, "note" = 'Hours after the latest delivery before payment releases to the creator on its own (also the report window)', "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'AUTO_RELEASE_HOURS' AND "value" = '48'::jsonb;
