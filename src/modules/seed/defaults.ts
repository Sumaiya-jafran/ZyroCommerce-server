import type { PrismaClient } from '../../lib/prisma.js';
import { DHAKA_DISTRICT_ID } from './locations.js';

/**
 * Starting delivery fees (decisions.md A-40), in paisa. Based on eCourier's published merchant
 * rate card for parcels up to 1 kg (80 Taka inside Dhaka, 130 Taka outside Dhaka metro), read on
 * 2026-11-29. The shop owner changes them in Admin > Settings > Delivery.
 */
export const DEFAULT_DELIVERY_FEES = {
  insideDhaka: 8_000,
  elsewhere: 13_000,
} as const;

/** Creates the delivery fee table only when it is empty, so a rerun never overwrites the owner's fees. */
export async function seedDeliveryDefaults(prisma: PrismaClient): Promise<boolean> {
  const existing = await prisma.deliveryRule.count();
  if (existing > 0) return false;
  await prisma.deliveryRule.createMany({
    data: [
      { districtId: null, minOrderValue: 0, fee: DEFAULT_DELIVERY_FEES.elsewhere },
      { districtId: DHAKA_DISTRICT_ID, minOrderValue: 0, fee: DEFAULT_DELIVERY_FEES.insideDhaka },
    ],
  });
  return true;
}
