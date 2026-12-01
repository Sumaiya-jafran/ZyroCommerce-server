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
      { variantId: 'a', key: 'a', qty: 3 },
      { variantId: 'b', key: 'b', qty: 1 },
    ]);
  });

  it('keeps printed lines apart but counts them toward one size limit', () => {
    const lines = normaliseLines(
      [
        { variantId: 'a', key: 'a', qty: 2 },
        { variantId: 'a', key: 'a#MESSI|10', qty: 2 },
      ],
      settings,
    );
    expect(lines).toHaveLength(2);
    expect(
      errorCode(() =>
        normaliseLines(
          [
            { variantId: 'a', key: 'a', qty: 3 },
            { variantId: 'a', key: 'a#MESSI|10', qty: 3 },
          ],
          settings,
        ),
      ),
    ).toBe('QUANTITY_LIMIT_EXCEEDED');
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

describe('quote with name and number printing (R2-3)', () => {
  const print = { enabled: true, price: 30000, nameMaxLength: 12, numberMax: 99 };
  const variants = new Map<string, PricingVariant>([
    ['p', variant({ id: 'p' }, { print })],
    ['plain', variant({ id: 'plain' })],
  ]);
  const base = { variants, districtId: CHATTOGRAM, deliveryRules: rules, settings };

  it('adds the printing price per item and keeps printed lines apart', () => {
    const result = quote({
      ...base,
      lines: [
        { variantId: 'p', qty: 1 },
        { variantId: 'p', qty: 2, print: { name: ' messi ', number: 10 } },
        { variantId: 'p', qty: 1, print: { name: 'MESSI', number: 10 } },
      ],
    });
    expect(result.lines.map((l) => [l.key, l.qty, l.printFee, l.lineTotal])).toEqual([
      ['p', 1, 0, 150000],
      ['p#MESSI|10', 3, 90000, 540000],
    ]);
    expect(result.lines[1]?.print).toEqual({ name: 'MESSI', number: 10 });
    expect(result.subtotal).toBe(690000);
    expect(result.total).toBe(702000);
  });

  it('never lets an offer discount the printing price', () => {
    const result = quote({
      ...base,
      lines: [{ variantId: 'p', qty: 1, print: { number: 7 } }],
      offers: [
        {
          id: 'o',
          slug: 'half',
          title: 'Half price',
          rule: { type: 'PERCENT_OFF', percentOff: 50 },
          productIds: ['P-p'],
        },
      ],
    });
    expect(result.lines[0]).toMatchObject({ discount: 75000, printFee: 30000, lineTotal: 105000 });
  });

  it('refuses printing on a product without it, and prints that break the limits', () => {
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return (error as { code?: string }).code;
      }
      return null;
    };
    expect(
      code(() => quote({ ...base, lines: [{ variantId: 'plain', qty: 1, print: { number: 9 } }] })),
    ).toBe('PRINT_NOT_OFFERED');
    expect(
      code(() =>
        quote({ ...base, lines: [{ variantId: 'p', qty: 1, print: { name: 'ABCDEFGHIJKLM' } }] }),
      ),
    ).toBe('PRINT_NAME_TOO_LONG');
    expect(
      code(() => quote({ ...base, lines: [{ variantId: 'p', qty: 1, print: { number: 100 } }] })),
    ).toBe('INVALID_PRINT_NUMBER');
  });
});
