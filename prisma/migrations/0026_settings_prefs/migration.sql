-- Settings: map visibility, distance units and language on the user. Additive only.

-- CreateEnum
CREATE TYPE "MapVisibility" AS ENUM ('EVERYONE', 'BOOKED', 'NOBODY');

-- CreateEnum
CREATE TYPE "DistanceUnit" AS ENUM ('MI', 'KM');

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "mapVisibility" "MapVisibility" NOT NULL DEFAULT 'EVERYONE',
ADD COLUMN     "distanceUnit" "DistanceUnit" NOT NULL DEFAULT 'MI',
ADD COLUMN     "language" TEXT NOT NULL DEFAULT 'en';
