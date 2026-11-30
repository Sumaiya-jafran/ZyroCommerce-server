/**
 * Carts (FR-05, D-05: kept in PostgreSQL). A guest cart is found by a random token in an
 * httpOnly cookie, stored only as a hash; a signed-in customer's cart is found by user id. When a
 * customer signs in with a guest cart, the guest items are merged into their cart.
 *
 * The cart holds variant ids and quantities only. Prices, availability and stock are read live
 * every time the cart is shown and again at checkout, so a cart never holds a stale price.
 */
import {
  calculateDeliveryFee,
  PricingError,
  resolveUnitPrice,
  type PricingSettings,
} from '../../domain/pricing.js';
import { couponDiscount } from '../../domain/coupons.js';
import { applyOffers, type AppliedOffer } from '../../domain/offers.js';
import { randomToken, sha256Hex } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import type { PrismaClient, Tx } from '../../lib/prisma.js';
import { stockStatus, type StockStatus } from '../catalog/service.js';
import {
  liveOfferOfProduct,
  loadLiveOffers,
  toOfferSummary,
  type OfferSummary,
} from '../offers/live.js';
import { getDeliverySettings, getPricingSettings } from '../settings/service.js';
import {
  checkCoupon,
  couponError,
  couponProblemMessage,
  couponRuleOf,
  normaliseCouponCode,
  type CouponProblem,
} from '../coupons/rules.js';

/** Carts not touched for this long are ignored and later deleted. */
export const CART_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface CartOwner {
  userId: string | null;
  /** Raw token from the guest cookie, if any. */
  guestToken: string | null;
}

export type LineIssue = 'UNAVAILABLE' | 'OUT_OF_STOCK' | 'NOT_ENOUGH_STOCK';

export interface CartLine {
  variantId: string;
  productName: string;
  productSlug: string;
  size: string;
  colour: string;
  image: { url: string; altText: string } | null;
  qty: number;
  unitPrice: number;
  originalUnitPrice: number;
  /** Taken off this line by a live offer (A-97). */
  discount: number;
  /** unitPrice x qty - discount. */
  lineTotal: number;
  /** The live offer this product is part of, even before it takes anything off. */
  offer: OfferSummary | null;
  stockStatus: StockStatus;
  /** Set when this line cannot be ordered as it is; checkout is blocked until it is fixed. */
  issue: LineIssue | null;
}

export interface CartView {
  lines: CartLine[];
  itemCount: number;
  /** Sum of lines without an issue, before offers. */
  subtotal: number;
  /** Offer savings on those lines plus the coupon. */
  discountTotal: number;
  offers: AppliedOffer[];
  /** The coupon code entered, if any, and whether it takes anything off now (A-102). */
  coupon: CartCoupon | null;
  /** Only when a district was given and the cart can be checked out. */
  deliveryFee: number | null;
  total: number | null;
  freeDeliveryThreshold: number | null;
  limits: { maxQtyPerVariant: number; maxItemsPerOrder: number };
  /** False when the cart is empty, a line has an issue, or a limit is exceeded. */
  canCheckout: boolean;
}

export interface CartCoupon {
  code: string;
  discount: number;
  /** Why it takes nothing off right now; checkout refuses the order until it is fixed or removed. */
  problem: CouponProblem | 'MIN_ORDER' | null;
  message: string | null;
  /** With MIN_ORDER: how much more to add. */
  shortBy: number | null;
}

const cartError = (code: string, message: string, details?: Record<string, unknown>) =>
  new AppError(422, code, message, details);

function expiry(now: Date): Date {
  return new Date(now.getTime() + CART_TTL_MS);
}

/** Finds the caller's live cart id. Expired carts count as missing. */
async function findCartId(db: PrismaClient | Tx, owner: CartOwner, now: Date) {
  const where = owner.userId
    ? { userId: owner.userId }
    : owner.guestToken
      ? { guestTokenHash: sha256Hex(owner.guestToken) }
      : null;
  if (!where) return null;
  const cart = await db.cart.findUnique({ where, select: { id: true, expiresAt: true } });
  if (!cart || cart.expiresAt <= now) return null;
  return cart.id;
}

export interface ResolvedCart {
  cartId: string | null;
  /** True when the guest cookie should be cleared (merged into the account, or stale). */
  clearGuestCookie: boolean;
}

/**
 * Finds the cart for this request. A signed-in customer who still carries a guest cookie gets
 * the guest items merged into their own cart (each quantity capped at the per-variant limit),
 * and the guest cart is deleted.
 */
