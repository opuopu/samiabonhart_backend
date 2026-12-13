-- CreateEnum
CREATE TYPE "ModerationSource" AS ENUM ('UPLOAD', 'AI');

-- CreateEnum
CREATE TYPE "AiFlagCategory" AS ENUM ('NUDITY', 'VIOLENCE', 'HATE', 'CONTACT_INFO', 'SCAM', 'SPAM', 'OTHER');

-- CreateEnum
CREATE TYPE "AiFlagSeverity" AS ENUM ('HIGH', 'MEDIUM', 'LOW');

-- CreateEnum
CREATE TYPE "AiFlagStatus" AS ENUM ('OPEN', 'DISMISSED', 'ACTIONED');

-- AlterTable
ALTER TABLE "moderation_items" ADD COLUMN     "aiCategory" "AiFlagCategory",
ADD COLUMN     "aiCheckedAt" TIMESTAMP(3),
ADD COLUMN     "aiReason" TEXT,
ADD COLUMN     "aiSeverity" "AiFlagSeverity",
ADD COLUMN     "aiStatus" "AiFlagStatus",
ADD COLUMN     "messageId" TEXT,
ADD COLUMN     "source" "ModerationSource" NOT NULL DEFAULT 'UPLOAD',
ALTER COLUMN "storageKey" DROP NOT NULL;

-- CreateTable
CREATE TABLE "message_translations" (
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "targetLang" TEXT NOT NULL,
    "sourceLang" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "message_translations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "message_translations_messageId_targetLang_key" ON "message_translations"("messageId", "targetLang");

-- CreateIndex
CREATE UNIQUE INDEX "moderation_items_messageId_key" ON "moderation_items"("messageId");

-- CreateIndex
CREATE INDEX "moderation_items_source_aiStatus_createdAt_idx" ON "moderation_items"("source", "aiStatus", "createdAt");

-- AddForeignKey
ALTER TABLE "message_translations" ADD CONSTRAINT "message_translations_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "moderation_items" ADD CONSTRAINT "moderation_items_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
