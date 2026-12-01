/**
 * What staff see about orders. Contact details (phone, email, street address) are shown only to
 * staff with full customer access; others see the name, district and order (A-11, A-63).
 */
import { formatBdMobile } from '../../domain/phone.js';
import { ORDER_TRANSITIONS } from '../../domain/status-machines.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { OrderStatus } from '../../generated/prisma/enums.js';
import type { PrismaClient, Tx } from '../../lib/prisma.js';
import { AppError } from '../../lib/errors.js';
import { shipmentCarrier } from '../courier/labels.js';
import { getSetting } from '../settings/service.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export const adminOrderInclude = {
  items: { orderBy: { id: 'asc' as const } },
  statusEvents: { orderBy: { createdAt: 'asc' as const } },
  paymentEvents: { orderBy: { createdAt: 'asc' as const } },
  transactions: { include: { refunds: { orderBy: { createdAt: 'asc' as const } } } },
  shipments: { orderBy: { createdAt: 'desc' as const } },
} satisfies Prisma.OrderInclude;

type AdminOrderRow = Prisma.OrderGetPayload<{ include: typeof adminOrderInclude }>;

/** Where an order can go next, as the status machine allows (leaving ON_HOLD returns only). */
export function nextStatuses(status: OrderStatus, holdFrom: OrderStatus | null): OrderStatus[] {
  const allowed = ORDER_TRANSITIONS[status];
  if (status !== 'ON_HOLD') return [...allowed];
  return allowed.filter((s) => s === 'CANCELLED' || s === holdFrom);
}

export function returnWindowOpen(deliveredAt: Date | null, windowDays: number, now: Date): boolean {
  return deliveredAt !== null && now.getTime() - deliveredAt.getTime() <= windowDays * DAY_MS;
}

async function names(db: PrismaClient | Tx, ids: (string | null)[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((id): id is string => id !== null))];
  if (unique.length === 0) return new Map();
  const users = await db.user.findMany({
    where: { id: { in: unique } },
    select: { id: true, name: true },
  });
  return new Map(users.map((u) => [u.id, u.name]));
}

function actorLabel(type: string, id: string | null, people: Map<string, string>): string {
  if (type === 'STAFF') return (id ? people.get(id) : undefined) ?? 'Staff';
  if (type === 'CUSTOMER') return 'Customer';
  if (type === 'COURIER') return 'Courier';
  if (type === 'GATEWAY') return 'Payment gateway';
  return 'System';
}

const ACTIVITY_TEXT: Record<string, string> = {
  'order.phone.confirmed': 'Phone confirmed',
  'order.phone.no_answer': 'Called, no answer',
  'order.phone.rejected': 'Customer said they did not place it',
  'order.cash.received': 'Cash received',
  'order.refund': 'Refund recorded',
};

export async function loadAdminOrder(
  db: PrismaClient | Tx,
  orderId: string,
  options: { fullContact: boolean; now: Date },
) {
  const order = await db.order.findUnique({ where: { id: orderId }, include: adminOrderInclude });
  if (!order) throw new AppError(404, 'NOT_FOUND', 'Order not found');
  const activity = await db.auditLog.findMany({
    where: { entity: 'Order', entityId: order.id, action: { in: Object.keys(ACTIVITY_TEXT) } },
    orderBy: { createdAt: 'asc' },
  });
  const windowDays = await getSetting(db, 'orders.returnWindowDays');
  const people = await names(db, [
    ...order.statusEvents.map((e) => e.actorId),
    ...order.paymentEvents.map((e) => e.actorId),
    ...activity.map((a) => a.actorId),
    order.createdById,
    order.phoneConfirmedById,
    ...order.transactions.flatMap((t) => [t.receivedById, ...t.refunds.map((r) => r.actorId)]),
  ]);
  return toAdminOrder(order, activity, people, options, windowDays);
}