export async function resolveCart(
  prisma: PrismaClient,
  owner: CartOwner,
  now: Date,
): Promise<ResolvedCart> {
  if (!owner.userId || !owner.guestToken) {
    const cartId = await findCartId(prisma, owner, now);
    return { cartId, clearGuestCookie: owner.guestToken !== null && cartId === null };
  }
  const userId = owner.userId;
  const guestHash = sha256Hex(owner.guestToken);
  const cartId = await prisma.$transaction(async (tx) => {
    const guest = await tx.cart.findUnique({
      where: { guestTokenHash: guestHash },
      include: { items: true },
    });
    let userCart = await tx.cart.findUnique({ where: { userId }, include: { items: true } });
    if (!guest || guest.expiresAt <= now || guest.items.length === 0) {
      if (guest) await tx.cart.delete({ where: { id: guest.id } });
      return userCart && userCart.expiresAt > now ? userCart.id : null;
    }
    const { maxQtyPerVariant } = await getPricingSettings(tx);
    if (!userCart || userCart.expiresAt <= now) {
      if (userCart) await tx.cart.delete({ where: { id: userCart.id } });
      userCart = await tx.cart.create({
        data: { userId, expiresAt: expiry(now) },
        include: { items: true },
      });
    }
    const existing = new Map(userCart.items.map((item) => [item.variantId, item.qty]));
    for (const item of guest.items) {
      const qty = Math.min((existing.get(item.variantId) ?? 0) + item.qty, maxQtyPerVariant);
      await tx.cartItem.upsert({
        where: { cartId_variantId: { cartId: userCart.id, variantId: item.variantId } },
        create: { cartId: userCart.id, variantId: item.variantId, qty },
        update: { qty },
      });
    }
    await tx.cart.update({
      where: { id: userCart.id },
      data: {
        expiresAt: expiry(now),
        // A code entered as a guest comes along unless the account's cart already has one.
        ...(guest.couponCode && !userCart.couponCode ? { couponCode: guest.couponCode } : {}),
      },
    });
    await tx.cart.delete({ where: { id: guest.id } });
    return userCart.id;
  });
  return { cartId, clearGuestCookie: true };
}

export interface MutationResult {
  cartId: string;
  /** A new guest token to set as the cookie, when a guest cart was just created. */
  newGuestToken: string | null;
}

