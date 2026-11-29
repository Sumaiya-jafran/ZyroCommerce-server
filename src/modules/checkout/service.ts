/**
 * Checkout (FR-06, FR-07, FR-08; PRD guest checkout and inventory rules).
 *
 * One transaction does everything: claim the idempotency key, re-price the cart on the server,
 * check the block list, score risk, create the order with its purchase-time snapshot, reserve
 * stock atomically (D-03: COD stock is reserved at creation), and empty the cart. If any step
 * fails, nothing is kept and the shopper can try again with the same key.
 *
 * A repeated submit with the same key returns the first order instead of creating another.
 */
import type { Actor } from '../../domain/actor.js';
import { normaliseBdMobile } from '../../domain/phone.js';
import { quote, type PriceQuote, type PricingVariant } from '../../domain/pricing.js';
import { assessRisk } from '../../domain/risk.js';
import { Prisma } from '../../generated/prisma/client.js';
import { sha256Hex } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { blankToNull } from '../../lib/text.js';
import type { Logger } from '../../lib/logger.js';
import type { PrismaClient, Tx } from '../../lib/prisma.js';
import type { RateLimiter } from '../../lib/rate-limit.js';
import { RATE_RULES } from '../auth/policy.js';
import { reserveStock } from '../inventory/service.js';
import type { Mailer } from '../mail/mailer.js';
import { orderConfirmationEmail } from '../mail/templates.js';
import { newOrderNumber, type OrderLinkCodec } from '../orders/identifiers.js';
import { getDeliverySettings, getPricingSettings, getSetting } from '../settings/service.js';

export interface CheckoutInput {
  idempotencyKey: string;
  name: string;
  phone: string;
  email?: string | undefined;
  upazilaId: number;
  addressLine: string;
  deliveryInstructions?: string | undefined;
  /** The total the shopper saw. If the server's total differs, nothing is ordered (409). */
  expectedTotal: number;
  /** Signed-in customers only: also keep this address in their account. */
  saveAddress?: boolean | undefined;
}

export interface CheckoutResult {
  orderNumber: string;
  /** Secret for the order tracking link; shown once and emailed, never stored. */
  lookupToken: string;
  total: number;
  /** True when this is a repeat of an earlier identical request. */
  replayed: boolean;
}

export interface CheckoutDeps {
  prisma: PrismaClient;
  limiter: RateLimiter;
  mailer: Mailer;
  logger: Logger;
  links: OrderLinkCodec;
  webOrigin: string;
  now: () => Date;
}

const IDEMPOTENCY_SCOPE = 'checkout';
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export const checkoutErrors = {
  invalidPhone: () =>
    new AppError(
      422,
      'INVALID_PHONE',
      'Enter a Bangladeshi mobile number, for example 01712-345678',
    ),
  invalidLocation: () =>
    new AppError(422, 'INVALID_LOCATION', 'Choose your division, district and upazila or thana'),
  emptyCart: () => new AppError(422, 'EMPTY_CART', 'Your cart is empty'),
  priceChanged: (total: number) =>
    new AppError(
      409,
      'PRICE_CHANGED',
      'Prices or delivery charges changed since you opened checkout. Please check the new total.',
      { total },
    ),
  keyReused: () =>
    new AppError(
      422,
      'IDEMPOTENCY_KEY_REUSED',
      'This checkout request was already used for a different order',
    ),
  inProgress: () =>
    new AppError(409, 'CHECKOUT_IN_PROGRESS', 'Your order is still being placed. Please wait.'),
  /** Same message for every block reason, so it reveals nothing about the block list. */
  notAccepted: () =>
    new AppError(
      422,
      'ORDER_NOT_ACCEPTED',
      'We could not take this order online. Please contact us on WhatsApp to order.',
    ),
};

