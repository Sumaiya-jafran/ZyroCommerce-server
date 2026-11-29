/**
 * Admin offers (Release 2, A-97, A-98): staff with "Manage offers and coupons" create offers with
 * a banner, products, a type (percent off, buy X get Y, bundle) and a start and end time. Every
 * change is audited, because offers change what customers pay (build rule 7).
 *
 * A product can be in only one published offer at a time: publishing or saving a published offer
 * whose window overlaps another published offer on the same product is refused, so the price a
 * shopper sees never depends on which offer happens to win.
 */
import { randomUUID } from 'node:crypto';

import type { Actor } from '../../domain/actor.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { OfferStatus, OfferType } from '../../generated/prisma/enums.js';
import { AppError } from '../../lib/errors.js';
import type { PrismaClient, Tx } from '../../lib/prisma.js';
import { slugify } from '../../lib/slug.js';
import { writeAudit } from '../audit/service.js';
import { processProductImage } from '../media/images.js';
import type { ImageStorage } from '../media/storage.js';

/** Serialises offer saves so two staff cannot publish clashing offers at the same moment. */
const OFFER_LOCK_KEY = 7_311_042;
export const MAX_OFFER_PRODUCTS = 100;

export interface OfferFields {
  title: string;
  slug?: string | undefined;
  description?: string | null | undefined;
  type: OfferType;
  percentOff?: number | null | undefined;
  buyQty?: number | null | undefined;
  getQty?: number | null | undefined;
  getPercentOff?: number | null | undefined;
  bundleSize?: number | null | undefined;
  bundlePrice?: number | null | undefined;
  startsAt: Date;
  endsAt: Date;
  showInAnnouncementBar: boolean;
  showOnHomepage: boolean;
  announcementText?: string | null | undefined;
  productIds: string[];
}

export const offerErrors = {
  notFound: () => new AppError(404, 'NOT_FOUND', 'Offer not found'),
  slugTaken: () => new AppError(409, 'SLUG_TAKEN', 'Another offer already uses this web address'),
  badWindow: () => new AppError(422, 'INVALID_OFFER_WINDOW', 'The offer must end after it starts'),
  ended: () =>
    new AppError(422, 'OFFER_ENDED', 'This offer has already ended. Choose a later end time.'),
  badRule: (message: string) => new AppError(422, 'INVALID_OFFER_RULE', message),
  badProducts: (productIds: string[]) =>
    new AppError(422, 'INVALID_OFFER_PRODUCTS', 'Some chosen products no longer exist', {
      productIds,
    }),
  conflict: (offerTitle: string, productIds: string[]) =>
    new AppError(
      409,
      'OFFER_PRODUCT_CONFLICT',
      `Some products are already in the offer "${offerTitle}" at the same time`,
      { offerTitle, productIds },
    ),
  archived: () => new AppError(422, 'OFFER_ARCHIVED', 'Archived offers cannot be changed'),
};

const adminOfferInclude = {
  products: {
    include: {
      product: {
        select: {
          id: true,
          name: true,
          slug: true,
          status: true,
          originalPrice: true,
          salePrice: true,
          images: {
            orderBy: [{ isPrimary: 'desc' as const }, { sortOrder: 'asc' as const }],
            take: 1,
            select: { url: true, altText: true },
          },
        },
      },
    },
  },
} satisfies Prisma.OfferInclude;

type AdminOfferRow = Prisma.OfferGetPayload<{ include: typeof adminOfferInclude }>;

export type OfferState = 'DRAFT' | 'SCHEDULED' | 'LIVE' | 'ENDED' | 'ARCHIVED';

export function offerState(
  offer: { status: OfferStatus; startsAt: Date; endsAt: Date },
  now: Date,
): OfferState {
  if (offer.status === 'DRAFT') return 'DRAFT';
  if (offer.status === 'ARCHIVED') return 'ARCHIVED';
  if (offer.endsAt <= now) return 'ENDED';
  return offer.startsAt > now ? 'SCHEDULED' : 'LIVE';
}