/** Locks the cart row so concurrent changes to one cart run one after another. */
async function lockCart(tx: Tx, cartId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "Cart" WHERE "id" = ${cartId}::uuid FOR UPDATE`;
}

async function loadOrCreate(
  tx: Tx,
  owner: CartOwner,
  existingId: string | null,
  now: Date,
): Promise<MutationResult> {
  if (existingId) {
    await lockCart(tx, existingId);
    await tx.cart.update({ where: { id: existingId }, data: { expiresAt: expiry(now) } });
    return { cartId: existingId, newGuestToken: null };
  }
  if (owner.userId) {
    // A stale (expired) cart may still hold the unique user id; its items are not kept.
    await tx.cart.deleteMany({ where: { userId: owner.userId, expiresAt: { lte: now } } });
    const cart = await tx.cart.upsert({
      where: { userId: owner.userId },
      create: { userId: owner.userId, expiresAt: expiry(now) },
      update: { expiresAt: expiry(now) },
    });
    await lockCart(tx, cart.id);
    return { cartId: cart.id, newGuestToken: null };
  }
  if (owner.guestToken) {
    await tx.cart.deleteMany({ where: { guestTokenHash: sha256Hex(owner.guestToken) } });
  }
  const token = randomToken();
  const cart = await tx.cart.create({
    data: { guestTokenHash: sha256Hex(token), expiresAt: expiry(now) },
  });
  return { cartId: cart.id, newGuestToken: token };
}

/** Checks a requested quantity for one variant against availability, stock and the limits. */
async function checkQuantity(
  tx: Tx,
  cartId: string,
  variantId: string,
  qty: number,
  settings: PricingSettings,
): Promise<void> {
  const variant = await tx.productVariant.findUnique({
    where: { id: variantId },
    select: { isActive: true, stockQty: true, product: { select: { status: true } } },
  });
  if (!variant?.isActive || variant.product.status !== 'PUBLISHED') {
    throw cartError('ITEM_UNAVAILABLE', 'This item is no longer available');
  }
  if (qty > settings.maxQtyPerVariant) {
    throw cartError(
      'QUANTITY_LIMIT_EXCEEDED',
      `You can buy at most ${String(settings.maxQtyPerVariant)} of one size and colour`,
      { max: settings.maxQtyPerVariant },
    );
  }
  if (variant.stockQty <= 0) throw cartError('OUT_OF_STOCK', 'This size is sold out');
  if (variant.stockQty < qty) {
    throw cartError('NOT_ENOUGH_STOCK', 'We do not have that many in stock');
  }
  const others = await tx.cartItem.aggregate({
    where: { cartId, variantId: { not: variantId } },
    _sum: { qty: true },
  });
  if ((others._sum.qty ?? 0) + qty > settings.maxItemsPerOrder) {
    throw cartError(
      'ORDER_ITEM_LIMIT_EXCEEDED',
      `An order can have at most ${String(settings.maxItemsPerOrder)} items`,
      { max: settings.maxItemsPerOrder },
    );
  }
}

/** Adds `qty` of a variant (on top of what is already in the cart). */
export async function addItem(
  prisma: PrismaClient,
  owner: CartOwner,
  existingId: string | null,
  input: { variantId: string; qty: number },
  now: Date,
): Promise<MutationResult> {
  return prisma.$transaction(async (tx) => {
    const result = await loadOrCreate(tx, owner, existingId, now);
    const settings = await getPricingSettings(tx);
    const current = await tx.cartItem.findUnique({
      where: { cartId_variantId: { cartId: result.cartId, variantId: input.variantId } },
      select: { qty: true },
    });
    const qty = (current?.qty ?? 0) + input.qty;
    await checkQuantity(tx, result.cartId, input.variantId, qty, settings);
    await tx.cartItem.upsert({
      where: { cartId_variantId: { cartId: result.cartId, variantId: input.variantId } },
      create: { cartId: result.cartId, variantId: input.variantId, qty },
      update: { qty },
    });
    return result;
  });
}

/** Sets a line's quantity. Lowering a quantity is always allowed, so a shopper can fix a line. */
export async function setItemQty(
  prisma: PrismaClient,
  cartId: string | null,
  input: { variantId: string; qty: number },
  now: Date,
): Promise<void> {
  if (!cartId) throw new AppError(404, 'NOT_IN_CART', 'This item is not in your cart');
  await prisma.$transaction(async (tx) => {
    await lockCart(tx, cartId);
    const current = await tx.cartItem.findUnique({
      where: { cartId_variantId: { cartId, variantId: input.variantId } },
      select: { qty: true },
    });
    if (!current) throw new AppError(404, 'NOT_IN_CART', 'This item is not in your cart');
    if (input.qty > current.qty) {
      await checkQuantity(tx, cartId, input.variantId, input.qty, await getPricingSettings(tx));
    }
    await tx.cartItem.update({
      where: { cartId_variantId: { cartId, variantId: input.variantId } },
      data: { qty: input.qty },
    });
    await tx.cart.update({ where: { id: cartId }, data: { expiresAt: expiry(now) } });
  });
}

export async function removeItem(
  prisma: PrismaClient,
  cartId: string | null,
  variantId: string,
): Promise<void> {
  if (!cartId) return;
  await prisma.cartItem.deleteMany({ where: { cartId, variantId } });
}

const lineInclude = (now: Date) => ({
  variant: {
    include: {
      product: {
        include: {
          images: {
            orderBy: [{ isPrimary: 'desc' as const }, { sortOrder: 'asc' as const }],
            take: 1,
          },
          offers: liveOfferOfProduct(now),
        },
      },
    },
  },
});

/**
 * The cart as the shopper should see it now: live prices, stock status and any problems. With a
 * district id it also works out the delivery fee and total, exactly as checkout will.
 */
export async function viewCart(
  db: PrismaClient | Tx,
  cartId: string | null,
  now: Date,
  districtId?: number,
): Promise<CartView> {
  const settings = await getPricingSettings(db);
  const limits = {
    maxQtyPerVariant: settings.maxQtyPerVariant,
    maxItemsPerOrder: settings.maxItemsPerOrder,
  };
  const items = cartId
    ? await db.cartItem.findMany({
        where: { cartId },
        include: lineInclude(now),
        orderBy: { id: 'asc' },
      })
    : [];

  const productIds = new Map(items.map((item) => [item.variantId, item.variant.productId]));
  const lines: CartLine[] = items.map((item) => {
    const { variant } = item;
    const { product } = variant;
    const price = resolveUnitPrice({ ...variant, product });
    const status = stockStatus(variant.stockQty, variant.lowStockThreshold);
    let issue: LineIssue | null = null;
    if (!variant.isActive || product.status !== 'PUBLISHED') issue = 'UNAVAILABLE';
    else if (variant.stockQty <= 0) issue = 'OUT_OF_STOCK';
    else if (variant.stockQty < item.qty) issue = 'NOT_ENOUGH_STOCK';
    const image = product.images[0];
    return {
      variantId: variant.id,
      productName: product.name,
      productSlug: product.slug,
      size: variant.size,
      colour: variant.colour,
      image: image ? { url: image.url, altText: image.altText } : null,
      qty: item.qty,
      unitPrice: price.unitPrice,
      originalUnitPrice: price.originalUnitPrice,
      discount: 0,
      lineTotal: price.unitPrice * item.qty,
      offer: product.offers[0] ? toOfferSummary(product.offers[0].offer) : null,
      stockStatus: status,
      issue,
    };
  });

  const ok = lines.filter((line) => line.issue === null);
  const subtotal = ok.reduce((sum, line) => sum + line.lineTotal, 0);
  // Offers only count lines that can be ordered, exactly as checkout prices them.
  const offerResult = applyOffers(
    ok.map((line) => ({
      key: line.variantId,
      productId: productIds.get(line.variantId) ?? '',
      unitPrice: line.unitPrice,
      qty: line.qty,
    })),
    ok.length > 0 ? await loadLiveOffers(db, now) : [],
  );
  for (const line of ok) {
    const discount = offerResult.lines.get(line.variantId)?.discount ?? 0;
    line.discount = discount;
    line.lineTotal -= discount;
  }
  const offerDiscount = offerResult.applied.reduce((sum, offer) => sum + offer.discount, 0);

  // The coupon applies after offers (Q-38). Its per-customer limit is checked here only for
  // signed-in shoppers; checkout checks it again by phone number.
  let coupon: CartCoupon | null = null;
  const cart = cartId
    ? await db.cart.findUnique({
        where: { id: cartId },
        select: { couponCode: true, userId: true },
      })
    : null;
  if (cart?.couponCode) {
    const check = await checkCoupon(db, cart.couponCode, now, { phone: null, userId: cart.userId });
    coupon = { code: cart.couponCode, discount: 0, problem: null, message: null, shortBy: null };
    if (!check.ok) {
      coupon.problem = check.problem;
      coupon.message = couponProblemMessage(check.problem);
    } else if (ok.length > 0) {
      const outcome = couponDiscount(couponRuleOf(check.coupon), subtotal - offerDiscount);
      coupon.discount = outcome.discount;
      if (outcome.shortBy !== null) {
        coupon.problem = 'MIN_ORDER';
        coupon.shortBy = outcome.shortBy;
        coupon.message = `Add ৳${(outcome.shortBy / 100).toLocaleString('en-US')} more to use this code`;
      }
    }
  }
  const discountTotal = offerDiscount + (coupon?.discount ?? 0);
  const itemCount = lines.reduce((sum, line) => sum + line.qty, 0);
  const canCheckout =
    lines.length > 0 &&
    ok.length === lines.length &&
    itemCount <= settings.maxItemsPerOrder &&
    lines.every((line) => line.qty <= settings.maxQtyPerVariant);

  let deliveryFee: number | null = null;
  // A code that cannot be used must be fixed or removed before checkout.
  const ready = canCheckout && !coupon?.problem;
  if (districtId !== undefined && ready) {
    const delivery = await getDeliverySettings(db);
    try {
      deliveryFee = calculateDeliveryFee(
        subtotal - discountTotal,
        districtId,
        delivery.rules,
        delivery.freeDeliveryThreshold,
      );
    } catch (error) {
      if (!(error instanceof PricingError)) throw error;
    }
  }

  return {
    lines,
    itemCount,
    subtotal,
    discountTotal,
    offers: offerResult.applied,
    coupon,
    deliveryFee,
    total: deliveryFee === null ? null : subtotal - discountTotal + deliveryFee,
    freeDeliveryThreshold: settings.freeDeliveryThreshold,
    limits,
    canCheckout: ready,
  };
}

/** Puts a coupon code on the cart (A-102). Unknown, ended or used-up codes are refused. */
export async function applyCoupon(
  prisma: PrismaClient,
  cartId: string | null,
  rawCode: string,
  now: Date,
): Promise<void> {
  if (!cartId) throw cartError('EMPTY_CART', 'Add something to your cart before using a code');
  const cart = await prisma.cart.findUnique({ where: { id: cartId }, select: { userId: true } });
  const check = await checkCoupon(prisma, rawCode, now, {
    phone: null,
    userId: cart?.userId ?? null,
  });
  if (!check.ok) throw couponError(check.problem);
  await prisma.cart.update({
    where: { id: cartId },
    data: { couponCode: normaliseCouponCode(rawCode) },
  });
}

export async function removeCoupon(prisma: PrismaClient, cartId: string | null): Promise<void> {
  if (!cartId) return;
  await prisma.cart.update({ where: { id: cartId }, data: { couponCode: null } });
}