function requestHash(cartId: string | null, input: CheckoutInput, phone: string): string {
  const canonical = JSON.stringify([
    cartId,
    input.name,
    phone,
    input.email ?? null,
    input.upazilaId,
    input.addressLine,
    input.deliveryInstructions ?? null,
    input.expectedTotal,
    input.saveAddress ?? false,
  ]);
  return sha256Hex(canonical);
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function uniqueTarget(error: unknown): string {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return '';
  return JSON.stringify(error.meta ?? {});
}

async function loadVariants(
  tx: Tx,
  ids: string[],
): Promise<Map<string, PricingVariant & { productSlug: string; imageUrl: string | null }>> {
  const variants = await tx.productVariant.findMany({
    where: { id: { in: ids } },
    include: {
      product: {
        include: {
          images: {
            orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }],
            take: 1,
            select: { url: true },
          },
        },
      },
    },
  });
  return new Map(
    variants.map((v) => [
      v.id,
      {
        id: v.id,
        sku: v.sku,
        size: v.size,
        colour: v.colour,
        price: v.price,
        isActive: v.isActive,
        product: {
          id: v.product.id,
          name: v.product.name,
          status: v.product.status,
          originalPrice: v.product.originalPrice,
          salePrice: v.product.salePrice,
        },
        productSlug: v.product.slug,
        imageUrl: v.product.images[0]?.url ?? null,
      },
    ]),
  );
}

export class CheckoutService {
  readonly #deps: CheckoutDeps;

  constructor(deps: CheckoutDeps) {
    this.#deps = deps;
  }

  async placeOrder(input: {
    body: CheckoutInput;
    cartId: string | null;
    userId: string | null;
    ip: string;
  }): Promise<CheckoutResult> {
    const { limiter } = this.#deps;
    const { body } = input;
    await limiter.hit(RATE_RULES.checkoutPerIp, input.ip);
    const phone = normaliseBdMobile(body.phone);
    if (!phone) throw checkoutErrors.invalidPhone();
    await limiter.hit(RATE_RULES.checkoutPerPhone, phone);

    const hash = requestHash(input.cartId, body, phone);
    const earlier = await this.#replay(body.idempotencyKey, hash);
    if (earlier) return earlier;
    if (!input.cartId) throw checkoutErrors.emptyCart();

    let result: CheckoutResult | undefined;
    let attempts = 0;
    while (!result) {
      attempts += 1;
      try {
        result = await this.#create(input.cartId, input.userId, body, phone, hash);
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        const target = uniqueTarget(error);
        if (target.includes('orderNumber') && attempts < 3) continue; // 1 in 2^40; just retry
        // Another request with the same key got there first.
        const replay = await this.#replay(body.idempotencyKey, hash);
        if (replay) return replay;
        throw error;
      }
    }

    this.#sendConfirmation(result, body.email);
    return result;
  }

