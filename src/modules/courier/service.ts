/**
 * Shipments (FR-12): book with the courier, or enter a tracking id by hand; apply the courier's
 * status updates to the order. A courier outage never blocks the shop: a failed booking is
 * queued and retried by the worker, and staff can always ship with a manual tracking id.
 */
import type { Actor } from '../../domain/actor.js';
import { formatBdMobile } from '../../domain/phone.js';
import { ORDER_TRANSITIONS, StatusTransitionError } from '../../domain/status-machines.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { CourierProvider, OrderStatus } from '../../generated/prisma/enums.js';
import { sha256Hex } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { PrismaClient, Tx } from '../../lib/prisma.js';
import { writeAudit } from '../audit/service.js';
import { enqueueJob, safeErrorText } from '../jobs/queue.js';
import { changeOrderStatus } from '../orders/status-service.js';
import { getSetting } from '../settings/service.js';
import {
  CourierRejectedError,
  type CourierAdapter,
  type CourierRegistry,
  type TrackingStatus,
  type TrackingUpdate,
} from './adapter.js';

const SHIPPABLE: OrderStatus[] = ['CONFIRMED', 'PROCESSING'];

export const courierErrors = {
  notShippable: () =>
    new AppError(409, 'ORDER_NOT_SHIPPABLE', 'Only confirmed or packing orders can be booked'),
  unknownCourier: () =>
    new AppError(
      422,
      'COURIER_NOT_AVAILABLE',
      'That courier is not connected yet. Its API keys are added when the shop goes live',
    ),
  shipmentExists: () =>
    new AppError(409, 'SHIPMENT_EXISTS', 'This order already has a courier booking'),
  badSignature: () => new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature is not valid'),
  sandbox: () =>
    new AppError(
      409,
      'COURIER_SANDBOX',
      'Courier mode is sandbox. Switch it to live in Settings to book real parcels.',
    ),
};

function adapterFor(couriers: CourierRegistry, provider: CourierProvider): CourierAdapter {
  const adapter = couriers.get(provider);
  if (!adapter) throw courierErrors.unknownCourier();
  return adapter;
}

/**
 * Creates a booking and tries the courier straight away. If the courier cannot be reached the
 * booking is queued (bookingStatus QUEUED) and the worker retries it; the request still succeeds.
 */
export async function bookShipment(
  prisma: PrismaClient,
  couriers: CourierRegistry,
  orderId: string,
  provider: CourierProvider,
  actor: Actor,
  logger: Logger,
  requestId?: string,
): Promise<{ queued: boolean; failed: boolean }> {
  adapterFor(couriers, provider);
  // Real couriers only book once the owner has switched courier mode to live (A-89).
  if (provider !== 'MOCK' && (await getSetting(prisma, 'courier.mode')) !== 'live') {
    throw courierErrors.sandbox();
  }
  const shipmentId = await prisma.$transaction(async (tx) => {
    // Lock the order so two clicks cannot create two bookings.
    await tx.$queryRaw`SELECT 1 FROM "Order" WHERE "id" = ${orderId}::uuid FOR UPDATE`;
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: { status: true, total: true, paymentStatus: true },
    });
    if (!order) throw new AppError(404, 'NOT_FOUND', 'Order not found');
    if (!SHIPPABLE.includes(order.status)) throw courierErrors.notShippable();
    const active = await tx.shipment.count({
      where: { orderId, bookingStatus: { in: ['QUEUED', 'BOOKED'] } },
    });
    if (active > 0) throw courierErrors.shipmentExists();
    const shipment = await tx.shipment.create({
      data: {
        orderId,
        courier: provider,
        bookingStatus: 'QUEUED',
        codAmount: order.paymentStatus === 'UNPAID' ? order.total : 0,
        createdById: actor.id,
      },
    });
    await writeAudit(tx, {
      actor,
      action: 'shipment.book',
      entity: 'Order',
      entityId: orderId,
      before: null,
      after: { courier: provider },
      requestId: requestId ?? null,
    });
    return shipment.id;
  });

  const outcome = await attemptBooking(prisma, couriers, shipmentId).catch((error: unknown) => {
    logger.warn({ shipmentId, err: safeErrorText(error) }, 'Courier booking failed; queued');
    return 'unavailable' as const;
  });
  if (outcome === 'rejected') return { queued: false, failed: true };
  if (outcome === 'unavailable') {
    await enqueueJob(
      prisma,
      'courier.book',
      { shipmentId },
      { runAt: new Date(Date.now() + 60_000) },
    );
  }
  return { queued: outcome === 'unavailable', failed: false };
}

