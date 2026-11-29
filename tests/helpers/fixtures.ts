import { prisma } from './db.js';

let counter = 0;
const next = () => (counter += 1);

export async function createVariant(
  options: { stockQty?: number; isActive?: boolean; price?: number | null } = {},
) {
  const n = next();
  const category = await prisma.category.create({
    data: { name: `Jerseys ${n}`, slug: `jerseys-${n}` },
  });
  const product = await prisma.product.create({
    data: {
      name: `Argentina Home ${n}`,
      slug: `argentina-home-${n}`,
      description: 'Test jersey',
      categoryId: category.id,
      status: 'PUBLISHED',
      originalPrice: 150000,
    },
  });
  return prisma.productVariant.create({
    data: {
      productId: product.id,
      size: 'M',
      colour: 'Blue',
      sku: `ARG-H-M-BLU-${n}`,
      stockQty: options.stockQty ?? 10,
      isActive: options.isActive ?? true,
      price: options.price ?? null,
    },
  });
}

export async function createStaffUser() {
  const n = next();
  return prisma.user.create({
    data: { name: `Staff ${n}`, email: `staff${n}@example.test`, role: 'STAFF' },
  });
}

export async function createOrder(options: { needsPhoneConfirm?: boolean } = {}) {
  const n = next();
  const customer = await prisma.customer.create({
    data: { phone: `+88017${String(10000000 + n).slice(-8)}`, name: `Customer ${n}` },
  });
  return prisma.order.create({
    data: {
      orderNumber: `ZC-TEST${String(n).padStart(4, '0')}`,
      lookupTokenHash: `hash-${n}`,
      customerId: customer.id,
      customerName: customer.name,
      customerPhone: customer.phone,
      division: 'Dhaka',
      district: 'Dhaka',
      upazila: 'Dhanmondi',
      addressLine: 'House 1, Road 2',
      subtotal: 150000,
      deliveryFee: 6000,
      discountTotal: 0,
      total: 156000,
      needsPhoneConfirm: options.needsPhoneConfirm ?? false,
    },
  });
}
