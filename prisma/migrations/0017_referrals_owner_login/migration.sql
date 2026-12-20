-- CreateEnum
CREATE TYPE "SignupSource" AS ENUM ('NONE', 'CREATOR_CODE', 'AGENCY_CODE', 'PERSONAL_INVITE', 'FRIEND_INVITE');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "AdminRole" ADD VALUE 'OWNER';
ALTER TYPE "AdminRole" ADD VALUE 'DEVELOPER';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "LedgerKind" ADD VALUE 'REFERRAL_DISCOUNT';
ALTER TYPE "LedgerKind" ADD VALUE 'REFERRAL_RETURN';

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "referredAt" TIMESTAMP(3),
ADD COLUMN     "referredByCreatorId" TEXT,
ADD COLUMN     "signupSource" "SignupSource" NOT NULL DEFAULT 'NONE';

-- AlterTable
ALTER TABLE "admin_users" ADD COLUMN     "recoveryCodeHashes" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "removedAt" TIMESTAMP(3),
ADD COLUMN     "totpEnabledAt" TIMESTAMP(3),
ADD COLUMN     "totpLastStep" INTEGER,
ADD COLUMN     "totpSecretEnc" TEXT,
ADD COLUMN     "twoFactorAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "twoFactorWindowAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "referralDiscountCents" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "creator_access_codes" ADD COLUMN     "city" TEXT,
ADD COLUMN     "email" TEXT,
ADD COLUMN     "grantsPlus" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "personName" TEXT,
ADD COLUMN     "sentAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "creator_referral_codes" (
    "id" TEXT NOT NULL,
    "creatorId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "creator_referral_codes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "creator_referral_codes_creatorId_key" ON "creator_referral_codes"("creatorId");

-- CreateIndex
CREATE UNIQUE INDEX "creator_referral_codes_code_key" ON "creator_referral_codes"("code");

-- CreateIndex
CREATE INDEX "users_referredByCreatorId_idx" ON "users"("referredByCreatorId");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_referredByCreatorId_fkey" FOREIGN KEY ("referredByCreatorId") REFERENCES "creator_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "creator_referral_codes" ADD CONSTRAINT "creator_referral_codes_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "creator_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

