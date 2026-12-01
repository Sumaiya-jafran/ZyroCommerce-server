/**
 * Server-side price calculation (build rule 3: the server calculates every price, discount and
 * delivery fee; any client-sent price is ignored). Pure functions: callers load products,
 * variants, delivery rules and settings from the database and pass them in.
 * All amounts are integers in paisa.
 */
import { AppError } from '../lib/errors.js';

import { couponDiscount, type CouponRule } from './coupons.js';
import { applyOffers, type AppliedOffer, type LiveOffer } from './offers.js';
import {
  normalisePrint,
  printKey,
  type Print,
  type PrintRequest,
  type PrintSettings,
} from './printing.js';

export interface PricingProduct {
  id: string;
  name: string;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  originalPrice: number;
  salePrice: number | null;
  /** Name and number printing (R2-3); printing is off when left out. */
  print?: PrintSettings | undefined;
}

export interface PricingVariant {
  id: string;
  sku: string;
  size: string;
  colour: string;
  /** Per-variant price; when set it overrides the product's original and sale price (D-04). */
  price: number | null;
  isActive: boolean;
  product: PricingProduct;
}

export interface RequestedLine {
  variantId: string;
  qty: number;
  /** A name and/or number to print (R2-3). Checked against the product's printing settings. */
  print?: PrintRequest | null | undefined;
}

export interface DeliveryRuleInput {
  /** null = default rule for districts with no rule of their own. */
  districtId: number | null;
  minOrderValue: number;
  fee: number;
  isActive: boolean;
}

export interface PricingSettings {
  maxQtyPerVariant: number;
  maxItemsPerOrder: number;
  /** Merchandise total (after discounts) at or above which delivery is free; null = never free. */
  freeDeliveryThreshold: number | null;
}

export interface PricedLine {
  /** Unique per line: the variant id, plus the print when there is one. */
  key: string;
  variantId: string;
  productId: string;
  productName: string;
  sku: string;
  size: string;
  colour: string;
  qty: number;
  originalUnitPrice: number;
  unitPrice: number;
  discount: number;
  /** The offer behind the discount, if any (A-97). */
  offerId: string | null;
  offerTitle: string | null;
  /** What is printed on every item of this line (R2-3); null for a plain jersey. */
  print: Print | null;
  /** Printing price per item at the time of pricing. */
  printUnitPrice: number;
  /** printUnitPrice x qty. Offers and line discounts never reduce it. */
  printFee: number;
  lineTotal: number;
}

export interface PriceQuote {
  lines: PricedLine[];
  itemCount: number;
  /** Before discounts: unit prices times quantities plus print fees. */
  subtotal: number;
  /** Offer savings on the lines plus the coupon. */
  discountTotal: number;
  /** Offers that took money off, with how much each saved. */
  offers: AppliedOffer[];
  /** The coupon and what it took off (A-102); null when none was given. */
  coupon: { id: string; code: string; discount: number } | null;
  deliveryFee: number;
  total: number;
}

export class PricingError extends AppError {
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(422, code, message, details);
    this.name = 'PricingError';
  }
}

function assertMoney(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer number of paisa`);
  }
}

/** The price a customer pays for one unit, and the "was" price to show beside it. */
export function resolveUnitPrice(variant: PricingVariant): {
  unitPrice: number;
  originalUnitPrice: number;
} {
  if (variant.price !== null) {
    assertMoney(variant.price, 'Variant price');
    return { unitPrice: variant.price, originalUnitPrice: variant.price };
  }
  const { originalPrice, salePrice } = variant.product;
  assertMoney(originalPrice, 'Original price');
  if (salePrice !== null) {
    assertMoney(salePrice, 'Sale price');
    // The database also enforces salePrice <= originalPrice; never charge more than the original.
    return { unitPrice: Math.min(salePrice, originalPrice), originalUnitPrice: originalPrice };
  }
  return { unitPrice: originalPrice, originalUnitPrice: originalPrice };
}

/**
 * Merges repeated lines (same `key`, or the same variant when there is no key) and checks the
 * quantity limits (A-16). The per-size limit counts every line of a variant together, so a size
 * printed with two different names still counts as one size.
 */
export function normaliseLines<T extends RequestedLine & { key?: string }>(
  lines: readonly T[],
  settings: PricingSettings,
): (T & { key: string })[] {
  if (lines.length === 0) throw new PricingError('EMPTY_CART', 'The cart is empty');
  const merged = new Map<string, T & { key: string }>();
  for (const line of lines) {
    if (!Number.isSafeInteger(line.qty) || line.qty < 1) {
      throw new PricingError(
        'INVALID_QUANTITY',
        'Each quantity must be a whole number of at least 1',
        {
          variantId: line.variantId,
        },
      );
    }
    const key = line.key ?? line.variantId;
    const existing = merged.get(key);
    merged.set(key, { ...line, key, qty: (existing?.qty ?? 0) + line.qty });
  }
  const perVariant = new Map<string, number>();
  for (const line of merged.values()) {
    perVariant.set(line.variantId, (perVariant.get(line.variantId) ?? 0) + line.qty);
  }
  let itemCount = 0;
  for (const [variantId, qty] of perVariant) {
    if (qty > settings.maxQtyPerVariant) {
      throw new PricingError(
        'QUANTITY_LIMIT_EXCEEDED',
        `You can buy at most ${settings.maxQtyPerVariant} of one size and colour`,
        { variantId, max: settings.maxQtyPerVariant },
      );
    }
    itemCount += qty;
  }
  if (itemCount > settings.maxItemsPerOrder) {
    throw new PricingError(
      'ORDER_ITEM_LIMIT_EXCEEDED',
      `An order can have at most ${settings.maxItemsPerOrder} items`,
      { max: settings.maxItemsPerOrder },
    );
  }
  return [...merged.values()];
}

/** The line key used by carts and orders: the variant id, plus the print when there is one. */
export function lineKey(variantId: string, print: Print | null): string {
  const key = printKey(print);
  return key === '' ? variantId : `${variantId}#${key}`;
}

