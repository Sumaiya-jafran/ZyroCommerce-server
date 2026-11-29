import type { Prisma } from '../../generated/prisma/client.js';
import type { ProductStatus } from '../../generated/prisma/enums.js';
import { csvRow } from '../../lib/csv.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { DEFAULT_LOW_STOCK_THRESHOLD } from '../catalog/service.js';

export async function listAdminProducts(
  prisma: PrismaClient,
  query: {
    q?: string | undefined;
    status?: ProductStatus | undefined;
    page: number;
    pageSize: number;
  },
) {
  const q = query.q?.trim();
  const where: Prisma.ProductWhereInput = {
    ...(query.status ? { status: query.status } : {}),
    ...(q
      ? {
          OR: [
            { name: { contains: q, mode: 'insensitive' } },
            { slug: { contains: q.toLowerCase() } },
            { variants: { some: { sku: { contains: q, mode: 'insensitive' } } } },
          ],
        }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.product.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
      include: {
        category: { select: { name: true } },
        images: { where: { isPrimary: true }, take: 1 },
        variants: { select: { stockQty: true, isActive: true, lowStockThreshold: true } },
      },
    }),
    prisma.product.count({ where }),
  ]);
  return {
    items: rows.map((p) => {
      const active = p.variants.filter((v) => v.isActive);
      return {
        id: p.id,
        name: p.name,
        slug: p.slug,
        status: p.status,
        category: p.category.name,
        originalPrice: p.originalPrice,
        salePrice: p.salePrice,
        variantCount: active.length,
        stockTotal: active.reduce((sum, v) => sum + v.stockQty, 0),
        lowStockCount: active.filter(
          (v) => v.stockQty <= (v.lowStockThreshold ?? DEFAULT_LOW_STOCK_THRESHOLD),
        ).length,
        imageUrl: p.images[0]?.url ?? null,
        updatedAt: p.updatedAt.toISOString(),
      };
    }),
    total,
    page: query.page,
    pageSize: query.pageSize,
  };
}

const taka = (paisa: number | null) => (paisa === null ? '' : (paisa / 100).toFixed(2));

/** FR-13 CSV export: one row per size, every product including drafts and archived ones. */
export async function productsCsv(prisma: PrismaClient): Promise<string> {
  const products = await prisma.product.findMany({
    orderBy: { name: 'asc' },
    include: {
      category: true,
      league: true,
      team: true,
      brand: true,
      variants: { orderBy: [{ colour: 'asc' }, { size: 'asc' }] },
    },
  });
  const header = [
    'product_name',
    'slug',
    'status',
    'category',
    'league',
    'team',
    'brand',
    'original_price_bdt',
    'sale_price_bdt',
    'sku',
    'size',
    'colour',
    'variant_price_bdt',
    'stock',
    'returned_awaiting_check',
    'variant_active',
  ];
  const lines = [csvRow(header)];
  for (const p of products) {
    const base = [
      p.name,
      p.slug,
      p.status,
      p.category.name,
      p.league?.name ?? '',
      p.team?.name ?? '',
      p.brand?.name ?? '',
      taka(p.originalPrice),
      taka(p.salePrice),
    ];
    if (p.variants.length === 0) lines.push(csvRow([...base, '', '', '', '', '', '', '']));
    for (const v of p.variants) {
      lines.push(
        csvRow([
          ...base,
          v.sku,
          v.size,
          v.colour,
          taka(v.price),
          v.stockQty,
          v.quarantineQty,
          v.isActive,
        ]),
      );
    }
  }
  // Excel opens UTF-8 CSV correctly (Bangla names too) only with a byte order mark.
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export async function listMovements(prisma: PrismaClient, variantId: string, page: number) {
  const pageSize = 50;
  const [rows, total] = await Promise.all([
    prisma.inventoryMovement.findMany({
      where: { variantId },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.inventoryMovement.count({ where: { variantId } }),
  ]);
  const actorIds = [
    ...new Set(rows.map((r) => r.actorId).filter((id): id is string => id !== null)),
  ];
  const actors = await prisma.user.findMany({
    where: { id: { in: actorIds } },
    select: { id: true, name: true },
  });
  const names = new Map(actors.map((a) => [a.id, a.name]));
  const orderIds = [
    ...new Set(rows.map((r) => r.orderId).filter((id): id is string => id !== null)),
  ];
  const orders = await prisma.order.findMany({
    where: { id: { in: orderIds } },
    select: { id: true, orderNumber: true },
  });
  const numbers = new Map(orders.map((o) => [o.id, o.orderNumber]));
  return {
    items: rows.map((r) => ({
      id: r.id,
      at: r.createdAt.toISOString(),
      bucket: r.bucket,
      qtyChange: r.qtyChange,
      qtyAfter: r.qtyAfter,
      reason: r.reason,
      note: r.note,
      actor: r.actorId ? (names.get(r.actorId) ?? 'Staff') : r.orderId ? 'Shopper' : 'System',
      orderNumber: r.orderId ? (numbers.get(r.orderId) ?? null) : null,
    })),
    total,
    page,
    pageSize,
  };
}

/** Sizes at or below their low-stock threshold, and returned units waiting for inspection. */
export async function stockAttention(prisma: PrismaClient) {
  const ids = await prisma.$queryRaw<{ id: string }[]>`
    SELECT v."id" FROM "ProductVariant" v JOIN "Product" p ON p."id" = v."productId"
     WHERE v."isActive" AND p."status" <> 'ARCHIVED'
       AND (v."stockQty" <= COALESCE(v."lowStockThreshold", ${DEFAULT_LOW_STOCK_THRESHOLD})
            OR v."quarantineQty" > 0)
     LIMIT 500`;
  const variants = await prisma.productVariant.findMany({
    where: { id: { in: ids.map((r) => r.id) } },
    include: { product: { select: { id: true, name: true, status: true } } },
    orderBy: { stockQty: 'asc' },
  });
  const toRow = (v: (typeof variants)[number]) => ({
    variantId: v.id,
    productId: v.product.id,
    productName: v.product.name,
    productStatus: v.product.status,
    sku: v.sku,
    size: v.size,
    colour: v.colour,
    stockQty: v.stockQty,
    quarantineQty: v.quarantineQty,
    threshold: v.lowStockThreshold ?? DEFAULT_LOW_STOCK_THRESHOLD,
  });
  return {
    lowStock: variants
      .filter((v) => v.stockQty <= (v.lowStockThreshold ?? DEFAULT_LOW_STOCK_THRESHOLD))
      .map(toRow),
    awaitingInspection: variants.filter((v) => v.quarantineQty > 0).map(toRow),
  };
}
