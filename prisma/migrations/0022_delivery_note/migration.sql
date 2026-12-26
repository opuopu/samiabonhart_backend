-- The creator's note to the client, kept on the DELIVERED event of each delivery round. Additive only.

-- AlterTable
ALTER TABLE "booking_events" ADD COLUMN     "deliveryNote" TEXT;