/** Most orders booked in one bulk request (A-108); each waits for the courier in turn. */
export const BULK_SHIP_MAX = 50;

/**
 * Books several orders with one courier (R2-6, FR-R2-23), one after another so the courier is not
 * flooded. One order failing never stops the rest. Courier mode is checked once up front, so a
 * sandbox shop gets one clear error instead of a list of them.
 */
export async function bulkBookShipments(
  prisma: PrismaClient,
  couriers: CourierRegistry,
  orderIds: readonly string[],
  provider: CourierProvider,
  actor: Actor,
  logger: Logger,
  requestId?: string,
) {
  adapterFor(couriers, provider);
  if (provider !== 'MOCK' && (await getSetting(prisma, 'courier.mode')) !== 'live') {
    throw courierErrors.sandbox();
  }
  const numbers = new Map(
    (
      await prisma.order.findMany({
        where: { id: { in: [...orderIds] } },
        select: { id: true, orderNumber: true },
      })
    ).map((o) => [o.id, o.orderNumber]),
  );
  const results: {
    orderId: string;
    orderNumber: string | null;
    outcome: 'BOOKED' | 'QUEUED' | 'REFUSED' | 'ERROR';
    code: string | null;
    message: string | null;
  }[] = [];
  for (const orderId of orderIds) {
    const orderNumber = numbers.get(orderId) ?? null;
    try {
      const r = await bookShipment(prisma, couriers, orderId, provider, actor, logger, requestId);
      results.push({
        orderId,
        orderNumber,
        outcome: r.failed ? 'REFUSED' : r.queued ? 'QUEUED' : 'BOOKED',
        code: r.failed ? 'COURIER_REFUSED' : null,
        message: r.failed ? 'The courier refused this parcel. Open the order to fix it.' : null,
      });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      results.push({
        orderId,
        orderNumber,
        outcome: 'ERROR',
        code: error.code,
        message: error.message,
      });
    }
  }
  return { results };
}

/**
 * One booking attempt: 'booked' (or nothing left to do), or 'rejected' when the courier refused
 * the parcel (marked FAILED so staff can fix it or enter tracking by hand). Throws when the
 * courier cannot be reached, so the caller retries.
 */
export async function attemptBooking(
  prisma: PrismaClient,
  couriers: CourierRegistry,
  shipmentId: string,
): Promise<'booked' | 'rejected'> {
  const shipment = await prisma.shipment.findUnique({
    where: { id: shipmentId },
    include: { order: { include: { items: { select: { qty: true } } } } },
  });
  if (shipment?.bookingStatus !== 'QUEUED') return 'booked'; // nothing left to do
  const adapter = adapterFor(couriers, shipment.courier);
  const { order } = shipment;
  const request = {
    orderNumber: order.orderNumber,
    recipientName: order.customerName,
    recipientPhone: formatBdMobile(order.customerPhone).replace('-', ''),
    address: order.addressLine,
    district: order.district,
    upazila: order.upazila,
    codAmount: shipment.codAmount,
    itemCount: order.items.reduce((sum, i) => sum + i.qty, 0),
    note: order.deliveryInstructions,
  };
  let result;
  try {
    result = await adapter.book(request);
  } catch (error) {
    if (!(error instanceof CourierRejectedError)) throw error;
    await prisma.shipment.updateMany({
      where: { id: shipmentId, bookingStatus: 'QUEUED' },
      data: { bookingStatus: 'FAILED', rawStatus: error.message.slice(0, 100) },
    });
    return 'rejected';
  }
  await prisma.shipment.updateMany({
    where: { id: shipmentId, bookingStatus: 'QUEUED' },
    data: {
      bookingStatus: 'BOOKED',
      consignmentId: result.consignmentId,
      trackingCode: result.trackingCode,
      trackingStatus: 'BOOKED',
      bookedAt: new Date(),
    },
  });
  return 'booked';
}

