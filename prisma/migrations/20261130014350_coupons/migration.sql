-- CreateEnum
CREATE TYPE "CouponType" AS ENUM ('PERCENT', 'FIXED');

-- CreateEnum
CREATE TYPE "CouponStatus" AS ENUM ('ACTIVE', 'DISABLED');

-- AlterTable
ALTER TABLE "Cart" ADD COLUMN     "couponCode" TEXT;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "couponCode" TEXT,
ADD COLUMN     "couponDiscount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "couponId" UUID;

-- CreateTable
CREATE TABLE "Coupon" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "description" TEXT,
    "type" "CouponType" NOT NULL,
    "status" "CouponStatus" NOT NULL DEFAULT 'ACTIVE',
    "percentOff" INTEGER,
    "amountOff" INTEGER,
    "maxDiscount" INTEGER,
    "minOrder" INTEGER NOT NULL DEFAULT 0,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3),
    "usageLimit" INTEGER,
    "perCustomerLimit" INTEGER DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Coupon_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CouponUsage" (
    "id" UUID NOT NULL,
    "couponId" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "userId" UUID,
    "customerPhone" TEXT NOT NULL,
    "discount" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CouponUsage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Coupon_code_key" ON "Coupon"("code");

-- CreateIndex
CREATE UNIQUE INDEX "CouponUsage_orderId_key" ON "CouponUsage"("orderId");

-- CreateIndex
CREATE INDEX "CouponUsage_couponId_customerPhone_idx" ON "CouponUsage"("couponId", "customerPhone");

-- CreateIndex
CREATE INDEX "CouponUsage_couponId_userId_idx" ON "CouponUsage"("couponId", "userId");

-- AddForeignKey
ALTER TABLE "CouponUsage" ADD CONSTRAINT "CouponUsage_couponId_fkey" FOREIGN KEY ("couponId") REFERENCES "Coupon"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CouponUsage" ADD CONSTRAINT "CouponUsage_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Coupon numbers in range for their type (A-102). Codes are stored in capitals.
ALTER TABLE "Coupon" ADD CONSTRAINT "Coupon_code_check" CHECK ("code" ~ '^[A-Z0-9][A-Z0-9-]{2,29}$');
ALTER TABLE "Coupon" ADD CONSTRAINT "Coupon_rule_check" CHECK (
  ("type" = 'PERCENT' AND "percentOff" BETWEEN 1 AND 90 AND "amountOff" IS NULL
     AND ("maxDiscount" IS NULL OR "maxDiscount" > 0))
  OR ("type" = 'FIXED' AND "amountOff" > 0 AND "percentOff" IS NULL AND "maxDiscount" IS NULL)
);
ALTER TABLE "Coupon" ADD CONSTRAINT "Coupon_limits_check" CHECK (
  "minOrder" >= 0
  AND ("usageLimit" IS NULL OR "usageLimit" > 0)
  AND ("perCustomerLimit" IS NULL OR "perCustomerLimit" > 0)
  AND ("endsAt" IS NULL OR "endsAt" > "startsAt")
);
ALTER TABLE "Order" ADD CONSTRAINT "Order_coupon_check" CHECK (
  "couponDiscount" >= 0 AND "couponDiscount" <= "discountTotal"
  AND (("couponCode" IS NULL AND "couponDiscount" = 0) OR "couponCode" IS NOT NULL)
);
ALTER TABLE "CouponUsage" ADD CONSTRAINT "CouponUsage_discount_check" CHECK ("discount" >= 0);
