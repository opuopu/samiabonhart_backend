-- Photos and PDF files sent in a chat, with a help ticket or with a report.
CREATE TYPE "AttachmentKind" AS ENUM ('image', 'pdf');
CREATE TYPE "AttachmentStatus" AS ENUM ('READY', 'CHECKING', 'REMOVED');

CREATE TABLE "attachments" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "messageId" TEXT,
    "supportMessageId" TEXT,
    "reportId" TEXT,
    "kind" "AttachmentKind" NOT NULL,
    "status" "AttachmentStatus" NOT NULL,
    "name" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "position" INTEGER NOT NULL DEFAULT 0,
    "sourceKey" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "scanTries" INTEGER NOT NULL DEFAULT 0,
    "scanNextAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attachments_pkey" PRIMARY KEY ("id"),
    -- A file belongs to exactly one place.
    CONSTRAINT "attachments_one_place" CHECK (num_nonnulls("messageId", "supportMessageId", "reportId") = 1)
);

-- One upload can be used once.
CREATE UNIQUE INDEX "attachments_sourceKey_key" ON "attachments"("sourceKey");
CREATE UNIQUE INDEX "attachments_storageKey_key" ON "attachments"("storageKey");
CREATE INDEX "attachments_ownerId_idx" ON "attachments"("ownerId");
CREATE INDEX "attachments_messageId_idx" ON "attachments"("messageId");
CREATE INDEX "attachments_supportMessageId_idx" ON "attachments"("supportMessageId");
CREATE INDEX "attachments_reportId_idx" ON "attachments"("reportId");
CREATE INDEX "attachments_status_scanNextAt_idx" ON "attachments"("status", "scanNextAt");

ALTER TABLE "attachments" ADD CONSTRAINT "attachments_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_supportMessageId_fkey" FOREIGN KEY ("supportMessageId") REFERENCES "support_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_reportId_fkey" FOREIGN KEY ("reportId") REFERENCES "reports"("id") ON DELETE CASCADE ON UPDATE CASCADE;
