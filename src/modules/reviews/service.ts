import type { Actor } from '../../domain/actor.js';
import { AppError, Errors } from '../../lib/errors.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { writeAudit } from '../audit/service.js';
import type { ReviewStatus } from '../../generated/prisma/enums.js';

/** Approved reviews per page on the product page (A-107). */
export const PUBLIC_PAGE_SIZE = 6;
export const ADMIN_PAGE_SIZE = 20;
/** Featured reviews the homepage shows, newest approval first (A-107). */
export const FEATURED_LIMIT = 6;
export const BODY_MIN = 10;
export const BODY_MAX = 1000;

export const reviewErrors = {
  notEligible: () =>
    new AppError(
      403,
      'REVIEW_NOT_ALLOWED',
      'You can review a jersey once an order with it has been delivered to you.',
    ),
  notFound: () => Errors.notFound('Review not found'),
  featureNeedsApproval: () =>
    Errors.unprocessable('REVIEW_NOT_APPROVED', 'Only approved reviews can be featured.'),
};

/**
 * The public name on a review: first name and the first letter of the last word, from the name
 * the customer gave on their delivered order ("Rahim Uddin" → "Rahim U."). Account names can come
 * from an email address, so they are never used.
 */
export function publicAuthorName(fullName: string): string {
  const words = fullName
    .normalize('NFKC')
    .replace(/[^\p{L}\p{M}\s'.-]/gu, ' ')
    .split(/\s+/)
    .filter((w) => /\p{L}/u.test(w));
  const [first, ...rest] = words;
  if (!first) return 'Customer';
  const last = rest.at(-1);
  // Whole characters (graphemes), so a Bangla letter keeps its vowel sign.
  const graphemes = (word: string) =>
    Array.from(
      new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(word),
      (g) => g.segment,
    );
  const initial = last ? ` ${graphemes(last)[0]?.toLocaleUpperCase() ?? ''}.` : '';
  return `${graphemes(first).slice(0, 30).join('')}${initial}`;
}

/** The customer's latest delivered account order containing this product, or null. */
async function deliveredOrderFor(prisma: PrismaClient, userId: string, productId: string) {
  // Order lines keep the variant id as a plain reference (no relation), so match on it.
  const variants = await prisma.productVariant.findMany({
    where: { productId },
    select: { id: true },
  });
  if (variants.length === 0) return null;
  return prisma.order.findFirst({
    where: {
      userId,
      status: 'DELIVERED',
      items: { some: { variantId: { in: variants.map((v) => v.id) } } },
    },
    orderBy: { deliveredAt: 'desc' },
    select: { customerName: true },
  });
}

export interface RatingSummary {
  /** Average of approved reviews, one decimal; null when there are none. */
  average: number | null;
  count: number;
  /** Approved reviews with 1, 2, 3, 4 and 5 stars, in that order. */
  stars: [number, number, number, number, number];
}

export async function ratingSummary(
  prisma: PrismaClient,
  productId: string,
): Promise<RatingSummary> {
  const groups = await prisma.review.groupBy({
    by: ['rating'],
    where: { productId, status: 'APPROVED' },
    _count: { _all: true },
  });
  const stars: RatingSummary['stars'] = [0, 0, 0, 0, 0];
  let total = 0;
  let count = 0;
  for (const g of groups) {
    const n = g._count._all;
    stars[g.rating - 1] = n;
    total += g.rating * n;
    count += n;
  }
  return { average: count === 0 ? null : Math.round((total / count) * 10) / 10, count, stars };
}

const publicReview = (r: {
  id: string;
  rating: number;
  body: string;
  authorName: string;
  createdAt: Date;
}) => ({
  id: r.id,
  rating: r.rating,
  body: r.body,
  authorName: r.authorName,
  createdAt: r.createdAt.toISOString(),
});

/** Approved reviews of a published product, newest first, with the rating summary. */
export async function listProductReviews(prisma: PrismaClient, slug: string, page: number) {
  const product = await prisma.product.findFirst({
    where: { slug, status: 'PUBLISHED' },
    select: { id: true },
  });
  if (!product) return null;
  const where = { productId: product.id, status: 'APPROVED' as const };
  const [summary, rows] = await Promise.all([
    ratingSummary(prisma, product.id),
    prisma.review.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * PUBLIC_PAGE_SIZE,
      take: PUBLIC_PAGE_SIZE,
    }),
  ]);
  return {
    summary,
    items: rows.map(publicReview),
    page,
    pageSize: PUBLIC_PAGE_SIZE,
    total: summary.count,
  };
}

/** Staff-featured approved reviews of published products, for the homepage. */
export async function listFeaturedReviews(prisma: PrismaClient) {
  const rows = await prisma.review.findMany({
    where: { status: 'APPROVED', featured: true, product: { status: 'PUBLISHED' } },
    orderBy: [{ moderatedAt: 'desc' }, { id: 'desc' }],
    take: FEATURED_LIMIT,
    include: {
      product: {
        select: {
          name: true,
          slug: true,
          images: {
            orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }],
            take: 1,
            select: { url: true, altText: true, width: true, height: true },
          },
        },
      },
    },
  });
  return {
    items: rows.map((r) => ({
      ...publicReview(r),
      product: { name: r.product.name, slug: r.product.slug, image: r.product.images[0] ?? null },
    })),
  };
}

