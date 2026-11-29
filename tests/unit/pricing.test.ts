import { describe, expect, it } from 'vitest';

import {
  calculateDeliveryFee,
  normaliseLines,
  PricingError,
  quote,
  resolveUnitPrice,
  type DeliveryRuleInput,
  type PricingSettings,
  type PricingVariant,
} from '../../src/domain/pricing.js';

const DHAKA = 1;
const CHATTOGRAM = 2;

const settings: PricingSettings = {
  maxQtyPerVariant: 5,
  maxItemsPerOrder: 20,
  freeDeliveryThreshold: null,
};

const rules: DeliveryRuleInput[] = [
  { districtId: DHAKA, minOrderValue: 0, fee: 6000, isActive: true },
  { districtId: DHAKA, minOrderValue: 300000, fee: 3000, isActive: true },
  { districtId: null, minOrderValue: 0, fee: 12000, isActive: true },
];

function variant(
  overrides: Partial<PricingVariant> & { id: string },
  product?: Partial<PricingVariant['product']>,
): PricingVariant {
  return {
    sku: `SKU-${overrides.id}`,
    size: 'M',
    colour: 'Blue',
    price: null,
    isActive: true,
    ...overrides,
    product: {
      id: `P-${overrides.id}`,
      name: 'Argentina Home 2026',
      status: 'PUBLISHED',
      originalPrice: 150000,
      salePrice: null,
      ...product,
    },
  };
}

function errorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof PricingError) return error.code;
    throw error;
  }
  throw new Error('expected a PricingError');
}

describe('resolveUnitPrice', () => {
  it('uses the original price when there is no sale', () => {
    expect(resolveUnitPrice(variant({ id: 'a' }))).toEqual({
      unitPrice: 150000,
      originalUnitPrice: 150000,
    });
  });

  it('uses the sale price and keeps the original for display', () => {
    expect(resolveUnitPrice(variant({ id: 'a' }, { salePrice: 120000 }))).toEqual({
      unitPrice: 120000,
      originalUnitPrice: 150000,
    });
  });

  it('lets a variant price override both product prices (D-04)', () => {
    expect(resolveUnitPrice(variant({ id: 'a', price: 170000 }, { salePrice: 120000 }))).toEqual({
      unitPrice: 170000,
      originalUnitPrice: 170000,
    });
  });

  it('never charges more than the original price', () => {
    expect(resolveUnitPrice(variant({ id: 'a' }, { salePrice: 999999 })).unitPrice).toBe(150000);
  });

  it('rejects non-integer money', () => {
    expect(() => resolveUnitPrice(variant({ id: 'a', price: 10.5 }))).toThrow(RangeError);
  });
});

describe('normaliseLines', () => {
  it('merges repeated variants', () => {
    expect(
      normaliseLines(
        [
          { variantId: 'a', qty: 2 },
          { variantId: 'a', qty: 1 },
          { variantId: 'b', qty: 1 },
        ],
        settings,
      ),
    ).toEqual([
      { variantId: 'a', qty: 3 },
      { variantId: 'b', qty: 1 },
    ]);
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects quantity %s', (qty) => {
    expect(errorCode(() => normaliseLines([{ variantId: 'a', qty }], settings))).toBe(
      'INVALID_QUANTITY',
    );
  });

  it('enforces the per-variant limit after merging', () => {
    expect(
      errorCode(() =>
        normaliseLines(
          [
            { variantId: 'a', qty: 3 },
            { variantId: 'a', qty: 3 },
          ],
          settings,
        ),
      ),
    ).toBe('QUANTITY_LIMIT_EXCEEDED');
  });

  it('enforces the per-order item limit', () => {
    const lines = ['a', 'b', 'c', 'd', 'e'].map((variantId) => ({ variantId, qty: 5 }));
    expect(errorCode(() => normaliseLines(lines, settings))).toBe('ORDER_ITEM_LIMIT_EXCEEDED');
  });

  it('rejects an empty cart', () => {
    expect(errorCode(() => normaliseLines([], settings))).toBe('EMPTY_CART');
  });
});

describe('calculateDeliveryFee', () => {
  it('uses the district rule over the default', () => {
    expect(calculateDeliveryFee(100000, DHAKA, rules, null)).toBe(6000);
  });

  it('picks the highest minimum order value reached', () => {
    expect(calculateDeliveryFee(299999, DHAKA, rules, null)).toBe(6000);
    expect(calculateDeliveryFee(300000, DHAKA, rules, null)).toBe(3000);
  });

  it('falls back to the default rule for other districts', () => {
    expect(calculateDeliveryFee(100000, CHATTOGRAM, rules, null)).toBe(12000);
  });

  it('is free at or above the threshold', () => {
    expect(calculateDeliveryFee(499999, CHATTOGRAM, rules, 500000)).toBe(12000);
    expect(calculateDeliveryFee(500000, CHATTOGRAM, rules, 500000)).toBe(0);
  });

  it('ignores inactive rules', () => {
    const onlyInactive = [{ districtId: DHAKA, minOrderValue: 0, fee: 1, isActive: false }];
    expect(errorCode(() => calculateDeliveryFee(100, DHAKA, onlyInactive, null))).toBe(
      'DELIVERY_UNAVAILABLE',
    );
  });

  it('fails when no rule applies', () => {
    expect(errorCode(() => calculateDeliveryFee(100, DHAKA, [], null))).toBe(
      'DELIVERY_UNAVAILABLE',
    );
  });
});

describe('quote', () => {
  const variants = new Map<string, PricingVariant>([
    ['a', variant({ id: 'a' }, { salePrice: 120000 })],
    ['b', variant({ id: 'b', price: 200000 })],
    ['draft', variant({ id: 'draft' }, { status: 'DRAFT' })],
    ['off', variant({ id: 'off', isActive: false })],
  ]);

  it('calculates lines, subtotal, delivery and total on the server', () => {
    const result = quote({
      lines: [
        { variantId: 'a', qty: 2 },
        { variantId: 'b', qty: 1 },
      ],
      variants,
      districtId: CHATTOGRAM,
      deliveryRules: rules,
      settings,
    });
    expect(result.lines.map((l) => [l.variantId, l.unitPrice, l.lineTotal])).toEqual([
      ['a', 120000, 240000],
      ['b', 200000, 200000],
    ]);
    expect(result).toMatchObject({
      itemCount: 3,
      subtotal: 440000,
      discountTotal: 0,
      deliveryFee: 12000,
      total: 452000,
    });
  });

  it('ignores any price a client might send', () => {
    const tampered = [{ variantId: 'a', qty: 1, unitPrice: 1, price: 1, total: 1 }];
    const result = quote({
      lines: tampered,
      variants,
      districtId: DHAKA,
      deliveryRules: rules,
      settings,
    });
    expect(result.lines[0]?.unitPrice).toBe(120000);
    expect(result.total).toBe(126000);
  });

  it.each(['draft', 'off', 'missing'])('rejects unavailable variant %s', (variantId) => {
    expect(
      errorCode(() =>
        quote({
          lines: [{ variantId, qty: 1 }],
          variants,
          districtId: DHAKA,
          deliveryRules: rules,
          settings,
        }),
      ),
    ).toBe('ITEM_UNAVAILABLE');
  });

  it('applies free delivery after discounts', () => {
    const result = quote({
      lines: [{ variantId: 'b', qty: 3 }],
      variants,
      districtId: CHATTOGRAM,
      deliveryRules: rules,
      settings: { ...settings, freeDeliveryThreshold: 600000 },
    });
    expect(result.deliveryFee).toBe(0);
    expect(result.total).toBe(600000);
  });
});
