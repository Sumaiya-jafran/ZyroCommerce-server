/**
 * Staff order actions (FR-10, FR-11, FR-15). Every status and payment change goes through the
 * shared status service, so the state machines, stock side effects, timeline and audit log are
 * the same for one order, a bulk change and the automatic cancel.
 */
import type { Actor } from '../../domain/actor.js';
import { normaliseBdMobile } from '../../domain/phone.js';
import { quote } from '../../domain/pricing.js';
import { assessRisk } from '../../domain/risk.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { OrderChannel, OrderStatus } from '../../generated/prisma/enums.js';
import { sha256Hex } from '../../lib/crypto.js';
import { blankToNull } from '../../lib/text.js';
import { AppError } from '../../lib/errors.js';
import type { PrismaClient, Tx } from '../../lib/prisma.js';
import { writeAudit } from '../audit/service.js';
import { checkoutErrors } from '../checkout/service.js';
import { enqueueJob } from '../jobs/queue.js';
import { insertOrder, loadOrderVariants } from '../orders/create.js';
import { normaliseOrderNumber, type OrderLinkCodec } from '../orders/identifiers.js';
import { changeOrderStatus, changePaymentStatus } from '../orders/status-service.js';
import { getDeliverySettings, getPricingSettings, getSetting } from '../settings/service.js';
import { returnWindowOpen } from './view.js';
import type { PrintRequest } from '../../domain/printing.js';
import { loadLiveOffers } from '../offers/live.js';

export const PAGE_SIZE = 25;
const DAY_MS = 24 * 60 * 60 * 1000;

export const orderErrors = {
  cancelReasonRequired: () =>
    new AppError(422, 'CANCEL_REASON_REQUIRED', 'Say why the order is cancelled'),
  phoneNotNeeded: () =>
    new AppError(409, 'PHONE_CONFIRMATION_NOT_NEEDED', 'This order does not need a phone check'),
  notRefundable: () => new AppError(409, 'NOT_REFUNDABLE', 'Only paid orders can be refunded'),
  refundTooLarge: (remaining: number) =>
    new AppError(422, 'REFUND_TOO_LARGE', 'The refund is more than what is left to refund', {
      remaining,
    }),
  printedNotReturnable: () =>
    new AppError(
      409,
      'PRINTED_NOT_RETURNABLE',
      'Printed jerseys can only be returned when they are faulty. Mark the return as faulty and say what is wrong in the note.',
    ),
  faultyNoteRequired: () =>
    new AppError(422, 'FAULTY_NOTE_REQUIRED', 'Say what is wrong with the printed items'),
  blocked: () =>
    new AppError(
      422,
      'CUSTOMER_BLOCKED',
      'This phone or email is blocked. Unblock the customer first if you want to take the order.',
    ),
};

export interface OrderListQuery {
  q?: string | undefined;
  status?: OrderStatus | undefined;
  queue?: 'phone-confirm' | undefined;
  page: number;
}