/** Worker job: retry a queued booking; on the last try mark it FAILED so staff can step in. */
export async function retryBookingJob(
  prisma: PrismaClient,
  couriers: CourierRegistry,
  shipmentId: string,
  lastAttempt: boolean,
): Promise<void> {
  try {
    await attemptBooking(prisma, couriers, shipmentId);
  } catch (error) {
    if (lastAttempt) {
      await prisma.shipment.updateMany({
        where: { id: shipmentId, bookingStatus: 'QUEUED' },
        data: { bookingStatus: 'FAILED' },
      });
    }
    throw error;
  }
}

/**
 * Fallback when the courier API is down or the parcel went with another courier: staff type the
 * tracking id. Queued or failed bookings for the order are cancelled. By default the order is
 * also marked shipped.
 */
export async function addManualTracking(
  prisma: PrismaClient,
  orderId: string,
  input: { carrierName: string; trackingCode: string; markShipped: boolean },
  actor: Actor,
  requestId?: string,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "Order" WHERE "id" = ${orderId}::uuid FOR UPDATE`;
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: { status: true, total: true, paymentStatus: true },
    });
    if (!order) throw new AppError(404, 'NOT_FOUND', 'Order not found');
    if (![...SHIPPABLE, 'SHIPPED', 'FAILED'].includes(order.status))
      throw courierErrors.notShippable();
    const booked = await tx.shipment.count({ where: { orderId, bookingStatus: 'BOOKED' } });
    if (booked > 0) throw courierErrors.shipmentExists();
    await tx.shipment.updateMany({
      where: { orderId, bookingStatus: { in: ['QUEUED', 'FAILED'] } },
      data: { bookingStatus: 'CANCELLED' },
    });
    await tx.shipment.create({
      data: {
        orderId,
        courier: 'MANUAL',
        carrierName: input.carrierName.trim(),
        trackingCode: input.trackingCode.trim(),
        bookingStatus: 'BOOKED',
        trackingStatus: 'BOOKED',
        codAmount: order.paymentStatus === 'UNPAID' ? order.total : 0,
        bookedAt: new Date(),
        createdById: actor.id,
      },
    });
    await writeAudit(tx, {
      actor,
      action: 'shipment.manual',
      entity: 'Order',
      entityId: orderId,
      before: null,
      after: { carrier: input.carrierName.trim(), trackingCode: input.trackingCode.trim() },
      requestId: requestId ?? null,
    });
    if (input.markShipped) {
      for (const to of pathTo(order.status, 'SHIPPED')) {
        await changeOrderStatus(tx, {
          orderId,
          to,
          actor,
          note: `Handed to ${input.carrierName.trim()}`,
          ...(requestId ? { requestId } : {}),
        });
      }
    }
  });
}

/** Where each courier status should bring the order. */
const ORDER_TARGET: Partial<Record<TrackingStatus, OrderStatus>> = {
  PICKED_UP: 'SHIPPED',
  IN_TRANSIT: 'SHIPPED',
  OUT_FOR_DELIVERY: 'SHIPPED',
  DELIVERED: 'DELIVERED',
  DELIVERY_FAILED: 'FAILED',
  RETURNED: 'RETURNED',
};

/**
 * The shortest chain of allowed moves from one status to another, never through ON_HOLD or
 * CANCELLED, using the status machine's own table. Empty if already there, not reachable, or the
 * order is on hold or cancelled (staff decide those).
 */
export function pathTo(from: OrderStatus, to: OrderStatus): OrderStatus[] {
  if (from === to || from === 'ON_HOLD' || from === 'CANCELLED') return [];
  // Breadth-first search; each entry carries the path that reached it.
  const seen = new Set<OrderStatus>([from]);
  let frontier: OrderStatus[][] = [[]];
  while (frontier.length > 0) {
    const next: OrderStatus[][] = [];
    for (const path of frontier) {
      for (const step of ORDER_TRANSITIONS[path.at(-1) ?? from]) {
        if (step === 'ON_HOLD' || step === 'CANCELLED' || seen.has(step)) continue;
        if (step === to) return [...path, step];
        seen.add(step);
        next.push([...path, step]);
      }
    }
    frontier = next;
  }
  return [];
}

const COURIER_ACTOR: Actor = { type: 'COURIER', id: null };

/** Applies one courier status to the shipment and, where the status machine allows, the order. */
async function applyUpdate(
  tx: Tx,
  shipment: { id: string; orderId: string },
  update: TrackingUpdate,
  logger: Logger,
): Promise<void> {
  await tx.shipment.update({
    where: { id: shipment.id },
    data: {
      trackingStatus: update.status,
      rawStatus: update.rawStatus.slice(0, 100),
      lastSyncedAt: new Date(),
      ...(update.status === 'CANCELLED' ? { bookingStatus: 'CANCELLED' } : {}),
    },
  });
  const target = ORDER_TARGET[update.status];
  if (!target) return;
  const order = await tx.order.findUniqueOrThrow({
    where: { id: shipment.orderId },
    select: { status: true, orderNumber: true },
  });
  const steps = pathTo(order.status, target);
  if (steps.length === 0) {
    // On hold, cancelled, already there or further on: staff decide; the shipment keeps the news.
    if (order.status !== target) {
      logger.warn(
        { orderNumber: order.orderNumber, from: order.status, courierStatus: update.status },
        'Courier update not applied to the order',
      );
    }
    return;
  }
  for (const to of steps) {
    await changeOrderStatus(tx, {
      orderId: shipment.orderId,
      to,
      actor: COURIER_ACTOR,
      note: `Courier: ${update.rawStatus.slice(0, 100)}`,
    });
  }
}

export type WebhookOutcome = 'processed' | 'duplicate' | 'ignored';

/**
 * A courier callback (PRD integrations): verified by signature, stored as a WebhookEvent and
 * processed once. A repeat of a processed event changes nothing. A failure is recorded and
 * answered with 500 so the courier sends it again.
 */
export async function handleCourierWebhook(
  prisma: PrismaClient,
  adapter: CourierAdapter,
  input: {
    rawBody: Buffer | undefined;
    headers: Record<string, string | undefined>;
    body: unknown;
  },
  logger: Logger,
): Promise<WebhookOutcome> {
  if (!input.rawBody || !adapter.verifyWebhook(input.rawBody, input.headers)) {
    throw courierErrors.badSignature();
  }
  const update = adapter.parseWebhook(input.body);
  if (!update) return 'ignored';
  return processTrackingUpdate(
    prisma,
    adapter.provider,
    update,
    sha256Hex(input.rawBody.toString('utf8')),
    logger,
  );
}

export async function processTrackingUpdate(
  prisma: PrismaClient,
  provider: CourierProvider,
  update: TrackingUpdate,
  payloadHash: string,
  logger: Logger,
): Promise<WebhookOutcome> {
  const key = { provider_externalEventId: { provider, externalEventId: update.eventId } };
  try {
    return await prisma.$transaction(async (tx) => {
      const existing = await tx.webhookEvent.findUnique({ where: key });
      if (existing?.processedAt) return 'duplicate' as const;
      const event =
        existing ??
        (await tx.webhookEvent.create({
          data: {
            provider,
            externalEventId: update.eventId,
            payloadHash,
            signatureValid: true,
          },
        }));
      const shipment = await tx.shipment.findUnique({
        where: {
          courier_consignmentId: { courier: provider, consignmentId: update.consignmentId },
        },
        select: { id: true, orderId: true },
      });
      if (shipment) await applyUpdate(tx, shipment, update, logger);
      else
        logger.warn({ provider, eventId: update.eventId }, 'Courier update for an unknown parcel');
      await tx.webhookEvent.update({
        where: { id: event.id },
        data: {
          processedAt: new Date(),
          attempts: { increment: 1 },
          lastError: shipment ? null : 'Unknown consignment',
        },
      });
      return 'processed' as const;
    });
  } catch (error) {
    // Two deliveries of the same event at once: the other one did the work.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return 'duplicate';
    }
    if (!(error instanceof StatusTransitionError)) {
      await prisma.webhookEvent
        .upsert({
          where: key,
          create: {
            provider,
            externalEventId: update.eventId,
            payloadHash,
            signatureValid: true,
            attempts: 1,
            lastError: safeErrorText(error),
          },
          update: { attempts: { increment: 1 }, lastError: safeErrorText(error) },
        })
        .catch(() => undefined);
    }
    throw error;
  }
}
