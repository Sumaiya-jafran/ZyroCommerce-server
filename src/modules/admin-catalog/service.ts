/**
 * Admin product management (FR-13). Products are never hard-deleted: they move between DRAFT,
 * PUBLISHED and ARCHIVED. Price changes are audited (build rule 7); stock changes go through the
 * inventory service so each one writes an InventoryMovement.
 */
import type { Actor } from '../../domain/actor.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { ProductStatus } from '../../generated/prisma/enums.js';
import { AppError } from '../../lib/errors.js';
import type { PrismaClient, Tx } from '../../lib/prisma.js';
import { slugify } from '../../lib/slug.js';
import { writeAudit } from '../audit/service.js';
import { DEFAULT_LOW_STOCK_THRESHOLD } from '../catalog/service.js';
import { adjustStock } from '../inventory/service.js';
import {
  checkPrintSettings,
  PRINT_NAME_DEFAULT_MAX,
  PRINT_NUMBER_MAX_LIMIT,
} from '../../domain/printing.js';
import { printSettingsOf } from '../orders/create.js';

export interface ProductFields {
  name: string;
  slug?: string | undefined;
  description: string;
  categoryId: string;
  leagueId?: string | null | undefined;
  teamId?: string | null | undefined;
  brandId?: string | null | undefined;
  sizeChartId?: string | null | undefined;
  originalPrice: number;
  salePrice?: number | null | undefined;
  printEnabled?: boolean | undefined;
  printPrice?: number | undefined;
  printNameMax?: number | undefined;
  printNumberMax?: number | undefined;
  seoTitle?: string | null | undefined;
  seoDescription?: string | null | undefined;
}

export interface VariantFields {
  size: string;
  colour: string;
  sku: string;
  price?: number | null | undefined;
  lowStockThreshold?: number | null | undefined;
}

const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);

export const catalogErrors = {
  slugTaken: () => new AppError(409, 'SLUG_TAKEN', 'Another product already uses this web address'),
  skuTaken: (sku: string) => new AppError(409, 'SKU_TAKEN', `SKU ${sku} is already used`, { sku }),
  saleAboveOriginal: () =>
    new AppError(
      422,
      'SALE_PRICE_TOO_HIGH',
      'The sale price cannot be higher than the original price',
    ),
  cannotPublish: (missing: string[]) =>
    new AppError(422, 'NOT_READY_TO_PUBLISH', `Add ${missing.join(' and ')} before publishing`, {
      missing,
    }),
  badReference: (field: string) =>
    new AppError(422, 'INVALID_REFERENCE', `The chosen ${field} does not exist`, { field }),
};

export const adminProductInclude = {
  category: { select: { id: true, name: true } },
  league: { select: { id: true, name: true } },
  team: { select: { id: true, name: true } },
  brand: { select: { id: true, name: true } },
  sizeChart: { select: { id: true, name: true } },
  images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }] },
  variants: { orderBy: [{ colour: 'asc' }, { createdAt: 'asc' }] },
} satisfies Prisma.ProductInclude;

export type AdminProduct = Prisma.ProductGetPayload<{ include: typeof adminProductInclude }>;

export function toAdminProduct(p: AdminProduct) {
  return {
    id: p.id,
    name: p.name,
    slug: p.slug,
    description: p.description,
    status: p.status,
    category: p.category,
    league: p.league,
    team: p.team,
    brand: p.brand,
    sizeChart: p.sizeChart,
    originalPrice: p.originalPrice,
    salePrice: p.salePrice,
    printEnabled: p.printEnabled,
    printPrice: p.printPrice,
    printNameMax: p.printNameMax,
    printNumberMax: p.printNumberMax,
    seoTitle: p.seoTitle,
    seoDescription: p.seoDescription,
    publishedAt: p.publishedAt?.toISOString() ?? null,
    archivedAt: p.archivedAt?.toISOString() ?? null,
    updatedAt: p.updatedAt.toISOString(),
    images: p.images.map((i) => ({
      id: i.id,
      url: i.url,
      altText: i.altText,
      sortOrder: i.sortOrder,
      isPrimary: i.isPrimary,
      width: i.width,
      height: i.height,
    })),
    variants: p.variants.map((v) => ({
      id: v.id,
      size: v.size,
      colour: v.colour,
      sku: v.sku,
      price: v.price,
      stockQty: v.stockQty,
      quarantineQty: v.quarantineQty,
      lowStockThreshold: v.lowStockThreshold,
      isLowStock: v.stockQty <= (v.lowStockThreshold ?? DEFAULT_LOW_STOCK_THRESHOLD),
      isActive: v.isActive,
    })),
  };
}