/** Order list for staff. Searching by phone needs full customer access (A-11). */
export async function listAdminOrders(
  prisma: PrismaClient,
  query: OrderListQuery,
  fullContact: boolean,
) {
  const where: Prisma.OrderWhereInput = {};
  if (query.status) where.status = query.status;
  if (query.queue === 'phone-confirm') {
    where.needsPhoneConfirm = true;
    where.phoneConfirmedAt = null;
    where.status = { in: ['PENDING', 'ON_HOLD'] };
  }
  const q = query.q?.trim();
  if (q) {
    const or: Prisma.OrderWhereInput[] = [{ customerName: { contains: q, mode: 'insensitive' } }];
    const orderNumber = normaliseOrderNumber(q);
    if (orderNumber) or.push({ orderNumber });
    const phone = fullContact ? normaliseBdMobile(q) : null;
    if (phone) or.push({ customerPhone: phone });
    where.OR = or;
  }
  const oldestFirst = query.queue === 'phone-confirm';
  const [rows, total] = await Promise.all([
    prisma.order.findMany({
      where,
      orderBy: [{ placedAt: oldestFirst ? 'asc' : 'desc' }, { id: 'asc' }],
      skip: (query.page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: {
        id: true,
        orderNumber: true,
        placedAt: true,
        status: true,
        paymentStatus: true,
        channel: true,
        customerName: true,
        customerPhone: true,
        district: true,
        total: true,
        riskScore: true,
        needsPhoneConfirm: true,
        phoneConfirmedAt: true,
        _count: { select: { items: true } },
      },
    }),
    prisma.order.count({ where }),
  ]);
  return {
    items: rows.map((o) => ({
      id: o.id,
      orderNumber: o.orderNumber,
      placedAt: o.placedAt.toISOString(),
      status: o.status,
      paymentStatus: o.paymentStatus,
      channel: o.channel,
      customerName: o.customerName,
      customerPhone: fullContact ? o.customerPhone : null,
      district: o.district,
      total: o.total,
      itemCount: o._count.items,
      riskScore: o.riskScore,
      awaitingPhoneCheck: o.needsPhoneConfirm && o.phoneConfirmedAt === null,
    })),
    total,
    page: query.page,
    pageSize: PAGE_SIZE,
  };
}

export interface StatusChange {
  to: OrderStatus;
  note?: string | undefined;
  cancelReason?: string | undefined;
  /** Printed items being returned are faulty (A-105). */
  faulty?: boolean | undefined;
}

/** One status change by staff, in its own transaction. */
export async function changeStatusAsStaff(
  prisma: PrismaClient,
  orderId: string,
  change: StatusChange,
  actor: Actor,
  now: Date,
  requestId?: string,
): Promise<void> {
  if (change.to === 'CANCELLED' && !change.cancelReason?.trim()) {
    throw orderErrors.cancelReasonRequired();
  }
  await prisma.$transaction(async (tx) => {
    const current = await tx.order.findUnique({
      where: { id: orderId },
      select: { status: true, deliveredAt: true },
    });
    if (!current) throw new AppError(404, 'NOT_FOUND', 'Order not found');
    // A customer return of printed jerseys is accepted only when they are faulty (A-105). A
    // parcel that comes back undelivered (FAILED -> RETURNED) is not a customer return.
    let note = change.note?.trim() ?? '';
    if (current.status === 'DELIVERED' && change.to === 'RETURNED') {
      const printed = await tx.orderItem.count({ where: { orderId, printText: { not: null } } });
      if (printed > 0) {
        if (!change.faulty) throw orderErrors.printedNotReturnable();
        if (!note) throw orderErrors.faultyNoteRequired();
        note = `Faulty printed items: ${note}`;
      }
    }
    const windowOpen =
      current.status === 'DELIVERED' && change.to === 'RETURNED'
        ? returnWindowOpen(
            current.deliveredAt,
            await getSetting(tx, 'orders.returnWindowDays'),
            now,
          )
        : undefined;
    await changeOrderStatus(tx, {
      orderId,
      to: change.to,
      actor,
      ...(note ? { note } : {}),
      ...(change.cancelReason?.trim() ? { cancelReason: change.cancelReason.trim() } : {}),
      ...(windowOpen === undefined ? {} : { returnWindowOpen: windowOpen }),
      ...(requestId ? { requestId } : {}),
    });
  });
}

/**
 * Bulk status change (A-18). Each order changes in its own transaction, so one order that
 * cannot move does not stop the others; the result says which ones failed and why.
 */
export async function bulkChangeStatus(
  prisma: PrismaClient,
  orderIds: readonly string[],
  change: StatusChange,
  actor: Actor,
  now: Date,
  requestId?: string,
) {
  if (change.to === 'CANCELLED' && !change.cancelReason?.trim()) {
    throw orderErrors.cancelReasonRequired();
  }
  const orders = await prisma.order.findMany({
    where: { id: { in: [...orderIds] } },
    select: { id: true, orderNumber: true },
  });
  const known = new Map(orders.map((o) => [o.id, o.orderNumber]));
  const results: {
    orderId: string;
    orderNumber: string | null;
    ok: boolean;
    code: string | null;
    message: string | null;
  }[] = [];
  for (const orderId of new Set(orderIds)) {
    const orderNumber = known.get(orderId) ?? null;
    if (!orderNumber) {
      results.push({
        orderId,
        orderNumber,
        ok: false,
        code: 'NOT_FOUND',
        message: 'Order not found',
      });
      continue;
    }
    try {
      await changeStatusAsStaff(prisma, orderId, change, actor, now, requestId);
      results.push({ orderId, orderNumber, ok: true, code: null, message: null });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      results.push({ orderId, orderNumber, ok: false, code: error.code, message: error.message });
    }
  }
  return { results };
}

/**
 * The phone check for risky orders (A-17, FR-15). CONFIRMED records who confirmed and, by
 * default, confirms the order; NO_ANSWER is noted and the order stays in the queue; REJECTED
 * (the customer did not place it) cancels the order and releases its stock.
 */
export async function recordPhoneCheck(
  prisma: PrismaClient,
  orderId: string,
  input: {
    result: 'CONFIRMED' | 'NO_ANSWER' | 'REJECTED';
    note?: string | undefined;
    confirmOrder: boolean;
  },
  actor: Actor,
  now: Date,
  requestId?: string,
): Promise<void> {
  const note = input.note?.trim() ?? null;
  await prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: { status: true, needsPhoneConfirm: true, phoneConfirmedAt: true },
    });
    if (!order) throw new AppError(404, 'NOT_FOUND', 'Order not found');
    if (!order.needsPhoneConfirm || order.phoneConfirmedAt !== null) {
      throw orderErrors.phoneNotNeeded();
    }
    const action = (
      {
        CONFIRMED: 'order.phone.confirmed',
        NO_ANSWER: 'order.phone.no_answer',
        REJECTED: 'order.phone.rejected',
      } as const
    )[input.result];
    await writeAudit(tx, {
      actor,
      action,
      entity: 'Order',
      entityId: orderId,
      before: null,
      after: { result: input.result, note },
      requestId: requestId ?? null,
    });
    if (input.result === 'CONFIRMED') {
      const claimed = await tx.order.updateMany({
        where: { id: orderId, phoneConfirmedAt: null },
        data: { phoneConfirmedAt: now, phoneConfirmedById: actor.id },
      });
      if (claimed.count !== 1) throw orderErrors.phoneNotNeeded();
      if (input.confirmOrder && order.status === 'PENDING') {
        await changeOrderStatus(tx, {
          orderId,
          to: 'CONFIRMED',
          actor,
          note: 'Confirmed by phone',
          ...(requestId ? { requestId } : {}),
        });
      }
    } else if (input.result === 'REJECTED') {
      await changeOrderStatus(tx, {
        orderId,
        to: 'CANCELLED',
        actor,
        cancelReason: 'Customer did not confirm the order by phone',
        ...(note ? { note } : {}),
        ...(requestId ? { requestId } : {}),
      });
    }
  });
}