  /** The earlier result for this key, or null if the key is unused or expired. */
  async #replay(key: string, hash: string): Promise<CheckoutResult | null> {
    const { prisma, links, now } = this.#deps;
    const row = await prisma.idempotencyKey.findUnique({
      where: { scope_key: { scope: IDEMPOTENCY_SCOPE, key } },
    });
    if (!row) return null;
    if (row.expiresAt <= now()) {
      // An expired key may be used again: forget the old request.
      await prisma.idempotencyKey.deleteMany({ where: { id: row.id, expiresAt: { lte: now() } } });
      return null;
    }
    if (row.requestHash !== hash) throw checkoutErrors.keyReused();
    if (!row.orderId) throw checkoutErrors.inProgress();
    const order = await prisma.order.findUniqueOrThrow({
      where: { id: row.orderId },
      select: { orderNumber: true, total: true },
    });
    return {
      orderNumber: order.orderNumber,
      lookupToken: links.token(order.orderNumber),
      total: order.total,
      replayed: true,
    };
  }

  async #create(
    cartId: string,
    userId: string | null,
    body: CheckoutInput,
    phone: string,
    hash: string,
  ): Promise<CheckoutResult> {
    const { prisma, links, now } = this.#deps;
    const at = now();
    const email = body.email?.toLowerCase() ?? null;
    const actor: Actor = { type: 'CUSTOMER', id: userId };

    return prisma.$transaction(
      async (tx) => {
        // 1. Claim the key. A concurrent request with the same key waits here, then fails on the
        //    unique index once this transaction commits, and replays this order.
        const keyRow = await tx.idempotencyKey.create({
          data: {
            scope: IDEMPOTENCY_SCOPE,
            key: body.idempotencyKey,
            requestHash: hash,
            expiresAt: new Date(at.getTime() + IDEMPOTENCY_TTL_MS),
          },
        });

        // 2. Lock the cart so two different checkouts of one cart cannot both order it.
        await tx.$queryRaw`SELECT 1 FROM "Cart" WHERE "id" = ${cartId}::uuid FOR UPDATE`;
        const items = await tx.cartItem.findMany({ where: { cartId } });
        if (items.length === 0) throw checkoutErrors.emptyCart();

        // 3. Price everything on the server (build rule 3).
        const upazila = await tx.upazila.findUnique({
          where: { id: body.upazilaId },
          include: { district: { include: { division: true } } },
        });
        if (!upazila) throw checkoutErrors.invalidLocation();
        const variants = await loadVariants(
          tx,
          items.map((i) => i.variantId),
        );
        const [settings, delivery, highValueThreshold] = await Promise.all([
          getPricingSettings(tx),
          getDeliverySettings(tx),
          getSetting(tx, 'risk.highValueThreshold'),
        ]);
        const priced: PriceQuote = quote({
          lines: items.map((i) => ({ variantId: i.variantId, qty: i.qty })),
          variants,
          districtId: upazila.districtId,
          deliveryRules: delivery.rules,
          settings: { ...settings, freeDeliveryThreshold: delivery.freeDeliveryThreshold },
        });
        if (priced.total !== body.expectedTotal) throw checkoutErrors.priceChanged(priced.total);

        // 4. Block list (A-17): blocked phones and emails cannot order online.
        const blocked = await tx.blockListEntry.count({
          where: {
            removedAt: null,
            OR: [
              { type: 'PHONE', value: phone },
              ...(email ? [{ type: 'EMAIL' as const, value: email }] : []),
            ],
          },
        });
        const existingCustomer = await tx.customer.findUnique({ where: { phone } });
        if (blocked > 0 || existingCustomer?.blockedAt) throw checkoutErrors.notAccepted();

        // 5. Risk score from this phone's earlier orders.
        const previous = await tx.order.findMany({
          where: { customerPhone: phone },
          select: { customerName: true, districtId: true, placedAt: true },
          orderBy: { placedAt: 'desc' },
          take: 50,
        });
        const name = body.name.trim();
        const risk = assessRisk({
          previousOrders: previous.length,
          previousOrdersLast24h: previous.filter(
            (o) => at.getTime() - o.placedAt.getTime() < DAY_MS,
          ).length,
          total: priced.total,
          highValueThreshold,
          nameMismatch: !previous.some(
            (o) => o.customerName.trim().toLowerCase() === name.toLowerCase(),
          ),
          districtMismatch: !previous.some((o) => o.districtId === upazila.districtId),
        });

        // 6. The customer record (one per phone). Link it to the account when signed in.
        const linkUser =
          userId !== null &&
          !existingCustomer?.userId &&
          (await tx.customer.count({ where: { userId } })) === 0;
        const customer = await tx.customer.upsert({
          where: { phone },
          create: { phone, name, email, userId: linkUser ? userId : null },
          update: {
            name,
            ...(email ? { email } : {}),
            ...(linkUser ? { userId } : {}),
          },
        });

        // 7. The order, with its own snapshot of the customer, address and items (build rule 4).
        const orderNumber = newOrderNumber();
        const order = await tx.order.create({
          data: {
            orderNumber,
            lookupTokenHash: links.hash(links.token(orderNumber)),
            channel: 'STOREFRONT',
            userId,
            customerId: customer.id,
            paymentMethod: 'COD',
            customerName: name,
            customerPhone: phone,
            customerEmail: email,
            division: upazila.district.division.name,
            district: upazila.district.name,
            upazila: upazila.name,
            addressLine: body.addressLine.trim(),
            deliveryInstructions: blankToNull(body.deliveryInstructions),
            districtId: upazila.districtId,
            upazilaId: upazila.id,
            subtotal: priced.subtotal,
            deliveryFee: priced.deliveryFee,
            discountTotal: priced.discountTotal,
            total: priced.total,
            riskScore: risk.score,
            riskReasons: risk.reasons,
            needsPhoneConfirm: risk.needsPhoneConfirm,
            placedAt: at,
            items: {
              create: priced.lines.map((line) => {
                const variant = variants.get(line.variantId);
                return {
                  variantId: line.variantId,
                  productName: line.productName,
                  productSlug: variant?.productSlug ?? '',
                  sku: line.sku,
                  size: line.size,
                  colour: line.colour,
                  imageUrl: variant?.imageUrl ?? null,
                  originalUnitPrice: line.originalUnitPrice,
                  unitPrice: line.unitPrice,
                  discount: line.discount,
                  qty: line.qty,
                  printFee: line.printFee,
                  lineTotal: line.lineTotal,
                };
              }),
            },
            statusEvents: {
              create: {
                fromStatus: null,
                toStatus: 'PENDING',
                actorType: actor.type,
                actorId: actor.id,
              },
            },
            paymentEvents: {
              create: {
                fromStatus: null,
                toStatus: 'UNPAID',
                actorType: actor.type,
                actorId: actor.id,
              },
            },
          },
        });

        // 8. Reserve stock now (D-03). One conditional update per variant; throws if any is short.
        await reserveStock(tx, {
          orderId: order.id,
          lines: priced.lines.map((l) => ({ variantId: l.variantId, qty: l.qty })),
          actor,
          expiresAt: null,
        });

        // 9. Empty the cart and remember the result for repeated submits.
        await tx.cartItem.deleteMany({ where: { cartId } });
        if (userId && body.saveAddress) {
          await saveAddressFromCheckout(tx, userId, {
            recipientName: name,
            phone,
            upazilaId: upazila.id,
            division: upazila.district.division.name,
            district: upazila.district.name,
            upazila: upazila.name,
            line: body.addressLine.trim(),
            deliveryInstructions: blankToNull(body.deliveryInstructions),
          });
        }
        await tx.idempotencyKey.update({
          where: { id: keyRow.id },
          data: { orderId: order.id, responseStatus: 201 },
        });

        return {
          orderNumber,
          lookupToken: links.token(orderNumber),
          total: priced.total,
          replayed: false,
        };
      },
      { timeout: 15_000 },
    );
  }

  #sendConfirmation(result: CheckoutResult, email: string | undefined): void {
    if (!email || result.replayed) return;
    const { prisma, mailer, logger, webOrigin } = this.#deps;
    const url = `${webOrigin}/orders/track#${new URLSearchParams({ t: result.lookupToken }).toString()}`;
    void prisma.order
      .findUniqueOrThrow({
        where: { orderNumber: result.orderNumber },
        include: { items: { orderBy: { id: 'asc' } } },
      })
      .then((order) => mailer.send(orderConfirmationEmail(email, order, url)))
      .catch((error: unknown) => {
        logger.error(
          { err: error, orderNumber: result.orderNumber },
          'Order email could not be sent',
        );
      });
  }
}

/** Keeps a checkout address in the account unless the same one is already saved (max 10). */
async function saveAddressFromCheckout(
  tx: Tx,
  userId: string,
  address: {
    recipientName: string;
    phone: string;
    upazilaId: number;
    division: string;
    district: string;
    upazila: string;
    line: string;
    deliveryInstructions: string | null;
  },
): Promise<void> {
  const saved = await tx.address.findMany({ where: { userId } });
  const same = saved.some(
    (a) =>
      a.upazilaId === address.upazilaId &&
      a.line.toLowerCase() === address.line.toLowerCase() &&
      a.phone === address.phone &&
      a.recipientName.toLowerCase() === address.recipientName.toLowerCase(),
  );
  if (same || saved.length >= MAX_SAVED_ADDRESSES) return;
  await tx.address.create({ data: { userId, ...address, isDefault: saved.length === 0 } });
}

export const MAX_SAVED_ADDRESSES = 10;

/** Deletes idempotency keys past their expiry so the same key can be used again later. */
export async function purgeExpiredKeys(prisma: PrismaClient, now: Date): Promise<number> {
  const result = await prisma.idempotencyKey.deleteMany({ where: { expiresAt: { lte: now } } });
  return result.count;
}