function toAdminOffer(row: AdminOfferRow, now: Date) {
  return {
    id: row.id,
    title: row.title,
    slug: row.slug,
    description: row.description,
    type: row.type,
    status: row.status,
    state: offerState(row, now),
    percentOff: row.percentOff,
    buyQty: row.buyQty,
    getQty: row.getQty,
    getPercentOff: row.getPercentOff,
    bundleSize: row.bundleSize,
    bundlePrice: row.bundlePrice,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt.toISOString(),
    banner:
      row.bannerUrl && row.bannerAlt && row.bannerWidth && row.bannerHeight
        ? {
            url: row.bannerUrl,
            altText: row.bannerAlt,
            width: row.bannerWidth,
            height: row.bannerHeight,
          }
        : null,
    showInAnnouncementBar: row.showInAnnouncementBar,
    showOnHomepage: row.showOnHomepage,
    announcementText: row.announcementText,
    updatedAt: row.updatedAt.toISOString(),
    products: row.products
      .map(({ product }) => ({
        id: product.id,
        name: product.name,
        slug: product.slug,
        status: product.status,
        price: product.salePrice ?? product.originalPrice,
        image: product.images[0] ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export type AdminOffer = ReturnType<typeof toAdminOffer>;

export async function loadAdminOffer(db: PrismaClient | Tx, id: string, now: Date) {
  const row = await db.offer.findUnique({ where: { id }, include: adminOfferInclude });
  if (!row) throw offerErrors.notFound();
  return toAdminOffer(row, now);
}

export async function listAdminOffers(
  prisma: PrismaClient,
  query: { status?: OfferStatus | undefined },
  now: Date,
) {
  const rows = await prisma.offer.findMany({
    where: query.status ? { status: query.status } : { status: { not: 'ARCHIVED' } },
    orderBy: [{ endsAt: 'desc' }, { id: 'desc' }],
    take: 200,
    include: { _count: { select: { products: true } } },
  });
  return {
    items: rows.map((row) => ({
      id: row.id,
      title: row.title,
      slug: row.slug,
      type: row.type,
      status: row.status,
      state: offerState(row, now),
      percentOff: row.percentOff,
      buyQty: row.buyQty,
      getQty: row.getQty,
      getPercentOff: row.getPercentOff,
      bundleSize: row.bundleSize,
      bundlePrice: row.bundlePrice,
      startsAt: row.startsAt.toISOString(),
      endsAt: row.endsAt.toISOString(),
      hasBanner: row.bannerUrl !== null,
      productCount: row._count.products,
    })),
  };
}

/** Keeps exactly the numbers the chosen type uses; the rest are cleared (and CHECKed in SQL). */
function ruleColumns(fields: OfferFields) {
  const none = {
    percentOff: null,
    buyQty: null,
    getQty: null,
    getPercentOff: null,
    bundleSize: null,
    bundlePrice: null,
  };
  switch (fields.type) {
    case 'PERCENT_OFF':
      if (!fields.percentOff) throw offerErrors.badRule('Set the percentage off (1 to 90)');
      return { ...none, percentOff: fields.percentOff };
    case 'BOGO':
      if (!fields.buyQty || !fields.getQty || !fields.getPercentOff) {
        throw offerErrors.badRule('Set how many to buy, how many they get, and the discount');
      }
      return {
        ...none,
        buyQty: fields.buyQty,
        getQty: fields.getQty,
        getPercentOff: fields.getPercentOff,
      };
    case 'BUNDLE':
      if (!fields.bundleSize || !fields.bundlePrice) {
        throw offerErrors.badRule('Set the bundle size (2 or 3) and the bundle price');
      }
      if (fields.productIds.length < fields.bundleSize) {
        throw offerErrors.badRule(
          `A bundle of ${String(fields.bundleSize)} needs at least ${String(fields.bundleSize)} products`,
        );
      }
      return { ...none, bundleSize: fields.bundleSize, bundlePrice: fields.bundlePrice };
  }
}

async function uniqueSlug(tx: Tx, base: string, excludeId?: string): Promise<string> {
  const root = slugify(base) || 'offer';
  for (let n = 1; n < 100; n += 1) {
    const candidate = n === 1 ? root : `${root}-${String(n)}`;
    const clash = await tx.offer.findFirst({
      where: { slug: candidate, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { id: true },
    });
    if (!clash) return candidate;
  }
  throw offerErrors.slugTaken();
}

async function assertProducts(tx: Tx, productIds: string[]) {
  const found = await tx.product.findMany({
    where: { id: { in: productIds }, status: { not: 'ARCHIVED' } },
    select: { id: true },
  });
  const known = new Set(found.map((p) => p.id));
  const missing = productIds.filter((id) => !known.has(id));
  if (missing.length > 0) throw offerErrors.badProducts(missing);
}

/** Refuses a published window that overlaps another published offer on the same product. */
async function assertNoConflicts(
  tx: Tx,
  offer: { id: string | null; startsAt: Date; endsAt: Date; productIds: string[] },
) {
  const clash = await tx.offer.findFirst({
    where: {
      status: 'ACTIVE',
      ...(offer.id ? { id: { not: offer.id } } : {}),
      startsAt: { lt: offer.endsAt },
      endsAt: { gt: offer.startsAt },
      products: { some: { productId: { in: offer.productIds } } },
    },
    select: {
      title: true,
      products: { where: { productId: { in: offer.productIds } }, select: { productId: true } },
    },
  });
  if (clash) {
    throw offerErrors.conflict(
      clash.title,
      clash.products.map((p) => p.productId),
    );
  }
}

const lock = (tx: Tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(${OFFER_LOCK_KEY})`;

function isUniqueSlug(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002' &&
    JSON.stringify(error.meta ?? error.message).includes('slug')
  );
}

/** Fields compared in the audit entry (amounts, times, flags and products). */
function auditView(offer: AdminOffer) {
  return {
    title: offer.title,
    slug: offer.slug,
    type: offer.type,
    status: offer.status,
    percentOff: offer.percentOff,
    buyQty: offer.buyQty,
    getQty: offer.getQty,
    getPercentOff: offer.getPercentOff,
    bundleSize: offer.bundleSize,
    bundlePrice: offer.bundlePrice,
    startsAt: offer.startsAt,
    endsAt: offer.endsAt,
    showInAnnouncementBar: offer.showInAnnouncementBar,
    showOnHomepage: offer.showOnHomepage,
    productIds: offer.products.map((p) => p.id),
  };
}

export async function createOffer(
  prisma: PrismaClient,
  fields: OfferFields,
  actor: Actor,
  now: Date,
  requestId?: string,
): Promise<AdminOffer> {
  if (fields.endsAt <= fields.startsAt) throw offerErrors.badWindow();
  const rule = ruleColumns(fields);
  try {
    return await prisma.$transaction(async (tx) => {
      await assertProducts(tx, fields.productIds);
      const slug = fields.slug ?? (await uniqueSlug(tx, fields.title));
      const created = await tx.offer.create({
        data: {
          title: fields.title,
          slug,
          description: fields.description ?? null,
          type: fields.type,
          ...rule,
          startsAt: fields.startsAt,
          endsAt: fields.endsAt,
          showInAnnouncementBar: fields.showInAnnouncementBar,
          showOnHomepage: fields.showOnHomepage,
          announcementText: fields.announcementText ?? null,
          status: 'DRAFT',
          products: { create: fields.productIds.map((productId) => ({ productId })) },
        },
        select: { id: true },
      });
      const offer = await loadAdminOffer(tx, created.id, now);
      await writeAudit(tx, {
        actor,
        action: 'offer.create',
        entity: 'Offer',
        entityId: offer.id,
        after: auditView(offer),
        requestId: requestId ?? null,
      });
      return offer;
    });
  } catch (error) {
    if (isUniqueSlug(error)) throw offerErrors.slugTaken();
    throw error;
  }
}

export async function updateOffer(
  prisma: PrismaClient,
  id: string,
  fields: OfferFields,
  actor: Actor,
  now: Date,
  requestId?: string,
): Promise<AdminOffer> {
  if (fields.endsAt <= fields.startsAt) throw offerErrors.badWindow();
  const rule = ruleColumns(fields);
  try {
    return await prisma.$transaction(async (tx) => {
      await lock(tx);
      const before = await loadAdminOffer(tx, id, now);
      if (before.status === 'ARCHIVED') throw offerErrors.archived();
      await assertProducts(tx, fields.productIds);
      if (before.status === 'ACTIVE') {
        if (fields.endsAt <= now) throw offerErrors.ended();
        await assertNoConflicts(tx, { id, ...fields });
      }
      const slug = fields.slug ?? before.slug;
      await tx.offer.update({
        where: { id },
        data: {
          title: fields.title,
          slug,
          description: fields.description ?? null,
          type: fields.type,
          ...rule,
          startsAt: fields.startsAt,
          endsAt: fields.endsAt,
          showInAnnouncementBar: fields.showInAnnouncementBar,
          showOnHomepage: fields.showOnHomepage,
          announcementText: fields.announcementText ?? null,
          products: {
            deleteMany: { productId: { notIn: fields.productIds } },
            createMany: {
              data: fields.productIds.map((productId) => ({ productId })),
              skipDuplicates: true,
            },
          },
        },
      });
      const after = await loadAdminOffer(tx, id, now);
      await writeAudit(tx, {
        actor,
        action: 'offer.update',
        entity: 'Offer',
        entityId: id,
        before: auditView(before),
        after: auditView(after),
        requestId: requestId ?? null,
      });
      return after;
    });
  } catch (error) {
    if (isUniqueSlug(error)) throw offerErrors.slugTaken();
    throw error;
  }
}

/** Publish (ACTIVE), take back to draft, or archive. */
export async function setOfferStatus(
  prisma: PrismaClient,
  id: string,
  status: OfferStatus,
  actor: Actor,
  now: Date,
  requestId?: string,
): Promise<AdminOffer> {
  return prisma.$transaction(async (tx) => {
    await lock(tx);
    const before = await loadAdminOffer(tx, id, now);
    if (before.status === status) return before;
    if (status === 'ACTIVE') {
      if (new Date(before.endsAt) <= now) throw offerErrors.ended();
      if (before.products.length === 0) throw offerErrors.badRule('Add products before publishing');
      const archivedProducts = before.products.filter((p) => p.status === 'ARCHIVED');
      if (archivedProducts.length > 0) {
        throw offerErrors.badProducts(archivedProducts.map((p) => p.id));
      }
      await assertNoConflicts(tx, {
        id,
        startsAt: new Date(before.startsAt),
        endsAt: new Date(before.endsAt),
        productIds: before.products.map((p) => p.id),
      });
    }
    await tx.offer.update({ where: { id }, data: { status } });
    await writeAudit(tx, {
      actor,
      action: 'offer.status.change',
      entity: 'Offer',
      entityId: id,
      before: { status: before.status },
      after: { status },
      requestId: requestId ?? null,
    });
    return loadAdminOffer(tx, id, now);
  });
}

/** Stores a processed banner (WebP, at most 1600 px) and replaces the previous one. */
export async function setOfferBanner(
  prisma: PrismaClient,
  storage: ImageStorage,
  input: {
    offerId: string;
    bytes: Buffer;
    altText: string;
    actor: Actor;
    now: Date;
    requestId?: string | undefined;
  },
): Promise<AdminOffer> {
  const existing = await prisma.offer.findUnique({
    where: { id: input.offerId },
    select: { id: true, status: true },
  });
  if (!existing) throw offerErrors.notFound();
  if (existing.status === 'ARCHIVED') throw offerErrors.archived();
  const image = await processProductImage(input.bytes);
  // Random file names: nothing the uploader chose reaches storage.
  const url = await storage.put(
    `offers/${existing.id}/${randomUUID()}.webp`,
    image.bytes,
    image.contentType,
  );
  try {
    const { offer, previous } = await prisma.$transaction(async (tx) => {
      const row = await tx.offer.findUniqueOrThrow({
        where: { id: existing.id },
        select: { bannerUrl: true },
      });
      await tx.offer.update({
        where: { id: existing.id },
        data: {
          bannerUrl: url,
          bannerAlt: input.altText,
          bannerWidth: image.width,
          bannerHeight: image.height,
        },
      });
      await writeAudit(tx, {
        actor: input.actor,
        action: 'offer.banner.set',
        entity: 'Offer',
        entityId: existing.id,
        after: { width: image.width, height: image.height },
        requestId: input.requestId ?? null,
      });
      return {
        offer: await loadAdminOffer(tx, existing.id, input.now),
        previous: row.bannerUrl,
      };
    });
    if (previous) await storage.remove(previous).catch(() => undefined);
    return offer;
  } catch (error) {
    await storage.remove(url);
    throw error;
  }
}

export async function removeOfferBanner(
  prisma: PrismaClient,
  storage: ImageStorage,
  input: { offerId: string; actor: Actor; now: Date; requestId?: string | undefined },
): Promise<AdminOffer> {
  const row = await prisma.offer.findUnique({
    where: { id: input.offerId },
    select: { bannerUrl: true },
  });
  if (!row) throw offerErrors.notFound();
  const offer = await prisma.$transaction(async (tx) => {
    await tx.offer.update({
      where: { id: input.offerId },
      data: { bannerUrl: null, bannerAlt: null, bannerWidth: null, bannerHeight: null },
    });
    await writeAudit(tx, {
      actor: input.actor,
      action: 'offer.banner.remove',
      entity: 'Offer',
      entityId: input.offerId,
      requestId: input.requestId ?? null,
    });
    return loadAdminOffer(tx, input.offerId, input.now);
  });
  if (row.bannerUrl) await storage.remove(row.bannerUrl).catch(() => undefined);
  return offer;
}

/** Products to add to an offer: search by name or SKU, published and draft (never archived). */
export async function searchOfferProducts(prisma: PrismaClient, q: string) {
  const term = q.trim();
  const rows = await prisma.product.findMany({
    where: {
      status: { not: 'ARCHIVED' },
      ...(term
        ? {
            OR: [
              { name: { contains: term, mode: 'insensitive' as const } },
              { variants: { some: { sku: { contains: term, mode: 'insensitive' as const } } } },
            ],
          }
        : {}),
    },
    orderBy: [{ status: 'desc' }, { updatedAt: 'desc' }],
    take: 20,
    select: {
      id: true,
      name: true,
      slug: true,
      status: true,
      originalPrice: true,
      salePrice: true,
      images: {
        orderBy: [{ isPrimary: 'desc' as const }, { sortOrder: 'asc' as const }],
        take: 1,
        select: { url: true, altText: true },
      },
    },
  });
  return {
    items: rows.map((p) => ({
      id: p.id,
      name: p.name,
      slug: p.slug,
      status: p.status,
      price: p.salePrice ?? p.originalPrice,
      image: p.images[0] ?? null,
    })),
  };
}