/**
 * Delivery fee for a district (A-15): district rules win over the default rule; among the
 * applicable rules, the one with the highest minimum order value that the order reaches is used.
 * Free above the threshold.
 */
export function calculateDeliveryFee(
  merchandiseTotal: number,
  districtId: number,
  rules: readonly DeliveryRuleInput[],
  freeDeliveryThreshold: number | null,
): number {
  assertMoney(merchandiseTotal, 'Merchandise total');
  if (freeDeliveryThreshold !== null && merchandiseTotal >= freeDeliveryThreshold) return 0;

  const active = rules.filter((rule) => rule.isActive);
  const districtRules = active.filter((rule) => rule.districtId === districtId);
  const candidates =
    districtRules.length > 0 ? districtRules : active.filter((r) => r.districtId === null);
  const reached = candidates
    .filter((rule) => merchandiseTotal >= rule.minOrderValue)
    .sort((a, b) => b.minOrderValue - a.minOrderValue);
  const rule = reached[0];
  if (!rule) {
    throw new PricingError('DELIVERY_UNAVAILABLE', 'Delivery is not available to this district', {
      districtId,
    });
  }
  assertMoney(rule.fee, 'Delivery fee');
  return rule.fee;
}

export interface QuoteInput {
  lines: readonly RequestedLine[];
  /** Variants loaded by id from the database. Missing ids are treated as unavailable. */
  variants: ReadonlyMap<string, PricingVariant>;
  districtId: number;
  deliveryRules: readonly DeliveryRuleInput[];
  settings: PricingSettings;
  /** Live offers (A-97); none when left out. */
  offers?: readonly LiveOffer[];
  /** A coupon the caller has already checked may be used (A-102). */
  coupon?: { id: string; code: string; rule: CouponRule } | undefined;
}

const PRINTING_OFF: PrintSettings = { enabled: false, price: 0, nameMaxLength: 0, numberMax: 0 };

const taka = (paisa: number) =>
  `৳${(paisa / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

export function quote(input: QuoteInput): PriceQuote {
  // Each line's print is checked against its product first, so that the same print typed two
  // ways ("messi" and "MESSI ") ends up on one line.
  const keyed = input.lines.map((line) => {
    const variant = input.variants.get(line.variantId);
    if (!variant?.isActive || variant.product.status !== 'PUBLISHED') {
      throw new PricingError('ITEM_UNAVAILABLE', 'An item in the cart is no longer available', {
        variantId: line.variantId,
      });
    }
    const print = normalisePrint(variant.product.print ?? PRINTING_OFF, line.print);
    return {
      variantId: line.variantId,
      qty: line.qty,
      variant,
      print,
      key: lineKey(line.variantId, print),
    };
  });
  const requested = normaliseLines(keyed, input.settings);

  const base = requested.map(({ variant, qty, print, key }) => {
    const printUnitPrice = print ? (variant.product.print?.price ?? 0) : 0;
    assertMoney(printUnitPrice, 'Printing price');
    return { key, variant, qty, print, printUnitPrice, ...resolveUnitPrice(variant) };
  });

  const discounts = applyOffers(
    base.map(({ key, variant, qty, unitPrice }) => ({
      key,
      productId: variant.product.id,
      unitPrice,
      qty,
    })),
    input.offers ?? [],
  );

  const lines: PricedLine[] = base.map(
    ({ key, variant, qty, print, printUnitPrice, unitPrice, originalUnitPrice }) => {
      const offer = discounts.lines.get(key);
      const discount = offer?.discount ?? 0;
      const printFee = printUnitPrice * qty;
      return {
        key,
        variantId: variant.id,
        productId: variant.product.id,
        productName: variant.product.name,
        sku: variant.sku,
        size: variant.size,
        colour: variant.colour,
        qty,
        originalUnitPrice,
        unitPrice,
        discount,
        offerId: offer?.offerId ?? null,
        offerTitle: offer?.offerTitle ?? null,
        print,
        printUnitPrice,
        printFee,
        lineTotal: unitPrice * qty + printFee - discount,
      };
    },
  );

  const subtotal = lines.reduce((sum, line) => sum + line.unitPrice * line.qty + line.printFee, 0);
  const offerDiscount = lines.reduce((sum, line) => sum + line.discount, 0);
  let coupon: PriceQuote['coupon'] = null;
  if (input.coupon) {
    const outcome = couponDiscount(input.coupon.rule, subtotal - offerDiscount);
    if (outcome.shortBy !== null) {
      throw new PricingError(
        'COUPON_MIN_ORDER',
        `Add ${taka(outcome.shortBy)} more to use the code ${input.coupon.code}`,
        { shortBy: outcome.shortBy },
      );
    }
    coupon = { id: input.coupon.id, code: input.coupon.code, discount: outcome.discount };
  }
  const discountTotal = offerDiscount + (coupon?.discount ?? 0);
  const merchandiseTotal = subtotal - discountTotal;
  const deliveryFee = calculateDeliveryFee(
    merchandiseTotal,
    input.districtId,
    input.deliveryRules,
    input.settings.freeDeliveryThreshold,
  );
  const total = subtotal + deliveryFee - discountTotal;
  if (!Number.isSafeInteger(total)) throw new RangeError('Order total is out of range');

  return {
    lines,
    itemCount: lines.reduce((sum, line) => sum + line.qty, 0),
    subtotal,
    discountTotal,
    offers: discounts.applied,
    coupon,
    deliveryFee,
    total,
  };
}
