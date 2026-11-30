import { describe, expect, it } from 'vitest';

import { couponDiscount } from '../../src/domain/coupons.js';
import { PricingError, quote, type PricingVariant } from '../../src/domain/pricing.js';

describe('coupon discount', () => {
  it('takes a percentage off, rounded down, capped by the maximum', () => {
    const rule = { type: 'PERCENT' as const, percentOff: 15, maxDiscount: null, minOrder: 0 };
    expect(couponDiscount(rule, 99_999)).toEqual({ discount: 14_999, shortBy: null });
    expect(couponDiscount({ ...rule, maxDiscount: 10_000 }, 99_999).discount).toBe(10_000);
  });

  it('never takes more than the amount', () => {
    const rule = { type: 'FIXED' as const, amountOff: 50_000, minOrder: 0 };
    expect(couponDiscount(rule, 30_000).discount).toBe(30_000);
    expect(couponDiscount(rule, 80_000).discount).toBe(50_000);
  });

  it('says how much more is needed below the minimum order', () => {
    const rule = { type: 'FIXED' as const, amountOff: 20_000, minOrder: 200_000 };
    expect(couponDiscount(rule, 150_000)).toEqual({ discount: 0, shortBy: 50_000 });
    expect(couponDiscount(rule, 200_000)).toEqual({ discount: 20_000, shortBy: null });
  });
});

describe('quote with a coupon', () => {
  const variant: PricingVariant = {
    id: 'v1',
    sku: 'V1',
    size: 'M',
    colour: 'Blue',
    price: null,
    isActive: true,
    product: { id: 'p1', name: 'p1', status: 'PUBLISHED', originalPrice: 200_000, salePrice: null },
  };
  const base = {
    lines: [{ variantId: 'v1', qty: 1 }],
    variants: new Map([['v1', variant]]),
    districtId: 1,
    deliveryRules: [{ districtId: null, minOrderValue: 0, fee: 13_000, isActive: true }],
    settings: { maxQtyPerVariant: 10, maxItemsPerOrder: 20, freeDeliveryThreshold: null },
  };

  it('applies after offers and never to delivery', () => {
    const priced = quote({
      ...base,
      offers: [
        {
          id: 'o1',
          slug: 'o1',
          title: 'Half',
          rule: { type: 'PERCENT_OFF', percentOff: 50 },
          productIds: ['p1'],
        },
      ],
      coupon: {
        id: 'c1',
        code: 'SAVE10',
        rule: { type: 'PERCENT', percentOff: 10, maxDiscount: null, minOrder: 0 },
      },
    });
    // 200,000 - 100,000 offer = 100,000; 10% of that = 10,000.
    expect(priced).toMatchObject({
      subtotal: 200_000,
      discountTotal: 110_000,
      deliveryFee: 13_000,
      total: 103_000,
      coupon: { id: 'c1', code: 'SAVE10', discount: 10_000 },
    });
  });

  it('refuses the order below the minimum', () => {
    expect(() =>
      quote({
        ...base,
        coupon: {
          id: 'c1',
          code: 'BIG',
          rule: { type: 'FIXED', amountOff: 30_000, minOrder: 300_000 },
        },
      }),
    ).toThrow(PricingError);
  });
});
