import { Router } from 'express';
import { z } from 'zod';

import { defineRoute, type RouteRegistry } from '../../http/route.js';
import { AppError, Errors } from '../../lib/errors.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { access } from '../auth/gate.js';
import { ProductCardSchema } from '../catalog/routes.js';
import { productInclude, toProductCard } from '../catalog/service.js';

/** Most products one customer can keep saved (A-106). */
export const MAX_WISHLIST_ITEMS = 100;
/** A size that came back in stock shows "Back in stock" for this many days (A-106). */
export const BACK_IN_STOCK_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

const Availability = z.enum(['IN_STOCK', 'SOLD_OUT', 'UNAVAILABLE']);

const WishlistItemSchema = z.object({
  productId: z.uuid(),
  slug: z.string(),
  name: z.string(),
  savedAt: z.iso.datetime(),
  /**
   * IN_STOCK: at least one size can be bought. SOLD_OUT: every size is sold out.
   * UNAVAILABLE: the shop took the product off the store (draft or archived); it can only be removed.
   */
  availability: Availability,
  /**
   * Sizes that went from sold out to in stock after the product was saved, within the last
   * BACK_IN_STOCK_DAYS days, and can be bought now. Empty when nothing came back.
   */
  backInStockSizes: z.array(z.string()),
  /** The storefront card; null when the product is UNAVAILABLE. */
  product: ProductCardSchema.nullable(),
});

const WishlistSchema = z.object({
  items: z.array(WishlistItemSchema),
  max: z.number().int(),
});

const IdsSchema = z.object({ productIds: z.array(z.uuid()) });

type WishlistItem = z.infer<typeof WishlistItemSchema>;

/**
 * Sizes of the saved products that came back in stock since they were saved: a sellable stock
 * movement that took the size from 0 to above 0 (restock, return restocked, released reservation,
 * adjustment), recent, on a size that is active and in stock now. Computed from the append-only
 * inventory log, so nothing has to be stored or updated when stock changes.
 */
async function backInStockSizes(
  prisma: PrismaClient,
  userId: string,
  since: Date,
): Promise<Map<string, string[]>> {
  const rows = await prisma.$queryRaw<{ productId: string; size: string }[]>`
    SELECT DISTINCT v."productId", v."size"
    FROM "WishlistItem" w
    JOIN "ProductVariant" v ON v."productId" = w."productId"
    JOIN "InventoryMovement" m ON m."variantId" = v."id"
    WHERE w."userId" = ${userId}::uuid
      AND v."isActive" AND v."stockQty" > 0
      AND m."bucket" = 'SELLABLE'
      AND m."qtyChange" > 0
      AND m."qtyAfter" = m."qtyChange"
      AND m."createdAt" > w."createdAt"
      AND m."createdAt" >= ${since}`;
  const out = new Map<string, string[]>();
  for (const row of rows) out.set(row.productId, [...(out.get(row.productId) ?? []), row.size]);
  return out;
}

export async function getWishlist(
  prisma: PrismaClient,
  userId: string,
  now: Date,
): Promise<{ items: WishlistItem[]; max: number }> {
  const [rows, restocked] = await Promise.all([
    prisma.wishlistItem.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: { product: { include: productInclude(now) } },
    }),
    backInStockSizes(prisma, userId, new Date(now.getTime() - BACK_IN_STOCK_DAYS * DAY_MS)),
  ]);
  const items = rows.map((row): WishlistItem => {
    const base = {
      productId: row.productId,
      slug: row.product.slug,
      name: row.product.name,
      savedAt: row.createdAt.toISOString(),
    };
    if (row.product.status !== 'PUBLISHED') {
      return { ...base, availability: 'UNAVAILABLE', backInStockSizes: [], product: null };
    }
    const card = toProductCard(row.product);
    const back = new Set(restocked.get(row.productId) ?? []);
    return {
      ...base,
      availability: card.inStock ? 'IN_STOCK' : 'SOLD_OUT',
      // In the card's size order.
      backInStockSizes: card.sizes
        .filter((s) => back.has(s.size) && s.stock !== 'OUT_OF_STOCK')
        .map((s) => s.size),
      product: card,
    };
  });
  return { items, max: MAX_WISHLIST_ITEMS };
}

async function savedIds(prisma: PrismaClient, userId: string) {
  const rows = await prisma.wishlistItem.findMany({
    where: { userId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { productId: true },
  });
  return { productIds: rows.map((r) => r.productId) };
}

/** The signed-in customer's wishlist (R2-4, FR-R2-14 to 16). */
export function wishlistRouter(
  registry: RouteRegistry,
  prisma: PrismaClient,
  now: () => Date,
): Router {
  const router = Router();
  const mount = '/account';
  const ProductParams = z.object({ productId: z.uuid() });

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/wishlist',
      access: access.customer,
      summary:
        'The signed-in customer’s saved products, newest first, with stock and back-in-stock sizes.',
      tags: ['account'],
      response: WishlistSchema,
    },
    async (_input, { res, auth }) => {
      res.setHeader('Cache-Control', 'no-store');
      return getWishlist(prisma, auth.user.id, now());
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/wishlist/ids',
      access: access.customer,
      summary: 'Ids of the products the signed-in customer saved, to mark the heart buttons.',
      tags: ['account'],
      response: IdsSchema,
    },
    async (_input, { res, auth }) => {
      res.setHeader('Cache-Control', 'no-store');
      return savedIds(prisma, auth.user.id);
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'put',
      path: '/wishlist/:productId',
      access: access.customer,
      summary: `Saves a published product (at most ${String(MAX_WISHLIST_ITEMS)}). Saving it again changes nothing.`,
      tags: ['account'],
      params: ProductParams,
      response: IdsSchema,
    },
    async ({ params }, { auth }) => {
      const userId = auth.user.id;
      const product = await prisma.product.findFirst({
        where: { id: params.productId, status: 'PUBLISHED' },
        select: { id: true },
      });
      if (!product) throw Errors.notFound('Product not found');
      await prisma.$transaction(async (tx) => {
        // Serialises one customer's saves so the limit holds for simultaneous requests.
        await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId}::uuid FOR UPDATE`;
        const existing = await tx.wishlistItem.findUnique({
          where: { userId_productId: { userId, productId: product.id } },
          select: { id: true },
        });
        if (existing) return;
        const count = await tx.wishlistItem.count({ where: { userId } });
        if (count >= MAX_WISHLIST_ITEMS) {
          throw new AppError(
            422,
            'WISHLIST_FULL',
            `You can save up to ${String(MAX_WISHLIST_ITEMS)} products. Remove one to save another.`,
          );
        }
        await tx.wishlistItem.create({ data: { userId, productId: product.id } });
      });
      return savedIds(prisma, userId);
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'delete',
      path: '/wishlist/:productId',
      access: access.customer,
      summary:
        'Removes a product from the wishlist. Removing one that is not saved changes nothing.',
      tags: ['account'],
      params: ProductParams,
      response: IdsSchema,
    },
    async ({ params }, { auth }) => {
      await prisma.wishlistItem.deleteMany({
        where: { userId: auth.user.id, productId: params.productId },
      });
      return savedIds(prisma, auth.user.id);
    },
  );

  return router;
}