/** COD cash has been received for a delivered order: record it and mark the order paid (A-27). */
export async function recordCashReceived(
  prisma: PrismaClient,
  orderId: string,
  actor: Actor,
  requestId?: string,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: { total: true, paymentMethod: true },
    });
    if (!order) throw new AppError(404, 'NOT_FOUND', 'Order not found');
    const transaction = await tx.paymentTransaction.create({
      data: {
        orderId,
        method: order.paymentMethod,
        provider: 'cod',
        amount: order.total,
        status: 'SUCCEEDED',
        receivedById: actor.id,
      },
    });
    // Throws (and rolls back the transaction row) unless the order is DELIVERED and UNPAID.
    await changePaymentStatus(tx, {
      orderId,
      to: 'PAID',
      actor,
      source: 'COD_CASH_RECEIVED',
      transactionId: transaction.id,
      ...(requestId ? { requestId } : {}),
    });
    await writeAudit(tx, {
      actor,
      action: 'order.cash.received',
      entity: 'Order',
      entityId: orderId,
      before: null,
      after: { amount: order.total },
      requestId: requestId ?? null,
    });
  });
}

export const REFUND_METHODS = ['cash', 'bkash', 'nagad', 'bank'] as const;

/** Records money given back (Q-21: Record refunds permission). Never more than was paid. */
export async function recordRefund(
  prisma: PrismaClient,
  orderId: string,
  input: { amount: number; reason: string; method: (typeof REFUND_METHODS)[number] },
  actor: Actor,
  requestId?: string,
): Promise<void> {
  if (!actor.id) throw new AppError(403, 'FORBIDDEN', 'Only staff can record refunds');
  const actorId = actor.id;
  await prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: { paymentStatus: true },
    });
    if (!order) throw new AppError(404, 'NOT_FOUND', 'Order not found');
    if (order.paymentStatus !== 'PAID' && order.paymentStatus !== 'PARTIALLY_REFUNDED') {
      throw orderErrors.notRefundable();
    }
    // Lock the payment so two refunds at once cannot both pass the "not more than paid" check.
    const [payment] = await tx.$queryRaw<{ id: string; amount: number }[]>`
      SELECT "id", "amount" FROM "PaymentTransaction"
      WHERE "orderId" = ${orderId}::uuid AND "status" = 'SUCCEEDED'
      ORDER BY "createdAt" LIMIT 1 FOR UPDATE`;
    if (!payment) throw orderErrors.notRefundable();
    const done = await tx.refund.aggregate({
      where: { paymentTransactionId: payment.id },
      _sum: { amount: true },
    });
    const remaining = payment.amount - (done._sum.amount ?? 0);
    if (input.amount > remaining) throw orderErrors.refundTooLarge(remaining);
    await tx.refund.create({
      data: {
        paymentTransactionId: payment.id,
        amount: input.amount,
        reason: input.reason.trim(),
        method: input.method,
        actorId,
      },
    });
    await changePaymentStatus(tx, {
      orderId,
      to: input.amount === remaining ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
      actor,
      source: 'STAFF',
      transactionId: payment.id,
      ...(requestId ? { requestId } : {}),
    });
    await writeAudit(tx, {
      actor,
      action: 'order.refund',
      entity: 'Order',
      entityId: orderId,
      before: { refunded: payment.amount - remaining },
      after: { amount: input.amount, method: input.method, note: input.reason.trim() },
      requestId: requestId ?? null,
    });
  });
}

