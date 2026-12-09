-- CreateEnum
CREATE TYPE "CreatorAccessCodeKind" AS ENUM ('AGENCY', 'PERSONAL');
-- AlterEnum
ALTER TYPE "SubscriptionStore" ADD VALUE 'COMP';
-- DropForeignKey
ALTER TABLE "creator_access_requests" DROP CONSTRAINT "creator_access_requests_userId_fkey";
-- AlterTable
ALTER TABLE "creator_access_codes" ADD COLUMN     "agencyName" TEXT,
ADD COLUMN     "kind" "CreatorAccessCodeKind" NOT NULL DEFAULT 'AGENCY';
-- AlterTable
ALTER TABLE "creator_access_requests" ADD COLUMN     "codeId" TEXT,
ADD COLUMN     "email" TEXT,
ALTER COLUMN "userId" DROP NOT NULL;
-- Backfill: existing requests came from signed-in users.
UPDATE "creator_access_requests" r SET "email" = lower(u."email") FROM "users" u WHERE u."id" = r."userId";
UPDATE "creator_access_requests" SET "email" = '' WHERE "email" IS NULL;
ALTER TABLE "creator_access_requests" ALTER COLUMN "email" SET NOT NULL;
-- AlterTable
ALTER TABLE "creator_profiles" ADD COLUMN     "declineReason" TEXT,
ADD COLUMN     "declinedAt" TIMESTAMP(3),
ADD COLUMN     "featured" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "featuredAt" TIMESTAMP(3);
-- AlterTable
ALTER TABLE "credit_entries" ADD COLUMN     "expiresAt" TIMESTAMP(3),
ADD COLUMN     "remainingCents" INTEGER,
ADD COLUMN     "reminderAt" TIMESTAMP(3);
-- Backfill: existing grants expire 1 year after issue. Pre-launch data only, so unspent = full amount.
UPDATE "credit_entries" SET "expiresAt" = "createdAt" + interval '1 year', "remainingCents" = "amountCents" WHERE "amountCents" > 0;
-- AlterTable
ALTER TABLE "subscriptions" ADD COLUMN     "grantedById" TEXT,
ADD COLUMN     "reminderAt" TIMESTAMP(3);
-- CreateIndex
CREATE UNIQUE INDEX "creator_access_requests_codeId_key" ON "creator_access_requests"("codeId");
-- CreateIndex
CREATE INDEX "creator_access_requests_email_status_idx" ON "creator_access_requests"("email", "status");
-- CreateIndex
CREATE INDEX "credit_entries_userId_expiresAt_idx" ON "credit_entries"("userId", "expiresAt");
-- AddForeignKey
ALTER TABLE "creator_access_requests" ADD CONSTRAINT "creator_access_requests_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "creator_access_requests" ADD CONSTRAINT "creator_access_requests_codeId_fkey" FOREIGN KEY ("codeId") REFERENCES "creator_access_codes"("id") ON DELETE SET NULL ON UPDATE CASCADE;
