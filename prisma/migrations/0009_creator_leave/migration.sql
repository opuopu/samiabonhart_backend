-- AlterEnum
ALTER TYPE "CreatorStatus" ADD VALUE 'LEFT';

-- AlterTable
ALTER TABLE "audit_logs" ALTER COLUMN "adminId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "creator_profiles" ADD COLUMN     "leftAt" TIMESTAMP(3);

