-- Previews the server makes of delivered photos: where the file goes, and when to try again.
ALTER TABLE "deliveries" ADD COLUMN "previewKey" TEXT;
ALTER TABLE "deliveries" ADD COLUMN "previewAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "deliveries" ADD COLUMN "previewRetryAt" TIMESTAMP(3);
