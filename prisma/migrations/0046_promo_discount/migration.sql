-- A promo code on a booking is a discount paid by Makora, no longer credit of the client. Only new values and columns.
ALTER TYPE "LedgerKind" ADD VALUE 'PROMO_DISCOUNT';
ALTER TYPE "LedgerKind" ADD VALUE 'PROMO_RETURN';

ALTER TABLE "bookings" ADD COLUMN "promoDiscountCents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "bookings" ADD COLUMN "promoFreedAt" TIMESTAMP(3);
