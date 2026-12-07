-- ADR-0007: client bio, inspiration items, city coordinates

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "bio" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "cities" ADD COLUMN     "lat" DOUBLE PRECISION,
ADD COLUMN     "lng" DOUBLE PRECISION;

-- CreateTable
CREATE TABLE "inspiration_items" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "mediaUrl" TEXT NOT NULL,
    "caption" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inspiration_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "inspiration_items_userId_idx" ON "inspiration_items"("userId");

-- AddForeignKey
ALTER TABLE "inspiration_items" ADD CONSTRAINT "inspiration_items_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
