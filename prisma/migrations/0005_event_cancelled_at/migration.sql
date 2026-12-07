-- ADR-0011: cancelledAt on meetups and workshops
-- AlterTable
ALTER TABLE "meetups" ADD COLUMN     "cancelledAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "workshops" ADD COLUMN     "cancelledAt" TIMESTAMP(3);

