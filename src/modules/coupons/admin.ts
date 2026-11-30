/**
 * Admin coupons (Release 2, A-102): staff with "Manage offers and coupons" create codes that take
 * a percentage or a fixed amount off, with dates, a minimum order and usage limits. Every change
 * is audited, because coupons change what customers pay (build rule 7).
 */
import type { Actor } from '../../domain/actor.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { Coupon, CouponStatus, CouponType } from '../../generated/prisma/client.js';
import { AppError } from '../../lib/errors.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { writeAudit } from '../audit/service.js';
import { normaliseCouponCode } from './rules.js';

export interface CouponFields {
  code: string;
  description?: string | null | undefined;
  type: CouponType;
  percentOff?: number | null | undefined;
  amountOff?: number | null | undefined;
  maxDiscount?: number | null | undefined;
  minOrder: number;
  startsAt: Date;
  endsAt?: Date | null | undefined;
  usageLimit?: number | null | undefined;
  perCustomerLimit?: number | null | undefined;
}

export const couponAdminErrors = {
  notFound: () => new AppError(404, 'NOT_FOUND', 'Coupon not found'),
  codeTaken: () => new AppError(409, 'COUPON_CODE_TAKEN', 'Another coupon already uses this code'),
  badCode: () =>
    new AppError(
      422,
      'INVALID_COUPON_CODE',
      'Use 3 to 30 letters, numbers or dashes, starting with a letter or number',
    ),
  badWindow: () =>
    new AppError(422, 'INVALID_COUPON_WINDOW', 'The end time must be after the start time'),
  badRule: (message: string) => new AppError(422, 'INVALID_COUPON_RULE', message),
  codeLocked: () =>
    new AppError(
      422,
      'COUPON_CODE_LOCKED',
      'This code has been used on orders, so it cannot be renamed. Make a new coupon instead.',
    ),
};

export type CouponState = 'DISABLED' | 'SCHEDULED' | 'ACTIVE' | 'EXPIRED' | 'USED_UP';

export function couponState(
  coupon: Pick<Coupon, 'status' | 'startsAt' | 'endsAt' | 'usageLimit'>,
  used: number,
  now: Date,
): CouponState {
  if (coupon.status === 'DISABLED') return 'DISABLED';
  if (coupon.endsAt && coupon.endsAt <= now) return 'EXPIRED';
  if (coupon.usageLimit !== null && used >= coupon.usageLimit) return 'USED_UP';
  return coupon.startsAt > now ? 'SCHEDULED' : 'ACTIVE';
}

/** Uses and money given away per coupon, leaving out cancelled orders. */
async function usageStats(prisma: PrismaClient, couponIds: string[]) {
  if (couponIds.length === 0) return new Map<string, { used: number; given: number }>();
  const rows = await prisma.couponUsage.groupBy({
    by: ['couponId'],
    where: { couponId: { in: couponIds }, order: { status: { not: 'CANCELLED' } } },
    _count: { _all: true },
    _sum: { discount: true },
  });
  return new Map(
    rows.map((row) => [row.couponId, { used: row._count._all, given: row._sum.discount ?? 0 }]),
  );
}

function toAdminCoupon(coupon: Coupon, stats: { used: number; given: number }, now: Date) {
  return {
    id: coupon.id,
    code: coupon.code,
    description: coupon.description,
    type: coupon.type,
    status: coupon.status,
    state: couponState(coupon, stats.used, now),
    percentOff: coupon.percentOff,
    amountOff: coupon.amountOff,
    maxDiscount: coupon.maxDiscount,
    minOrder: coupon.minOrder,
    startsAt: coupon.startsAt.toISOString(),
    endsAt: coupon.endsAt?.toISOString() ?? null,
    usageLimit: coupon.usageLimit,
    perCustomerLimit: coupon.perCustomerLimit,
    usedCount: stats.used,
    discountGiven: stats.given,
    updatedAt: coupon.updatedAt.toISOString(),
  };
}

export type AdminCoupon = ReturnType<typeof toAdminCoupon>;

export async function listAdminCoupons(
  prisma: PrismaClient,
  query: { q?: string | undefined; status?: CouponStatus | undefined },
  now: Date,
): Promise<{ items: AdminCoupon[] }> {
  const q = query.q?.trim().toUpperCase();
  const coupons = await prisma.coupon.findMany({
    where: {
      ...(query.status ? { status: query.status } : {}),
      ...(q ? { code: { contains: q } } : {}),
    },
    orderBy: [{ createdAt: 'desc' }],
    take: 200,
  });
  const stats = await usageStats(
    prisma,
    coupons.map((c) => c.id),
  );
  return {
    items: coupons.map((c) => toAdminCoupon(c, stats.get(c.id) ?? { used: 0, given: 0 }, now)),
  };
}

