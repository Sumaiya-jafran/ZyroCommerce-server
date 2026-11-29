-- AlterTable
ALTER TABLE "Shipment" ADD COLUMN     "carrierName" TEXT;

-- CreateIndex
CREATE INDEX "Shipment_orderId_idx" ON "Shipment"("orderId");
