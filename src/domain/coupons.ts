/**
 * Coupon discounts (Release 2, A-102). Pure: the caller checks that the coupon may be used (dates,
 * status, usage limits) and passes in the amount left after offers. All amounts are in paisa.
 *
 * - One coupon per order, applied after offers (Q-38), never to the delivery fee.
 * - PERCENT: percentOff% of that amount, rounded down to whole paisa, capped by maxDiscount.
 * - FIXED: amountOff, but never more than that amount.
 * - Below minOrder the coupon takes nothing off and says how much more is needed.
 */

export type CouponRule =
  | { type: 'PERCENT'; percentOff: number; maxDiscount: number | null; minOrder: number }
  | { type: 'FIXED'; amountOff: number; minOrder: number };

export interface CouponOutcome {
  discount: number;
  /** Set when the order is below the coupon's minimum: how much more must be spent. */
  shortBy: number | null;
}

export function couponDiscount(rule: CouponRule, amountAfterOffers: number): CouponOutcome {
  if (!Number.isSafeInteger(amountAfterOffers) || amountAfterOffers < 0) {
    throw new RangeError('Amount must be a non-negative integer number of paisa');
  }
  if (amountAfterOffers < rule.minOrder) {
    return { discount: 0, shortBy: rule.minOrder - amountAfterOffers };
  }
  const raw =
    rule.type === 'PERCENT'
      ? Math.floor((amountAfterOffers * rule.percentOff) / 100)
      : rule.amountOff;
  const capped =
    rule.type === 'PERCENT' && rule.maxDiscount !== null ? Math.min(raw, rule.maxDiscount) : raw;
  return { discount: Math.max(0, Math.min(capped, amountAfterOffers)), shortBy: null };
}
