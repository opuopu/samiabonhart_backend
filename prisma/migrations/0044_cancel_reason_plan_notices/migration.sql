-- Why a creator cancelled. The note is for admins only.
ALTER TABLE "bookings" ADD COLUMN "cancelReason" TEXT, ADD COLUMN "cancelNote" TEXT;

-- A failed payment or an ended plan is told once per period.
ALTER TABLE "subscriptions"
  ADD COLUMN "paymentFailedAt" TIMESTAMP(3),
  ADD COLUMN "paymentFailedToldAt" TIMESTAMP(3),
  ADD COLUMN "endedAt" TIMESTAMP(3),
  ADD COLUMN "endedToldAt" TIMESTAMP(3);
-- Nobody is told now about something that happened before this update.
UPDATE "subscriptions" SET "endedToldAt" = now() AT TIME ZONE 'UTC'
  WHERE "status" IN ('EXPIRED', 'CANCELLED') OR "periodEnd" < now() AT TIME ZONE 'UTC';
UPDATE "subscriptions" SET "paymentFailedToldAt" = now() AT TIME ZONE 'UTC'
  WHERE "status" IN ('GRACE', 'PAYMENT_FAILED');

-- One report per person and review. Empty on older reports, which are found by their columns.
ALTER TABLE "reports" ADD COLUMN "reviewKey" TEXT;
CREATE UNIQUE INDEX "reports_reviewKey_key" ON "reports"("reviewKey");

-- The creator's own email copy of a sent invoice. Invoices sent before this update get none.
ALTER TABLE "studio_invoices" ADD COLUMN "creatorCopyAt" TIMESTAMP(3);
UPDATE "studio_invoices" SET "creatorCopyAt" = "sentAt" WHERE "sentAt" IS NOT NULL;

-- Uploads for chats, help tickets and reports, so files that were never sent can be removed after a day.
CREATE TABLE "pending_uploads" (
    "key" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pending_uploads_pkey" PRIMARY KEY ("key")
);
CREATE INDEX "pending_uploads_createdAt_idx" ON "pending_uploads"("createdAt");
