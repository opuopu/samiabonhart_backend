-- Delivery due date, extension requests and no-delivery refunds (owner decision 2026-12-26). Additive only.

-- CreateEnum
CREATE TYPE "DeliveryExtensionStatus" AS ENUM ('PENDING', 'ACCEPTED', 'DECLINED', 'CLOSED');

-- CreateEnum
CREATE TYPE "DeliveryExtensionBy" AS ENUM ('CREATOR', 'CLIENT');

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "deliveryDueAt" TIMESTAMP(3),
ADD COLUMN     "extensionRequests" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "moreTimeGrants" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "pendingExtensionId" TEXT;

-- CreateTable
CREATE TABLE "delivery_extensions" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "by" "DeliveryExtensionBy" NOT NULL,
    "requestedById" TEXT NOT NULL,
    "previousDueAt" TIMESTAMP(3) NOT NULL,
    "newDueAt" TIMESTAMP(3) NOT NULL,
    "reason" TEXT,
    "status" "DeliveryExtensionStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answeredAt" TIMESTAMP(3),

    CONSTRAINT "delivery_extensions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "delivery_extensions_bookingId_idx" ON "delivery_extensions"("bookingId");

-- AddForeignKey
ALTER TABLE "delivery_extensions" ADD CONSTRAINT "delivery_extensions_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Rules (an existing row is kept).
INSERT INTO "business_rules" ("key", "value", "note", "updatedAt")
VALUES
  ('DELIVERY_DUE_DAYS', '7'::jsonb, 'Days after the session ends before the first delivery is due', CURRENT_TIMESTAMP),
  ('DELIVERY_REFUND_GRACE_DAYS', '7'::jsonb, 'Days after the delivery due date before an undelivered booking is refunded in full on its own', CURRENT_TIMESTAMP),
  ('DELIVERY_EXTENSION_MAX', '2'::jsonb, 'Times a creator can ask for more time to deliver on one booking', CURRENT_TIMESTAMP),
  ('DELIVERY_EXTENSION_MAX_DAYS', '7'::jsonb, 'Most days one extension can add to the delivery due date', CURRENT_TIMESTAMP),
  ('DELIVERY_MORE_TIME_MAX', '2'::jsonb, 'Times a client can give more time after the delivery due date passed', CURRENT_TIMESTAMP),
  ('DELIVERY_DUE_REMINDER_HOURS', '24'::jsonb, 'Hours before the delivery due date when the creator gets a reminder', CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

-- Sessions already started and waiting for a first delivery get the full time from today.
-- Lessons and video or phone sessions have nothing to deliver, so they get no date.
UPDATE "bookings" b
SET "deliveryDueAt" = CURRENT_TIMESTAMP + INTERVAL '7 days'
FROM "offers" o
WHERE o."id" = b."offerId"
  AND b."status" = 'STARTED'
  AND b."deliveredAt" IS NULL
  AND b."format" = 'IN_PERSON'
  AND o."mode" IS DISTINCT FROM 'TEACH';

-- Bookings waiting for a new version after a change request get the full time from today too.
UPDATE "bookings"
SET "deliveryDueAt" = CURRENT_TIMESTAMP + INTERVAL '7 days'
WHERE "status" = 'CHANGES_REQUESTED'
  AND "deliveryDueAt" IS NULL;
