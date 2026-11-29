import { randomUUID } from 'node:crypto';

import { seedDeliveryDefaults } from '../../src/modules/seed/defaults.js';
import type { Browser } from './auth-app.js';
import { prisma } from './db.js';

/** Ids used by the checkout tests: Dhaka (district 47) and one district elsewhere. */
export const LOCATIONS = {
  dhakaUpazila: 10001,
  dhakaDistrict: 47,
  otherUpazila: 500,
  otherDistrict: 8,
} as const;

/** A tiny slice of the Bangladesh location table plus the default delivery fees (80 / 130 Taka). */
export async function seedShop(): Promise<void> {
  await prisma.division.createMany({
    data: [
      { id: 3, name: 'Dhaka' },
      { id: 1, name: 'Chattogram' },
    ],
  });
  await prisma.district.createMany({
    data: [
      { id: LOCATIONS.dhakaDistrict, name: 'Dhaka', divisionId: 3 },
      { id: LOCATIONS.otherDistrict, name: 'Cumilla', divisionId: 1 },
    ],
  });
  await prisma.upazila.createMany({
    data: [
      {
        id: LOCATIONS.dhakaUpazila,
        name: 'Dhaka North City Corporation',
        districtId: LOCATIONS.dhakaDistrict,
        isCityCorporation: true,
      },
      { id: LOCATIONS.otherUpazila, name: 'Laksam', districtId: LOCATIONS.otherDistrict },
    ],
  });
  await seedDeliveryDefaults(prisma);
}

let counter = 0;

/** A published product with one variant. Price 1,500 Taka unless given. */
export async function createJersey(options: { stockQty?: number; price?: number } = {}) {
  counter += 1;
  const category = await prisma.category.create({
    data: { name: `Club ${String(counter)}`, slug: `club-${String(counter)}` },
  });
  const product = await prisma.product.create({
    data: {
      name: `Test Jersey ${String(counter)}`,
      slug: `test-jersey-${String(counter)}`,
      description: 'A test jersey',
      categoryId: category.id,
      status: 'PUBLISHED',
      originalPrice: options.price ?? 150_000,
    },
  });
  return prisma.productVariant.create({
    data: {
      productId: product.id,
      size: 'M',
      colour: 'Blue',
      sku: `TEST-${String(counter)}-M`,
      stockQty: options.stockQty ?? 10,
    },
  });
}

export function checkoutBody(overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: randomUUID(),
    name: 'Rahim Uddin',
    phone: '01712-345678',
    email: 'rahim@example.test',
    upazilaId: LOCATIONS.dhakaUpazila,
    addressLine: 'House 12, Road 5, Block C',
    deliveryInstructions: 'Call before coming',
    expectedTotal: 158_000,
    ...overrides,
  };
}

export function addToCart(b: Browser, variantId: string, qty = 1) {
  return b.post('/cart/items', { variantId, qty });
}
