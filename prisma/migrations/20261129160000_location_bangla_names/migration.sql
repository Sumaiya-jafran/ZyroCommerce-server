-- AlterTable
ALTER TABLE "District" ADD COLUMN     "bnName" TEXT;

-- AlterTable
ALTER TABLE "Division" ADD COLUMN     "bnName" TEXT;

-- AlterTable
ALTER TABLE "Upazila" ADD COLUMN     "bnName" TEXT,
ADD COLUMN     "isCityCorporation" BOOLEAN NOT NULL DEFAULT false;

