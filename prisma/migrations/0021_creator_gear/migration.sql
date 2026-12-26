-- CreateEnum
CREATE TYPE "GearCamera" AS ENUM ('IPHONE', 'ANDROID', 'MIRRORLESS', 'DSLR', 'CINEMA');

-- AlterTable
ALTER TABLE "creator_profiles" ADD COLUMN     "gearCamera" "GearCamera",
ADD COLUMN     "gearModel" VARCHAR(80);