/** Prices a manual order without creating it (same calculation as createManualOrder). */
export async function quoteManualOrder(
  prisma: PrismaClient,
  input: {
    upazilaId: number;
    items: { variantId: string; qty: number; print?: PrintRequest | null | undefined }[];
  },
  now: Date,
) {
  const upazila = await prisma.upazila.findUnique({ where: { id: input.upazilaId } });
  if (!upazila) throw checkoutErrors.invalidLocation();
  const [variants, settings, delivery] = await Promise.all([
    prisma.$transaction((tx) =>
      loadOrderVariants(
        tx,
        input.items.map((i) => i.variantId),
      ),
    ),
    getPricingSettings(prisma),
    getDeliverySettings(prisma),
  ]);
  const offers = await loadLiveOffers(prisma, now);
  const priced = quote({
    lines: input.items,
    variants,
    districtId: upazila.districtId,
    deliveryRules: delivery.rules,
    settings: { ...settings, freeDeliveryThreshold: delivery.freeDeliveryThreshold },
    offers,
  });
  return {
    subtotal: priced.subtotal,
    discountTotal: priced.discountTotal,
    deliveryFee: priced.deliveryFee,
    total: priced.total,
  };
}

/** Sizes staff can add to a manual order: search by product name or SKU. */
export async function searchVariantsForOrder(prisma: PrismaClient, q: string) {
  const term = q.trim();
  const variants = await prisma.productVariant.findMany({
    where: {
      isActive: true,
      product: { status: 'PUBLISHED' },
      OR: [
        { sku: { contains: term, mode: 'insensitive' } },
        { product: { name: { contains: term, mode: 'insensitive' } } },
      ],
    },
    include: { product: true },
    orderBy: [{ product: { name: 'asc' } }, { size: 'asc' }],
    take: 30,
  });
  return variants.map((v) => ({
    variantId: v.id,
    productName: v.product.name,
    sku: v.sku,
    size: v.size,
    colour: v.colour,
    price: v.price ?? v.product.salePrice ?? v.product.originalPrice,
    stockQty: v.stockQty,
    printing: v.product.printEnabled
      ? {
          price: v.product.printPrice,
          nameMaxLength: v.product.printNameMax,
          numberMax: v.product.printNumberMax,
        }
      : null,
  }));
}

export interface ManualOrderInput {
  idempotencyKey: string;
  channel: Extract<OrderChannel, 'MANUAL_PHONE' | 'MANUAL_WALK_IN'>;
  name: string;
  phone: string;
  email?: string | undefined;
  upazilaId: number;
  addressLine: string;
  deliveryInstructions?: string | undefined;
  items: { variantId: string; qty: number; print?: PrintRequest | null | undefined }[];
  expectedTotal: number;
}

const MANUAL_SCOPE = 'manual-order';

/**
 * A staff member takes an order by phone or in the shop (FR-11). Priced on the server like
 * checkout, with the same snapshot and stock reservation. The staff member has spoken to the
 * customer, so no phone check is needed; the risk score is still recorded for reports.
 */