export async function loadAdminCoupon(
  prisma: PrismaClient,
  id: string,
  now: Date,
): Promise<AdminCoupon> {
  const coupon = await prisma.coupon.findUnique({ where: { id } });
  if (!coupon) throw couponAdminErrors.notFound();
  const stats = await usageStats(prisma, [id]);
  return toAdminCoupon(coupon, stats.get(id) ?? { used: 0, given: 0 }, now);
}

/** Checks the fields and returns exactly the columns to store (the database checks again). */
function couponData(fields: CouponFields) {
  const code = normaliseCouponCode(fields.code);
  if (!code) throw couponAdminErrors.badCode();
  if (fields.endsAt && fields.endsAt <= fields.startsAt) throw couponAdminErrors.badWindow();
  const common = {
    code,
    description: fields.description?.trim() ? fields.description.trim() : null,
    type: fields.type,
    minOrder: fields.minOrder,
    startsAt: fields.startsAt,
    endsAt: fields.endsAt ?? null,
    usageLimit: fields.usageLimit ?? null,
    // Left out: once per customer. null: no limit.
    perCustomerLimit: fields.perCustomerLimit === undefined ? 1 : fields.perCustomerLimit,
  };
  if (fields.type === 'PERCENT') {
    if (!fields.percentOff) {
      throw couponAdminErrors.badRule('Enter the percentage to take off (1 to 90)');
    }
    return {
      ...common,
      percentOff: fields.percentOff,
      amountOff: null,
      maxDiscount: fields.maxDiscount ?? null,
    };
  }
  if (!fields.amountOff) throw couponAdminErrors.badRule('Enter the amount to take off');
  if (fields.minOrder > 0 && fields.amountOff > fields.minOrder) {
    throw couponAdminErrors.badRule(
      'The amount off cannot be more than the minimum order, or small orders would be free',
    );
  }
  return { ...common, percentOff: null, amountOff: fields.amountOff, maxDiscount: null };
}

/** What the audit log keeps: every rule field, dates as text. */
function auditView(coupon: Coupon): Record<string, unknown> {
  return {
    code: coupon.code,
    type: coupon.type,
    status: coupon.status,
    percentOff: coupon.percentOff,
    amountOff: coupon.amountOff,
    maxDiscount: coupon.maxDiscount,
    minOrder: coupon.minOrder,
    startsAt: coupon.startsAt.toISOString(),
    endsAt: coupon.endsAt?.toISOString() ?? null,
    usageLimit: coupon.usageLimit,
    perCustomerLimit: coupon.perCustomerLimit,
  };
}

function isCodeClash(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export async function createCoupon(
  prisma: PrismaClient,
  fields: CouponFields,
  actor: Actor,
  now: Date,
  requestId: string | undefined,
): Promise<AdminCoupon> {
  const data = couponData(fields);
  try {
    const coupon = await prisma.$transaction(async (tx) => {
      const created = await tx.coupon.create({ data });
      await writeAudit(tx, {
        actor,
        action: 'coupon.create',
        entity: 'Coupon',
        entityId: created.id,
        after: auditView(created),
        requestId: requestId ?? null,
      });
      return created;
    });
    return toAdminCoupon(coupon, { used: 0, given: 0 }, now);
  } catch (error) {
    if (isCodeClash(error)) throw couponAdminErrors.codeTaken();
    throw error;
  }
}

export async function updateCoupon(
  prisma: PrismaClient,
  id: string,
  fields: CouponFields,
  actor: Actor,
  now: Date,
  requestId: string | undefined,
): Promise<AdminCoupon> {
  const data = couponData(fields);
  try {
    await prisma.$transaction(async (tx) => {
      const before = await tx.coupon.findUnique({ where: { id } });
      if (!before) throw couponAdminErrors.notFound();
      if (before.code !== data.code && (await tx.couponUsage.count({ where: { couponId: id } }))) {
        throw couponAdminErrors.codeLocked();
      }
      const after = await tx.coupon.update({ where: { id }, data });
      await writeAudit(tx, {
        actor,
        action: 'coupon.update',
        entity: 'Coupon',
        entityId: id,
        before: auditView(before),
        after: auditView(after),
        requestId: requestId ?? null,
      });
    });
  } catch (error) {
    if (isCodeClash(error)) throw couponAdminErrors.codeTaken();
    throw error;
  }
  return loadAdminCoupon(prisma, id, now);
}

export async function setCouponStatus(
  prisma: PrismaClient,
  id: string,
  status: CouponStatus,
  actor: Actor,
  now: Date,
  requestId: string | undefined,
): Promise<AdminCoupon> {
  await prisma.$transaction(async (tx) => {
    const before = await tx.coupon.findUnique({ where: { id } });
    if (!before) throw couponAdminErrors.notFound();
    if (before.status === status) return;
    await tx.coupon.update({ where: { id }, data: { status } });
    await writeAudit(tx, {
      actor,
      action: 'coupon.status.change',
      entity: 'Coupon',
      entityId: id,
      before: { status: before.status },
      after: { status },
      requestId,
    });
  });
  return loadAdminCoupon(prisma, id, now);
}