function toAdminOrder(
  order: AdminOrderRow,
  activity: {
    action: string;
    actorType: string;
    actorId: string | null;
    createdAt: Date;
    after: unknown;
  }[],
  people: Map<string, string>,
  options: { fullContact: boolean; now: Date },
  windowDays: number,
) {
  const full = options.fullContact;
  const timeline = [
    ...order.statusEvents.map((e) => ({
      at: e.createdAt,
      kind: 'status' as const,
      text: e.toStatus,
      note: e.note,
      by: actorLabel(e.actorType, e.actorId, people),
    })),
    ...order.paymentEvents
      .filter((e) => e.fromStatus !== null)
      .map((e) => ({
        at: e.createdAt,
        kind: 'payment' as const,
        text: e.toStatus,
        note: null,
        by: actorLabel(e.actorType, e.actorId, people),
      })),
    ...activity.map((a) => {
      const after = (a.after ?? {}) as { note?: unknown };
      return {
        at: a.createdAt,
        kind: 'activity' as const,
        text: ACTIVITY_TEXT[a.action] ?? a.action,
        note: typeof after.note === 'string' ? after.note : null,
        by: actorLabel(a.actorType, a.actorId, people),
      };
    }),
  ].sort((a, b) => a.at.getTime() - b.at.getTime());

  const paid = order.transactions
    .filter((t) => t.status === 'SUCCEEDED')
    .reduce((sum, t) => sum + t.amount, 0);
  const refunded = order.transactions.reduce(
    (sum, t) => sum + t.refunds.reduce((s, r) => s + r.amount, 0),
    0,
  );

  return {
    id: order.id,
    orderNumber: order.orderNumber,
    channel: order.channel,
    placedAt: order.placedAt.toISOString(),
    status: order.status,
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod,
    nextStatuses: nextStatuses(order.status, order.holdFromStatus),
    returnWindowOpen: returnWindowOpen(order.deliveredAt, windowDays, options.now),
    hasPrintedItems: order.items.some((i) => i.printText !== null),
    customerId: order.customerId,
    contactVisible: full,
    customer: {
      name: order.customerName,
      phone: full ? formatBdMobile(order.customerPhone) : null,
      email: full ? order.customerEmail : null,
    },
    address: {
      division: order.division,
      district: order.district,
      upazila: full ? order.upazila : null,
      line: full ? order.addressLine : null,
      deliveryInstructions: full ? order.deliveryInstructions : null,
    },
    items: order.items.map((i) => ({
      productName: i.productName,
      productSlug: i.productSlug,
      sku: i.sku,
      size: i.size,
      colour: i.colour,
      imageUrl: i.imageUrl,
      qty: i.qty,
      unitPrice: i.unitPrice,
      originalUnitPrice: i.originalUnitPrice,
      discount: i.discount,
      offerTitle: i.offerTitle,
      printText: i.printText,
      printName: i.printName,
      printNumber: i.printNumber,
      printFee: i.printFee,
      lineTotal: i.lineTotal,
    })),
    subtotal: order.subtotal,
    deliveryFee: order.deliveryFee,
    discountTotal: order.discountTotal,
    coupon: order.couponCode ? { code: order.couponCode, discount: order.couponDiscount } : null,
    total: order.total,
    paidAmount: paid,
    refundedAmount: refunded,
    risk: {
      score: order.riskScore,
      reasons: Array.isArray(order.riskReasons) ? order.riskReasons.map(String) : [],
      needsPhoneConfirm: order.needsPhoneConfirm,
      phoneConfirmedAt: order.phoneConfirmedAt?.toISOString() ?? null,
      phoneConfirmedBy: order.phoneConfirmedById
        ? (people.get(order.phoneConfirmedById) ?? 'Staff')
        : null,
    },
    createdBy: order.createdById ? (people.get(order.createdById) ?? 'Staff') : null,
    cancelReason: order.cancelReason,
    refunds: order.transactions.flatMap((t) =>
      t.refunds.map((r) => ({
        amount: r.amount,
        reason: r.reason,
        method: r.method,
        at: r.createdAt.toISOString(),
        by: people.get(r.actorId) ?? 'Staff',
      })),
    ),
    shipments: order.shipments.map((sh) => ({
      id: sh.id,
      courier: sh.courier,
      carrier: shipmentCarrier(sh),
      bookingStatus: sh.bookingStatus,
      consignmentId: sh.consignmentId,
      trackingCode: sh.trackingCode,
      trackingStatus: sh.trackingStatus,
      rawStatus: sh.rawStatus,
      codAmount: sh.codAmount,
      bookedAt: sh.bookedAt?.toISOString() ?? null,
      lastSyncedAt: sh.lastSyncedAt?.toISOString() ?? null,
      createdAt: sh.createdAt.toISOString(),
    })),
    timeline: timeline.map((t) => ({ ...t, at: t.at.toISOString() })),
  };
}

export type AdminOrder = Awaited<ReturnType<typeof loadAdminOrder>>;
