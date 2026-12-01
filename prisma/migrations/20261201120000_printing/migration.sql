-- DropIndex
DROP INDEX "CartItem_cartId_variantId_key";

-- AlterTable
ALTER TABLE "CartItem" ADD COLUMN     "printKey" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "printName" TEXT,
ADD COLUMN     "printNumber" INTEGER;

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "printName" TEXT,
ADD COLUMN     "printNumber" INTEGER;

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "printEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "printNameMax" INTEGER NOT NULL DEFAULT 12,
ADD COLUMN     "printNumberMax" INTEGER NOT NULL DEFAULT 99,
ADD COLUMN     "printPrice" INTEGER NOT NULL DEFAULT 0;

-- CreateIndex
CREATE UNIQUE INDEX "CartItem_cartId_variantId_printKey_key" ON "CartItem"("cartId", "variantId", "printKey");


-- Printing limits (R2-3, A-105); the API checks the same rules first.
ALTER TABLE "Product"
  ADD CONSTRAINT "Product_print_settings_valid" CHECK (
    "printPrice" >= 0 AND "printNameMax" BETWEEN 1 AND 20 AND "printNumberMax" BETWEEN 0 AND 99
  );
ALTER TABLE "CartItem"
  ADD CONSTRAINT "CartItem_print_valid" CHECK (
    ("printNumber" IS NULL OR "printNumber" BETWEEN 0 AND 99)
    AND (("printName" IS NULL AND "printNumber" IS NULL) = ("printKey" = ''))
  );
ALTER TABLE "OrderItem"
  ADD CONSTRAINT "OrderItem_print_valid" CHECK (
    ("printNumber" IS NULL OR "printNumber" BETWEEN 0 AND 99)
    AND (("printName" IS NULL AND "printNumber" IS NULL) = ("printText" IS NULL))
  );
