-- CreateEnum
CREATE TYPE "OfferType" AS ENUM ('PERCENT_OFF', 'BOGO', 'BUNDLE');

-- CreateEnum
CREATE TYPE "OfferStatus" AS ENUM ('DRAFT', 'ACTIVE', 'ARCHIVED');

-- AlterEnum
ALTER TYPE "Permission" ADD VALUE 'OFFERS_MANAGE';

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "offerId" UUID,
ADD COLUMN     "offerTitle" TEXT;

-- CreateTable
CREATE TABLE "Offer" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "type" "OfferType" NOT NULL,
    "status" "OfferStatus" NOT NULL DEFAULT 'DRAFT',
    "percentOff" INTEGER,
    "buyQty" INTEGER,
    "getQty" INTEGER,
    "getPercentOff" INTEGER,
    "bundleSize" INTEGER,
    "bundlePrice" INTEGER,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "bannerUrl" TEXT,
    "bannerAlt" TEXT,
    "bannerWidth" INTEGER,
    "bannerHeight" INTEGER,
    "showInAnnouncementBar" BOOLEAN NOT NULL DEFAULT true,
    "showOnHomepage" BOOLEAN NOT NULL DEFAULT true,
    "announcementText" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Offer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OfferProduct" (
    "offerId" UUID NOT NULL,
    "productId" UUID NOT NULL,

    CONSTRAINT "OfferProduct_pkey" PRIMARY KEY ("offerId","productId")
);

-- CreateIndex
CREATE UNIQUE INDEX "Offer_slug_key" ON "Offer"("slug");

-- CreateIndex
CREATE INDEX "Offer_status_endsAt_idx" ON "Offer"("status", "endsAt");

-- CreateIndex
CREATE INDEX "OfferProduct_productId_idx" ON "OfferProduct"("productId");

-- AddForeignKey
ALTER TABLE "OfferProduct" ADD CONSTRAINT "OfferProduct_offerId_fkey" FOREIGN KEY ("offerId") REFERENCES "Offer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OfferProduct" ADD CONSTRAINT "OfferProduct_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Each offer type carries exactly its own numbers, in range (A-97).
ALTER TABLE "Offer" ADD CONSTRAINT "Offer_window_check" CHECK ("endsAt" > "startsAt");
ALTER TABLE "Offer" ADD CONSTRAINT "Offer_rule_check" CHECK (
  ("type" = 'PERCENT_OFF' AND "percentOff" BETWEEN 1 AND 90
     AND "buyQty" IS NULL AND "getQty" IS NULL AND "getPercentOff" IS NULL
     AND "bundleSize" IS NULL AND "bundlePrice" IS NULL)
  OR ("type" = 'BOGO' AND "buyQty" BETWEEN 1 AND 5 AND "getQty" BETWEEN 1 AND 5
     AND "getPercentOff" BETWEEN 1 AND 100
     AND "percentOff" IS NULL AND "bundleSize" IS NULL AND "bundlePrice" IS NULL)
  OR ("type" = 'BUNDLE' AND "bundleSize" IN (2, 3) AND "bundlePrice" > 0
     AND "percentOff" IS NULL AND "buyQty" IS NULL AND "getQty" IS NULL AND "getPercentOff" IS NULL)
);
ALTER TABLE "Offer" ADD CONSTRAINT "Offer_banner_check" CHECK (
  ("bannerUrl" IS NULL AND "bannerAlt" IS NULL AND "bannerWidth" IS NULL AND "bannerHeight" IS NULL)
  OR ("bannerUrl" IS NOT NULL AND "bannerAlt" IS NOT NULL AND "bannerWidth" > 0 AND "bannerHeight" > 0)
);
