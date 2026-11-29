import { describe, expect, it } from 'vitest';

import { applyOffers, type LiveOffer, type OfferLine } from '../../src/domain/offers.js';
import { quote, type PricingVariant } from '../../src/domain/pricing.js';

const offer = (rule: LiveOffer['rule'], productIds: string[], id = 'o1'): LiveOffer => ({
  id,
  slug: `offer-${id}`,
  title: `Offer ${id}`,
  rule,
  productIds,
});

const line = (key: string, productId: string, unitPrice: number, qty = 1): OfferLine => ({
  key,
  productId,
  unitPrice,
  qty,
});

const discountOf = (result: ReturnType<typeof applyOffers>, key: string) =>
  result.lines.get(key)?.discount ?? 0;

describe('percent off', () => {
  it('takes the percentage off every unit, rounded down to whole paisa', () => {
    const result = applyOffers(
      [line('a', 'p1', 150_000, 2), line('b', 'p2', 99_999), line('c', 'p3', 100_000)],
      [offer({ type: 'PERCENT_OFF', percentOff: 50 }, ['p1', 'p2'])],
    );
    expect(discountOf(result, 'a')).toBe(150_000);
    expect(discountOf(result, 'b')).toBe(49_999);
    expect(result.lines.has('c')).toBe(false);
    expect(result.applied).toEqual([
      { offerId: 'o1', slug: 'offer-o1', title: 'Offer o1', discount: 199_999 },
    ]);
  });
});

describe('buy X get Y', () => {
  const bogo = offer({ type: 'BOGO', buyQty: 1, getQty: 1, getPercentOff: 100 }, ['p1', 'p2']);

  it('gives the cheaper unit of each pair free, across products', () => {
    const result = applyOffers([line('a', 'p1', 200_000), line('b', 'p2', 150_000)], [bogo]);
    expect(discountOf(result, 'a')).toBe(0);
    expect(discountOf(result, 'b')).toBe(150_000);
  });

  it('needs full groups: 3 units get one free, 4 get two', () => {
    expect(
      applyOffers([line('a', 'p1', 100_000, 3)], [bogo]).applied[0]?.discount,
    ).toBe(100_000);
    expect(applyOffers([line('a', 'p1', 100_000, 4)], [bogo]).applied[0]?.discount).toBe(
      200_000,
    );
    expect(applyOffers([line('a', 'p1', 100_000, 1)], [bogo]).applied).toEqual([]);
  });

  it('supports "buy 2, get 1 at 50% off"', () => {
    const result = applyOffers(
      [line('a', 'p1', 300_000), line('b', 'p1', 200_000), line('c', 'p2', 100_000)],
      [offer({ type: 'BOGO', buyQty: 2, getQty: 1, getPercentOff: 50 }, ['p1', 'p2'])],
    );
    expect(discountOf(result, 'c')).toBe(50_000);
    expect(result.applied[0]?.discount).toBe(50_000);
  });
});

describe('bundles', () => {
  const bundle = offer({ type: 'BUNDLE', bundleSize: 2, bundlePrice: 250_000 }, ['p1', 'p2', 'p3']);

  it('prices two different products together and splits the saving by price', () => {
    const result = applyOffers([line('a', 'p1', 180_000), line('b', 'p2', 120_000)], [bundle]);
    // 300,000 - 250,000 = 50,000 saved: 30,000 on the dearer, 20,000 on the cheaper.
    expect(discountOf(result, 'a')).toBe(30_000);
    expect(discountOf(result, 'b')).toBe(20_000);
  });

  it('never bundles two units of the same product', () => {
    expect(applyOffers([line('a', 'p1', 180_000, 2)], [bundle]).applied).toEqual([]);
  });

  it('forms as many bundles as there are different products, dearest first', () => {
    const result = applyOffers(
      [line('a', 'p1', 200_000, 2), line('b', 'p2', 150_000, 2), line('c', 'p3', 100_000)],
      [bundle],
    );
    // Bundles: (p1 200k + p2 150k) twice = 100k saved each; p3 is left alone.
    expect(result.applied[0]?.discount).toBe(200_000);
    expect(result.lines.has('c')).toBe(false);
  });

  it('skips a bundle that would cost more than buying separately', () => {
    const cheap = applyOffers([line('a', 'p1', 100_000), line('b', 'p2', 100_000)], [bundle]);
    expect(cheap.applied).toEqual([]);
  });

  it('gives the rounding remainder to the dearest unit, so the total is exact', () => {
    const three = offer({ type: 'BUNDLE', bundleSize: 3, bundlePrice: 100_000 }, [
      'p1',
      'p2',
      'p3',
    ]);
    const result = applyOffers(
      [line('a', 'p1', 50_001), line('b', 'p2', 50_000), line('c', 'p3', 33_333)],
      [three],
    );
    const total = ['a', 'b', 'c'].reduce((sum, key) => sum + discountOf(result, key), 0);
    expect(total).toBe(50_001 + 50_000 + 33_333 - 100_000);
  });
});

describe('several offers', () => {
  it('lets a product count in one offer only (the earlier one wins)', () => {
    const result = applyOffers(
      [line('a', 'p1', 100_000)],
      [
        offer({ type: 'PERCENT_OFF', percentOff: 10 }, ['p1'], 'first'),
        offer({ type: 'PERCENT_OFF', percentOff: 50 }, ['p1'], 'second'),
      ],
    );
    expect(result.lines.get('a')).toEqual({
      discount: 10_000,
      offerId: 'first',
      offerTitle: 'Offer first',
    });
  });
});

describe('quote with offers', () => {
  const variant = (id: string, productId: string, price: number): PricingVariant => ({
    id,
    sku: id.toUpperCase(),
    size: 'M',
    colour: 'Blue',
    price: null,
    isActive: true,
    product: {
      id: productId,
      name: productId,
      status: 'PUBLISHED',
      originalPrice: price,
      salePrice: null,
    },
  });

  it('keeps the subtotal before discounts and takes the discount off the total', () => {
    const priced = quote({
      lines: [{ variantId: 'v1', qty: 2 }],
      variants: new Map([['v1', variant('v1', 'p1', 150_000)]]),
      districtId: 1,
      deliveryRules: [{ districtId: null, minOrderValue: 0, fee: 13_000, isActive: true }],
      settings: { maxQtyPerVariant: 10, maxItemsPerOrder: 20, freeDeliveryThreshold: null },
      offers: [offer({ type: 'BOGO', buyQty: 1, getQty: 1, getPercentOff: 100 }, ['p1'])],
    });
    expect(priced).toMatchObject({
      subtotal: 300_000,
      discountTotal: 150_000,
      deliveryFee: 13_000,
      total: 163_000,
    });
    expect(priced.lines[0]).toMatchObject({
      discount: 150_000,
      lineTotal: 150_000,
      offerId: 'o1',
      offerTitle: 'Offer o1',
    });
  });

  it('decides free delivery on the amount after discounts', () => {
    const priced = quote({
      lines: [{ variantId: 'v1', qty: 1 }],
      variants: new Map([['v1', variant('v1', 'p1', 300_000)]]),
      districtId: 1,
      deliveryRules: [{ districtId: null, minOrderValue: 0, fee: 13_000, isActive: true }],
      settings: { maxQtyPerVariant: 10, maxItemsPerOrder: 20, freeDeliveryThreshold: 250_000 },
      offers: [offer({ type: 'PERCENT_OFF', percentOff: 50 }, ['p1'])],
    });
    expect(priced.deliveryFee).toBe(13_000);
    expect(priced.total).toBe(150_000 + 13_000);
  });
});