function isUnique(error: unknown, field: string): boolean {
  const e = error as { code?: string; meta?: unknown; message?: string };
  return e.code === 'P2002' && JSON.stringify(e.meta ?? e.message ?? '').includes(field);
}

/** Runs a write and turns unique-index clashes on slug or SKU into friendly 409s. */
async function friendly<T>(work: () => Promise<T>, sku?: string): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (isUnique(error, 'slug')) throw catalogErrors.slugTaken();
    if (isUnique(error, 'sku')) throw catalogErrors.skuTaken(sku ?? '');
    throw error;
  }
}

async function checkReferences(tx: Tx, fields: Partial<ProductFields>): Promise<void> {
  const checks: [string, string | null | undefined, (id: string) => Promise<unknown>][] = [
    ['category', fields.categoryId, (id) => tx.category.findUnique({ where: { id } })],
    ['league', fields.leagueId, (id) => tx.league.findUnique({ where: { id } })],
    ['team', fields.teamId, (id) => tx.team.findUnique({ where: { id } })],
    ['brand', fields.brandId, (id) => tx.brand.findUnique({ where: { id } })],
    ['size chart', fields.sizeChartId, (id) => tx.sizeChart.findUnique({ where: { id } })],
  ];
  for (const [label, id, find] of checks) {
    if (id && !(await find(id))) throw catalogErrors.badReference(label);
  }
}

const PRINT_FIELDS = ['printEnabled', 'printPrice', 'printNameMax', 'printNumberMax'] as const;

function printAudit(p: {
  printEnabled: boolean;
  printPrice: number;
  printNameMax: number;
  printNumberMax: number;
}) {
  return {
    printEnabled: p.printEnabled,
    printPrice: p.printPrice,
    printNameMax: p.printNameMax,
    printNumberMax: p.printNumberMax,
  };
}

/** Printing settings for a new product; anything left out takes the shop default (A-105). */
function printFieldsOf(fields: ProductFields) {
  const settings = {
    printEnabled: fields.printEnabled ?? false,
    printPrice: fields.printPrice ?? 0,
    printNameMax: fields.printNameMax ?? PRINT_NAME_DEFAULT_MAX,
    printNumberMax: fields.printNumberMax ?? PRINT_NUMBER_MAX_LIMIT,
  };
  checkPrintSettings(printSettingsOf(settings));
  return settings;
}

function checkPrices(originalPrice: number, salePrice: number | null | undefined): void {
  if (salePrice !== null && salePrice !== undefined && salePrice > originalPrice) {
    throw catalogErrors.saleAboveOriginal();
  }
}

