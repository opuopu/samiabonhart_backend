-- Host edits of a meetup, the workshop reminder, lifted strikes and the data copy. Only new columns and one new table.

-- Last change of time or place with people booked. On a seat: that person may cancel with a full refund until the start.
ALTER TABLE "meetups" ADD COLUMN "changedAt" TIMESTAMP(3);
ALTER TABLE "meetup_rsvps" ADD COLUMN "changedAt" TIMESTAMP(3);

-- Claimed before the reminder goes out, so it is sent once.
ALTER TABLE "workshops" ADD COLUMN "reminderAt" TIMESTAMP(3);
CREATE INDEX "workshops_startsAt_idx" ON "workshops"("startsAt");

-- A lifted strike stays in the admin list and no longer counts.
ALTER TABLE "strikes" ADD COLUMN "liftedAt" TIMESTAMP(3);

CREATE TYPE "DataExportStatus" AS ENUM ('PREPARING', 'READY', 'FAILED');

-- One row per person. No foreign key: the row must outlive the account until the file is gone.
CREATE TABLE "data_exports" (
    "userId" TEXT NOT NULL,
    "status" "DataExportStatus" NOT NULL DEFAULT 'PREPARING',
    "requestedAt" TIMESTAMP(3) NOT NULL,
    "tries" INTEGER NOT NULL DEFAULT 0,
    "nextTryAt" TIMESTAMP(3) NOT NULL,
    "storageKey" TEXT,
    "readyAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "data_exports_pkey" PRIMARY KEY ("userId")
);
CREATE INDEX "data_exports_status_nextTryAt_idx" ON "data_exports"("status", "nextTryAt");
CREATE INDEX "data_exports_expiresAt_idx" ON "data_exports"("expiresAt");
