-- ADR-0012: creator access codes and requests
-- CreateEnum
CREATE TYPE "CreatorAccessRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'DECLINED');

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "creatorAccessAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "creator_access_codes" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "note" TEXT,
    "maxUses" INTEGER,
    "usedCount" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "creator_access_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "creator_access_redemptions" (
    "id" TEXT NOT NULL,
    "codeId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "creator_access_redemptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "creator_access_requests" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "socialUrl" TEXT,
    "note" TEXT,
    "status" "CreatorAccessRequestStatus" NOT NULL DEFAULT 'PENDING',
    "reason" TEXT,
    "reviewedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "creator_access_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "creator_access_codes_code_key" ON "creator_access_codes"("code");

-- CreateIndex
CREATE UNIQUE INDEX "creator_access_redemptions_userId_key" ON "creator_access_redemptions"("userId");

-- CreateIndex
CREATE INDEX "creator_access_redemptions_codeId_idx" ON "creator_access_redemptions"("codeId");

-- CreateIndex
CREATE INDEX "creator_access_requests_userId_idx" ON "creator_access_requests"("userId");

-- CreateIndex
CREATE INDEX "creator_access_requests_status_idx" ON "creator_access_requests"("status");

-- AddForeignKey
ALTER TABLE "creator_access_codes" ADD CONSTRAINT "creator_access_codes_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "creator_access_redemptions" ADD CONSTRAINT "creator_access_redemptions_codeId_fkey" FOREIGN KEY ("codeId") REFERENCES "creator_access_codes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "creator_access_redemptions" ADD CONSTRAINT "creator_access_redemptions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "creator_access_requests" ADD CONSTRAINT "creator_access_requests_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "creator_access_requests" ADD CONSTRAINT "creator_access_requests_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "admin_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Backfill: existing creators keep creator access.
UPDATE "users" SET "creatorAccessAt" = now()
WHERE "creatorAccessAt" IS NULL
  AND ("role" IN ('CREATOR', 'BOTH') OR EXISTS (SELECT 1 FROM "creator_profiles" cp WHERE cp."userId" = "users"."id"));

-- Rule: creators need an access code (or an approved request).
INSERT INTO "business_rules" ("key", "value", "note", "updatedAt")
VALUES ('CREATOR_CODE_REQUIRED', 'true'::jsonb, 'Creators need an admin access code or an approved request before creator setup', now())
ON CONFLICT ("key") DO NOTHING;
