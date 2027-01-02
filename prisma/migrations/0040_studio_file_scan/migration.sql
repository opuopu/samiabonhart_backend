-- Studio files are virus scanned before use, and a stopped upload can go on.

-- Size and type are checked, the virus scan is not done yet. Only READY files can be used.
ALTER TYPE "StudioFileStatus" ADD VALUE 'SCANNING' BEFORE 'READY';

ALTER TABLE "studio_files"
    ADD COLUMN "uploadId" TEXT,
    ADD COLUMN "scannedAt" TIMESTAMP(3),
    ADD COLUMN "scanNextAt" TIMESTAMP(3),
    ADD COLUMN "scanTries" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "rescan" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "studio_files_status_scanNextAt_idx" ON "studio_files"("status", "scanNextAt");
