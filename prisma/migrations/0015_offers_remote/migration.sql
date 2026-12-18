-- ADR-0020: creator offers, booking snapshots, chat offers. Existing offers stay STANDARD and IN_PERSON.

-- CreateEnum
CREATE TYPE "OfferKind" AS ENUM ('STANDARD', 'CUSTOM', 'CHAT');

-- CreateEnum
CREATE TYPE "OfferFormat" AS ENUM ('IN_PERSON', 'VIDEO', 'AUDIO');

-- CreateEnum
CREATE TYPE "ChatOfferStatus" AS ENUM ('OPEN', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED');

-- AlterTable
ALTER TABLE "offers" ADD COLUMN     "description" TEXT,
ADD COLUMN     "format" "OfferFormat" NOT NULL DEFAULT 'IN_PERSON',
ADD COLUMN     "hiddenAt" TIMESTAMP(3),
ADD COLUMN     "hiddenReason" TEXT,
ADD COLUMN     "kind" "OfferKind" NOT NULL DEFAULT 'STANDARD',
ALTER COLUMN "mode" DROP NOT NULL;

-- AlterTable: snapshot columns, filled from the offer before they become required.
ALTER TABLE "bookings" ADD COLUMN     "durationMin" INTEGER,
ADD COLUMN     "format" "OfferFormat" NOT NULL DEFAULT 'IN_PERSON',
ADD COLUMN     "offerTitle" TEXT;

UPDATE "bookings" b
SET "offerTitle" = o."title", "durationMin" = o."durationMin", "format" = o."format"
FROM "offers" o
WHERE o."id" = b."offerId";

ALTER TABLE "bookings" ALTER COLUMN "durationMin" SET NOT NULL,
ALTER COLUMN "offerTitle" SET NOT NULL;

-- CreateTable
CREATE TABLE "chat_offers" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT,
    "bookingId" TEXT,
    "creatorId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "sourceOfferId" TEXT,
    "title" TEXT NOT NULL,
    "details" TEXT NOT NULL,
    "durationMin" INTEGER NOT NULL,
    "format" "OfferFormat" NOT NULL,
    "priceCents" INTEGER NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "status" "ChatOfferStatus" NOT NULL DEFAULT 'OPEN',
    "acceptedBookingId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chat_offers_pkey" PRIMARY KEY ("id")
);

-- A chat offer is sent in exactly one chat.
ALTER TABLE "chat_offers" ADD CONSTRAINT "chat_offers_thread_check" CHECK (("conversationId" IS NULL) <> ("bookingId" IS NULL));

-- CreateIndex
CREATE UNIQUE INDEX "chat_offers_acceptedBookingId_key" ON "chat_offers"("acceptedBookingId");

-- CreateIndex
CREATE INDEX "chat_offers_conversationId_status_idx" ON "chat_offers"("conversationId", "status");

-- CreateIndex
CREATE INDEX "chat_offers_bookingId_status_idx" ON "chat_offers"("bookingId", "status");

-- CreateIndex
CREATE INDEX "chat_offers_creatorId_idx" ON "chat_offers"("creatorId");

-- CreateIndex
CREATE INDEX "chat_offers_clientId_idx" ON "chat_offers"("clientId");

-- CreateIndex
CREATE INDEX "chat_offers_status_expiresAt_idx" ON "chat_offers"("status", "expiresAt");

-- AddForeignKey
ALTER TABLE "chat_offers" ADD CONSTRAINT "chat_offers_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_offers" ADD CONSTRAINT "chat_offers_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_offers" ADD CONSTRAINT "chat_offers_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "creator_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_offers" ADD CONSTRAINT "chat_offers_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_offers" ADD CONSTRAINT "chat_offers_sourceOfferId_fkey" FOREIGN KEY ("sourceOfferId") REFERENCES "offers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_offers" ADD CONSTRAINT "chat_offers_acceptedBookingId_fkey" FOREIGN KEY ("acceptedBookingId") REFERENCES "bookings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AlterTable: the chat offer a booking pays for.
ALTER TABLE "bookings" ADD COLUMN     "chatOfferId" TEXT;

-- CreateIndex
CREATE INDEX "bookings_chatOfferId_idx" ON "bookings"("chatOfferId");

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_chatOfferId_fkey" FOREIGN KEY ("chatOfferId") REFERENCES "chat_offers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Partial unique indexes (not expressible in the Prisma schema): one open offer per chat, one open payment per offer.
CREATE UNIQUE INDEX "chat_offers_one_open_per_conversation" ON "chat_offers"("conversationId") WHERE "status" = 'OPEN';
CREATE UNIQUE INDEX "chat_offers_one_open_per_booking" ON "chat_offers"("bookingId") WHERE "status" = 'OPEN';
CREATE UNIQUE INDEX "bookings_one_open_payment_per_chat_offer" ON "bookings"("chatOfferId") WHERE "status" = 'REQUESTED';

-- AlterTable: the card payment of a tip, so it can be checked with Stripe when a webhook is missed.
ALTER TABLE "reviews" ADD COLUMN     "tipPaymentIntentId" TEXT,
ADD COLUMN     "tipStartedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "reviews_tipStartedAt_idx" ON "reviews"("tipStartedAt");

-- Rules, so an admin can edit them right after deploy.
INSERT INTO "business_rules" ("key", "value", "note", "updatedAt")
VALUES
  ('MAX_OFFER_PRICE_CENTS', '50000'::jsonb, 'Highest price (cents) of a custom or chat offer', now()),
  ('CUSTOM_OFFERS_MAX_ACTIVE', '5'::jsonb, 'Custom offers a creator can have switched on at once', now()),
  ('REMOTE_SESSIONS_ENABLED', 'false'::jsonb, 'Video and phone chats can be booked. Keep off until in-app calls are live', now())
ON CONFLICT ("key") DO NOTHING;