async function uniqueSlug(tx: Tx, base: string, excludeId?: string): Promise<string> {
  const root = slugify(base) || 'product';
  for (let n = 1; n < 100; n += 1) {
    const candidate = n === 1 ? root : `${root}-${String(n)}`;
    const clash = await tx.product.findFirst({
      where: { slug: candidate, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { id: true },
    });
    if (!clash) return candidate;
  }
  throw catalogErrors.slugTaken();
}

export async function loadAdminProduct(db: PrismaClient | Tx, id: string) {
  const product = await db.product.findUnique({ where: { id }, include: adminProductInclude });
  if (!product) throw notFound('Product');
  return toAdminProduct(product);
}

export async function createProduct(
  prisma: PrismaClient,
  fields: ProductFields,
  actor: Actor,
  requestId?: string,
) {
  checkPrices(fields.originalPrice, fields.salePrice);
  return friendly(() =>
    prisma.$transaction(async (tx) => {
      await checkReferences(tx, fields);
      const slug = fields.slug ?? (await uniqueSlug(tx, fields.name));
      const product = await tx.product.create({
        data: {
          name: fields.name,
          slug,
          description: fields.description,
          categoryId: fields.categoryId,
          leagueId: fields.leagueId ?? null,
          teamId: fields.teamId ?? null,
          brandId: fields.brandId ?? null,
          sizeChartId: fields.sizeChartId ?? null,
          originalPrice: fields.originalPrice,
          salePrice: fields.salePrice ?? null,
          ...printFieldsOf(fields),
          seoTitle: fields.seoTitle ?? null,
          seoDescription: fields.seoDescription ?? null,
          status: 'DRAFT',
        },
      });
      await writeAudit(tx, {
        actor,
        action: 'product.create',
        entity: 'Product',
        entityId: product.id,
        after: {
          name: product.name,
          originalPrice: product.originalPrice,
          salePrice: product.salePrice,
          ...(product.printEnabled ? printAudit(product) : {}),
        },
        requestId: requestId ?? null,
      });
      return loadAdminProduct(tx, product.id);
    }),
  );
}

export async function updateProduct(
  prisma: PrismaClient,
  id: string,
  fields: Partial<ProductFields>,
  actor: Actor,
  requestId?: string,
) {
  return friendly(() =>
    prisma.$transaction(async (tx) => {
      const before = await tx.product.findUnique({ where: { id } });
      if (!before) throw notFound('Product');
      await checkReferences(tx, fields);
      const originalPrice = fields.originalPrice ?? before.originalPrice;
      const salePrice = fields.salePrice === undefined ? before.salePrice : fields.salePrice;
      checkPrices(originalPrice, salePrice);
      checkPrintSettings(
        printSettingsOf({
          printEnabled: fields.printEnabled ?? before.printEnabled,
          printPrice: fields.printPrice ?? before.printPrice,
          printNameMax: fields.printNameMax ?? before.printNameMax,
          printNumberMax: fields.printNumberMax ?? before.printNumberMax,
        }),
      );
      const data: Prisma.ProductUncheckedUpdateInput = {};
      for (const key of [
        'name',
        'slug',
        'description',
        'categoryId',
        'leagueId',
        'teamId',
        'brandId',
        'sizeChartId',
        'originalPrice',
        'salePrice',
        'printEnabled',
        'printPrice',
        'printNameMax',
        'printNumberMax',
        'seoTitle',
        'seoDescription',
      ] as const) {
        if (fields[key] !== undefined) (data as Record<string, unknown>)[key] = fields[key];
      }
      const after = await tx.product.update({ where: { id }, data });
      const priceChanged =
        after.originalPrice !== before.originalPrice || after.salePrice !== before.salePrice;
      if (priceChanged) {
        await writeAudit(tx, {
          actor,
          action: 'product.price.update',
          entity: 'Product',
          entityId: id,
          before: { originalPrice: before.originalPrice, salePrice: before.salePrice },
          after: { originalPrice: after.originalPrice, salePrice: after.salePrice },
          requestId: requestId ?? null,
        });
      }
      // Printing settings change what customers pay, so they are audited with before and after.
      if (PRINT_FIELDS.some((key) => after[key] !== before[key])) {
        await writeAudit(tx, {
          actor,
          action: 'product.print.update',
          entity: 'Product',
          entityId: id,
          before: printAudit(before),
          after: printAudit(after),
          requestId: requestId ?? null,
        });
      }
      const changed = Object.keys(data).filter(
        (k) =>
          k !== 'originalPrice' &&
          k !== 'salePrice' &&
          !(PRINT_FIELDS as readonly string[]).includes(k),
      );
      if (changed.length > 0) {
        await writeAudit(tx, {
          actor,
          action: 'product.update',
          entity: 'Product',
          entityId: id,
          after: { fields: changed },
          requestId: requestId ?? null,
        });
      }
      return loadAdminProduct(tx, id);
    }),
  );
}

/** Publish, unpublish (back to draft) or archive. Publishing needs an image and an active variant. */
export async function setProductStatus(
  prisma: PrismaClient,
  id: string,
  status: ProductStatus,
  actor: Actor,
  requestId?: string,
) {
  return prisma.$transaction(async (tx) => {
    const product = await tx.product.findUnique({
      where: { id },
      include: { _count: { select: { images: true } }, variants: { where: { isActive: true } } },
    });
    if (!product) throw notFound('Product');
    if (product.status === status) return loadAdminProduct(tx, id);
    if (status === 'PUBLISHED') {
      const missing: string[] = [];
      if (product._count.images === 0) missing.push('a photo');
      if (product.variants.length === 0) missing.push('an active size');
      if (missing.length > 0) throw catalogErrors.cannotPublish(missing);
    }
    const now = new Date();
    await tx.product.update({
      where: { id },
      data: {
        status,
        ...(status === 'PUBLISHED'
          ? { publishedAt: product.publishedAt ?? now, archivedAt: null }
          : {}),
        ...(status === 'ARCHIVED' ? { archivedAt: now } : {}),
        ...(status === 'DRAFT' ? { archivedAt: null } : {}),
      },
    });
    await writeAudit(tx, {
      actor,
      action: 'product.status.change',
      entity: 'Product',
      entityId: id,
      before: { status: product.status },
      after: { status },
      requestId: requestId ?? null,
    });
    return loadAdminProduct(tx, id);
  });
}

/**
 * Copies a product as a new draft: same details, images and sizes, with "-copy" SKUs and no
 * stock (stock is never copied, so counts stay true to the shelf).
 */
export async function duplicateProduct(
  prisma: PrismaClient,
  id: string,
  actor: Actor,
  requestId?: string,
) {
  return prisma.$transaction(async (tx) => {
    const source = await tx.product.findUnique({
      where: { id },
      include: { images: true, variants: true },
    });
    if (!source) throw notFound('Product');
    const name = `${source.name} (copy)`;
    const slug = await uniqueSlug(tx, `${source.slug}-copy`);
    const copy = await tx.product.create({
      data: {
        name,
        slug,
        description: source.description,
        categoryId: source.categoryId,
        leagueId: source.leagueId,
        teamId: source.teamId,
        brandId: source.brandId,
        sizeChartId: source.sizeChartId,
        originalPrice: source.originalPrice,
        salePrice: source.salePrice,
        printEnabled: source.printEnabled,
        printPrice: source.printPrice,
        printNameMax: source.printNameMax,
        printNumberMax: source.printNumberMax,
        seoTitle: source.seoTitle,
        seoDescription: source.seoDescription,
        status: 'DRAFT',
        images: {
          create: source.images.map((i) => ({
            url: i.url,
            altText: i.altText,
            sortOrder: i.sortOrder,
            isPrimary: i.isPrimary,
            width: i.width,
            height: i.height,
          })),
        },
      },
    });
    for (const v of source.variants) {
      let sku = `${v.sku}-COPY`;
      for (let n = 2; (await tx.productVariant.count({ where: { sku } })) > 0; n += 1) {
        sku = `${v.sku}-COPY${String(n)}`;
      }
      await tx.productVariant.create({
        data: {
          productId: copy.id,
          size: v.size,
          colour: v.colour,
          sku,
          price: v.price,
          lowStockThreshold: v.lowStockThreshold,
          isActive: v.isActive,
        },
      });
    }
    await writeAudit(tx, {
      actor,
      action: 'product.duplicate',
      entity: 'Product',
      entityId: copy.id,
      after: { sourceId: source.id },
      requestId: requestId ?? null,
    });
    return loadAdminProduct(tx, copy.id);
  });
}

export async function createVariant(
  prisma: PrismaClient,
  productId: string,
  fields: VariantFields & { initialStock?: number | undefined },
  actor: Actor,
  requestId?: string,
) {
  return friendly(
    () =>
      prisma.$transaction(async (tx) => {
        const product = await tx.product.findUnique({ where: { id: productId } });
        if (!product) throw notFound('Product');
        const variant = await tx.productVariant.create({
          data: {
            productId,
            size: fields.size,
            colour: fields.colour,
            sku: fields.sku,
            price: fields.price ?? null,
            lowStockThreshold: fields.lowStockThreshold ?? null,
          },
        });
        await writeAudit(tx, {
          actor,
          action: 'variant.create',
          entity: 'ProductVariant',
          entityId: variant.id,
          after: { sku: variant.sku, price: variant.price },
          requestId: requestId ?? null,
        });
        if (fields.initialStock && fields.initialStock > 0) {
          await adjustStock(tx, {
            variantId: variant.id,
            qty: fields.initialStock,
            reason: 'INITIAL_STOCK',
            note: 'Opening stock when the size was added',
            actor,
            ...(requestId ? { requestId } : {}),
          });
        }
        return loadAdminProduct(tx, productId);
      }),
    fields.sku,
  );
}

export async function updateVariant(
  prisma: PrismaClient,
  variantId: string,
  fields: Partial<VariantFields> & { isActive?: boolean | undefined },
  actor: Actor,
  requestId?: string,
) {
  return friendly(
    () =>
      prisma.$transaction(async (tx) => {
        const before = await tx.productVariant.findUnique({ where: { id: variantId } });
        if (!before) throw notFound('Size');
        const data: Prisma.ProductVariantUncheckedUpdateInput = {};
        for (const key of [
          'size',
          'colour',
          'sku',
          'price',
          'lowStockThreshold',
          'isActive',
        ] as const) {
          if (fields[key] !== undefined) (data as Record<string, unknown>)[key] = fields[key];
        }
        const after = await tx.productVariant.update({ where: { id: variantId }, data });
        if (after.price !== before.price) {
          await writeAudit(tx, {
            actor,
            action: 'variant.price.update',
            entity: 'ProductVariant',
            entityId: variantId,
            before: { price: before.price },
            after: { price: after.price },
            requestId: requestId ?? null,
          });
        }
        const changed = Object.keys(data).filter((k) => k !== 'price');
        if (changed.length > 0) {
          await writeAudit(tx, {
            actor,
            action: 'variant.update',
            entity: 'ProductVariant',
            entityId: variantId,
            after: { fields: changed, isActive: after.isActive },
            requestId: requestId ?? null,
          });
        }
        return loadAdminProduct(tx, before.productId);
      }),
    fields.sku,
  );
}