/** What the signed-in customer sees about reviewing one product. */
export async function myReview(prisma: PrismaClient, userId: string, productId: string) {
  const product = await prisma.product.findFirst({
    where: { id: productId, status: 'PUBLISHED' },
    select: { id: true },
  });
  if (!product) throw Errors.notFound('Product not found');
  const [order, review] = await Promise.all([
    deliveredOrderFor(prisma, userId, productId),
    prisma.review.findUnique({ where: { userId_productId: { userId, productId } } }),
  ]);
  return {
    canReview: order !== null,
    review: review
      ? {
          id: review.id,
          rating: review.rating,
          body: review.body,
          authorName: review.authorName,
          status: review.status,
          createdAt: review.createdAt.toISOString(),
          updatedAt: review.updatedAt.toISOString(),
        }
      : null,
  };
}

/**
 * Writes or rewrites the customer's review. Every change goes back to PENDING and off the
 * homepage, so staff see the new text before it is public again.
 */
export async function saveMyReview(
  prisma: PrismaClient,
  userId: string,
  productId: string,
  input: { rating: number; body: string },
) {
  const product = await prisma.product.findFirst({
    where: { id: productId, status: 'PUBLISHED' },
    select: { id: true },
  });
  if (!product) throw Errors.notFound('Product not found');
  const order = await deliveredOrderFor(prisma, userId, productId);
  if (!order) throw reviewErrors.notEligible();
  const data = {
    rating: input.rating,
    body: input.body,
    authorName: publicAuthorName(order.customerName),
    status: 'PENDING' as const,
    featured: false,
    staffNote: null,
    moderatedAt: null,
    moderatedById: null,
  };
  await prisma.review.upsert({
    where: { userId_productId: { userId, productId } },
    create: { userId, productId, ...data },
    update: data,
  });
  return myReview(prisma, userId, productId);
}

export async function deleteMyReview(prisma: PrismaClient, userId: string, productId: string) {
  await prisma.review.deleteMany({ where: { userId, productId } });
}

// ---------- Admin ----------

const adminInclude = {
  product: { select: { id: true, name: true, slug: true } },
  user: { select: { email: true } },
} as const;

type AdminRow = Awaited<ReturnType<typeof loadRow>>;

function loadRow(prisma: PrismaClient, id: string) {
  return prisma.review.findUnique({ where: { id }, include: adminInclude });
}

function toAdmin(r: NonNullable<AdminRow>) {
  return {
    id: r.id,
    rating: r.rating,
    body: r.body,
    authorName: r.authorName,
    customerEmail: r.user.email,
    status: r.status,
    featured: r.featured,
    staffNote: r.staffNote,
    product: r.product,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    moderatedAt: r.moderatedAt?.toISOString() ?? null,
  };
}

export async function listAdminReviews(
  prisma: PrismaClient,
  query: { status?: ReviewStatus | undefined; featured?: boolean | undefined; page: number },
) {
  const where = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.featured !== undefined ? { featured: query.featured } : {}),
  };
  const [rows, total, counts] = await Promise.all([
    prisma.review.findMany({
      where,
      include: adminInclude,
      // Oldest pending first is the moderation queue; other lists show newest first.
      orderBy:
        query.status === 'PENDING'
          ? [{ updatedAt: 'asc' }, { id: 'asc' }]
          : [{ updatedAt: 'desc' }, { id: 'desc' }],
      skip: (query.page - 1) * ADMIN_PAGE_SIZE,
      take: ADMIN_PAGE_SIZE,
    }),
    prisma.review.count({ where }),
    prisma.review.groupBy({ by: ['status'], _count: { _all: true } }),
  ]);
  const byStatus = { PENDING: 0, APPROVED: 0, REJECTED: 0 };
  for (const c of counts) byStatus[c.status] = c._count._all;
  const featured = await prisma.review.count({ where: { featured: true } });
  return {
    items: rows.map(toAdmin),
    total,
    page: query.page,
    pageSize: ADMIN_PAGE_SIZE,
    counts: { ...byStatus, featured },
  };
}

/**
 * Approves, rejects or features a review. Rejecting takes it off the homepage; featuring needs it
 * approved (also checked by the database).
 */
export async function moderateReview(
  prisma: PrismaClient,
  id: string,
  input: {
    status?: 'APPROVED' | 'REJECTED' | undefined;
    featured?: boolean | undefined;
    staffNote?: string | null | undefined;
  },
  actor: Actor,
  now: Date,
  requestId: string | undefined,
) {
  await prisma.$transaction(async (tx) => {
    const before = await tx.review.findUnique({ where: { id } });
    if (!before) throw reviewErrors.notFound();
    const status = input.status ?? before.status;
    const featured = status === 'APPROVED' ? (input.featured ?? before.featured) : false;
    if (input.featured === true && status !== 'APPROVED') throw reviewErrors.featureNeedsApproval();
    const staffNote = input.staffNote !== undefined ? input.staffNote : before.staffNote;
    if (
      status === before.status &&
      featured === before.featured &&
      staffNote === before.staffNote
    ) {
      return;
    }
    await tx.review.update({
      where: { id },
      data: {
        status,
        featured,
        staffNote,
        ...(status !== before.status ? { moderatedAt: now, moderatedById: actor.id } : {}),
        ...(featured && !before.featured ? { moderatedAt: now, moderatedById: actor.id } : {}),
      },
    });
    await writeAudit(tx, {
      actor,
      action: status !== before.status ? 'review.status.change' : 'review.update',
      entity: 'Review',
      entityId: id,
      before: { status: before.status, featured: before.featured, staffNote: before.staffNote },
      after: { status, featured, staffNote },
      requestId,
    });
  });
  const row = await loadRow(prisma, id);
  if (!row) throw reviewErrors.notFound();
  return toAdmin(row);
}
