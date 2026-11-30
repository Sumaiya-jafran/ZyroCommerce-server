/**
 * Whether a coupon code may be used now, by whom (Release 2, A-102). The discount itself is worked
 * out by the pricing engine (`src/domain/coupons.ts`).
 *
 * Unknown and switched-off codes get the same answer, so guessing reveals nothing. Cancelled
 * orders do not count toward a coupon's limits.
 */
import type { CouponRule } from '../../domain/coupons.js';
import type { Coupon } from '../../generated/prisma/client.js';
import { AppError } from '../../lib/errors.js';
import type { PrismaClient, Tx } from '../../lib/prisma.js';

export const COUPON_CODE_PATTERN = /^[A-Z0-9][A-Z0-9-]{2,29}$/;

/** Capitals, no spaces; null when it cannot be a code at all. */
export function normaliseCouponCode(raw: string): string | null {
  const code = raw.trim().toUpperCase();
  return COUPON_CODE_PATTERN.test(code) ? code : null;
}

export type CouponProblem = 'NOT_VALID' | 'NOT_STARTED' | 'EXPIRED' | 'USED_UP' | 'ALREADY_USED';

export function couponProblemMessage(problem: CouponProblem): string {
  switch (problem) {
    case 'NOT_VALID':
      return 'This code is not valid';
    case 'NOT_STARTED':
      return 'This code cannot be used yet';
    case 'EXPIRED':
      return 'This code has expired';
    case 'USED_UP':
      return 'This code has been used as many times as allowed';
    case 'ALREADY_USED':
      return 'You have already used this code';
  }
}

export const couponError = (problem: CouponProblem) =>
  new AppError(422, `COUPON_${problem}`, couponProblemMessage(problem), { problem });

export function couponRuleOf(coupon: Coupon): CouponRule {
  if (coupon.type === 'PERCENT') {
    return {
      type: 'PERCENT',
      percentOff: coupon.percentOff ?? 0,
      maxDiscount: coupon.maxDiscount,
      minOrder: coupon.minOrder,
    };
  }
  return { type: 'FIXED', amountOff: coupon.amountOff ?? 0, minOrder: coupon.minOrder };
}

const countedOrders = { order: { status: { not: 'CANCELLED' as const } } };

/** Orders that used the coupon, leaving out cancelled ones. */
export function countCouponUses(db: PrismaClient | Tx, couponId: string): Promise<number> {
  return db.couponUsage.count({ where: { couponId, ...countedOrders } });
}

export interface CouponUser {
  phone: string | null;
  userId: string | null;
}

export type CouponCheck =
  | { ok: true; coupon: Coupon }
  | { ok: false; problem: CouponProblem; coupon: Coupon | null };

/**
 * Checks a code. With `who`, the per-customer limit is checked too (by phone number or account),
 * which checkout always does; the cart can only check it for signed-in shoppers.
 */
export async function checkCoupon(
  db: PrismaClient | Tx,
  rawCode: string,
  now: Date,
  who: CouponUser | null,
): Promise<CouponCheck> {
  const code = normaliseCouponCode(rawCode);
  const coupon = code ? await db.coupon.findUnique({ where: { code } }) : null;
  if (coupon?.status !== 'ACTIVE') return { ok: false, problem: 'NOT_VALID', coupon };
  if (coupon.startsAt > now) return { ok: false, problem: 'NOT_STARTED', coupon };
  if (coupon.endsAt && coupon.endsAt <= now) return { ok: false, problem: 'EXPIRED', coupon };
  if (coupon.usageLimit !== null && (await countCouponUses(db, coupon.id)) >= coupon.usageLimit) {
    return { ok: false, problem: 'USED_UP', coupon };
  }
  const identities = [
    ...(who?.phone ? [{ customerPhone: who.phone }] : []),
    ...(who?.userId ? [{ userId: who.userId }] : []),
  ];
  if (coupon.perCustomerLimit !== null && identities.length > 0) {
    const mine = await db.couponUsage.count({
      where: { couponId: coupon.id, ...countedOrders, OR: identities },
    });
    if (mine >= coupon.perCustomerLimit) return { ok: false, problem: 'ALREADY_USED', coupon };
  }
  return { ok: true, coupon };
}

/** Serialises uses of one coupon inside a transaction, so limits hold under concurrent orders. */
export async function lockCoupon(tx: Tx, couponId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`coupon:${couponId}`}))`;
}
