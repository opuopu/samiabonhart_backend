-- What the Studio legal text promises: 7 days after a plan ends, records kept for 7 years, the rest gone in 30 days.

-- End of the paid period. Studio stays usable STUDIO_GRACE_DAYS from here. Empty = no such days (refunded, revoked).
ALTER TABLE "subscriptions" ADD COLUMN "graceFrom" TIMESTAMP(3);
UPDATE "subscriptions" SET "graceFrom" = CASE WHEN "status" = 'GRACE' THEN LEAST("periodEnd", "updatedAt") ELSE "periodEnd" END
WHERE "status" <> 'CANCELLED' AND "store" <> 'COMP';

-- Set when the creator deletes a client whose invoices or contracts stay. The contact details are cleared later.
ALTER TABLE "studio_clients" ADD COLUMN "deletedAt" TIMESTAMP(3);
CREATE INDEX "studio_clients_deletedAt_idx" ON "studio_clients"("deletedAt");

-- Deleted accounts whose Studio folder in storage still has to be emptied.
CREATE TABLE "studio_removals" (
    "creatorId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "triedAt" TIMESTAMP(3),

    CONSTRAINT "studio_removals_pkey" PRIMARY KEY ("creatorId")
);