export async function createManualOrder(
  prisma: PrismaClient,
  links: OrderLinkCodec,
  input: ManualOrderInput,
  actor: Actor,
  now: Date,
): Promise<{ id: string; orderNumber: string; total: number; replayed: boolean }> {
  const phone = normaliseBdMobile(input.phone);
  if (!phone) throw checkoutErrors.invalidPhone();
  const email = blankToNull(input.email?.toLowerCase());
  const hash = sha256Hex(JSON.stringify([actor.id, input, phone]));

  const earlier = await prisma.idempotencyKey.findUnique({
    where: { scope_key: { scope: MANUAL_SCOPE, key: input.idempotencyKey } },
  });
  if (earlier && earlier.expiresAt > now) {
    if (earlier.requestHash !== hash) throw checkoutErrors.keyReused();
    if (!earlier.orderId) throw checkoutErrors.inProgress();
    const order = await prisma.order.findUniqueOrThrow({
      where: { id: earlier.orderId },
      select: { id: true, orderNumber: true, total: true },
    });
    return { ...order, replayed: true };
  }
  if (earlier) await prisma.idempotencyKey.delete({ where: { id: earlier.id } });

  try {
    return await prisma.$transaction(
      async (tx) => {
        const key = await tx.idempotencyKey.create({
          data: {
            scope: MANUAL_SCOPE,
            key: input.idempotencyKey,
            requestHash: hash,
            expiresAt: new Date(now.getTime() + DAY_MS),
          },
        });
        const upazila = await tx.upazila.findUnique({
          where: { id: input.upazilaId },
          include: { district: { include: { division: true } } },
        });
        if (!upazila) throw checkoutErrors.invalidLocation();
        const variants = await loadOrderVariants(
          tx,
          input.items.map((i) => i.variantId),
        );
        const [settings, delivery, highValueThreshold, offers] = await Promise.all([
          getPricingSettings(tx),
          getDeliverySettings(tx),
          getSetting(tx, 'risk.highValueThreshold'),
          loadLiveOffers(tx, now),
        ]);
        const priced = quote({
          lines: input.items,
          variants,
          districtId: upazila.districtId,
          deliveryRules: delivery.rules,
          settings: { ...settings, freeDeliveryThreshold: delivery.freeDeliveryThreshold },
          offers,
        });
        if (priced.total !== input.expectedTotal) throw checkoutErrors.priceChanged(priced.total);

        await assertNotBlocked(tx, phone, email);
        const name = input.name.trim();
        const previous = await tx.order.findMany({
          where: { customerPhone: phone },
          select: { customerName: true, districtId: true, placedAt: true },
          take: 50,
        });
        const risk = assessRisk({
          previousOrders: previous.length,
          previousOrdersLast24h: previous.filter(
            (o) => now.getTime() - o.placedAt.getTime() < DAY_MS,
          ).length,
          total: priced.total,
          highValueThreshold,
          nameMismatch: !previous.some(
            (o) => o.customerName.trim().toLowerCase() === name.toLowerCase(),
          ),
          districtMismatch: !previous.some((o) => o.districtId === upazila.districtId),
        });
        const customer = await tx.customer.upsert({
          where: { phone },
          create: { phone, name, email },
          update: { name, ...(email ? { email } : {}) },
        });
        const order = await insertOrder(tx, links, {
          channel: input.channel,
          actor,
          userId: null,
          customerId: customer.id,
          createdById: actor.id,
          name,
          phone,
          email,
          upazila,
          addressLine: input.addressLine,
          deliveryInstructions: input.deliveryInstructions,
          priced,
          variants,
          risk: { ...risk, needsPhoneConfirm: false },
          placedAt: now,
        });
        await tx.idempotencyKey.update({
          where: { id: key.id },
          data: { orderId: order.id, responseStatus: 201 },
        });
        await writeAudit(tx, {
          actor,
          action: 'order.manual.create',
          entity: 'Order',
          entityId: order.id,
          before: null,
          after: { channel: input.channel, total: priced.total },
        });
        if (email) await enqueueJob(tx, 'email.order_confirmation', { orderId: order.id });
        return {
          id: order.id,
          orderNumber: order.orderNumber,
          total: priced.total,
          replayed: false,
        };
      },
      { timeout: 15_000 },
    );
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002' &&
      JSON.stringify(error.meta ?? {}).includes('key')
    ) {
      throw checkoutErrors.inProgress();
    }
    throw error;
  }
}

async function assertNotBlocked(tx: Tx, phone: string, email: string | null): Promise<void> {
  const blocked = await tx.blockListEntry.count({
    where: {
      removedAt: null,
      OR: [
        { type: 'PHONE', value: phone },
        ...(email ? [{ type: 'EMAIL' as const, value: email }] : []),
      ],
    },
  });
  const customer = await tx.customer.findUnique({
    where: { phone },
    select: { blockedAt: true },
  });
  if (blocked > 0 || customer?.blockedAt) throw orderErrors.blocked();
}
