/**
 * Applies order-status and payment-status changes. The allowed moves live only in
 * src/domain/status-machines.ts; this service loads the current state, asks that module, writes the
 * change with its timeline event and audit entry, and runs the stock side effects, all in the
 * caller's transaction.
 */
import type { Actor } from '../../domain/actor.js';
import {
  assertOrderTransition,
  assertPaymentTransition,
  StatusTransitionError,
  type PaymentChangeSource,
} from '../../domain/status-machines.js';
import type { OrderStatus, PaymentStatus } from '../../generated/prisma/enums.js';
import { AppError } from '../../lib/errors.js';
import type { Tx } from '../../lib/prisma.js';
import { writeAudit } from '../audit/service.js';
import { consumeReservations, receiveReturn, releaseReservations } from '../inventory/service.js';

export interface ChangeOrderStatusInput {
  orderId: string;
  to: OrderStatus;
  actor: Actor;
  note?: string;
  cancelReason?: string;
  /** Needed for DELIVERED -> RETURNED; worked out by the caller from settings. */
  returnWindowOpen?: boolean;
  requestId?: string;
}

const TIMESTAMP_FIELD: Partial<
  Record<OrderStatus, 'confirmedAt' | 'shippedAt' | 'deliveredAt' | 'cancelledAt'>
> = {
  CONFIRMED: 'confirmedAt',
  SHIPPED: 'shippedAt',
  DELIVERED: 'deliveredAt',
  CANCELLED: 'cancelledAt',
};

async function loadOrder(tx: Tx, orderId: string) {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      holdFromStatus: true,
      paymentStatus: true,
      paymentMethod: true,
      needsPhoneConfirm: true,
      phoneConfirmedAt: true,
    },
  });
  if (!order) throw new AppError(404, 'NOT_FOUND', 'Order not found');
  return order;
}

export async function changeOrderStatus(
  tx: Tx,
  input: ChangeOrderStatusInput,
): Promise<OrderStatus> {
  const order = await loadOrder(tx, input.orderId);
  const from = order.status;

  assertOrderTransition(from, input.to, {
    holdFromStatus: order.holdFromStatus,
    needsPhoneConfirm: order.needsPhoneConfirm,
    phoneConfirmed: order.phoneConfirmedAt !== null,
    ...(input.returnWindowOpen === undefined ? {} : { returnWindowOpen: input.returnWindowOpen }),
  });

  const timestampField = TIMESTAMP_FIELD[input.to];
  // Compare-and-set on the current status: if another request changed the order first, stop.
  const updated = await tx.order.updateMany({
    where: { id: order.id, status: from },
    data: {
      status: input.to,
      holdFromStatus: input.to === 'ON_HOLD' ? from : null,
      ...(timestampField ? { [timestampField]: new Date() } : {}),
      ...(input.to === 'CANCELLED' ? { cancelReason: input.cancelReason ?? null } : {}),
    },
  });
  if (updated.count !== 1) {
    throw new StatusTransitionError(
      'ORDER_CHANGED',
      'The order was changed by someone else; reload and try again',
      {
        from,
        to: input.to,
      },
    );
  }

  await tx.orderStatusEvent.create({
    data: {
      orderId: order.id,
      fromStatus: from,
      toStatus: input.to,
      actorType: input.actor.type,
      actorId: input.actor.id,
      note: input.note ?? null,
    },
  });

  // Stock side effects (PRD inventory rules).
  if (input.to === 'CANCELLED') {
    await releaseReservations(tx, { orderId: order.id, actor: input.actor, reason: 'RELEASED' });
  } else if (input.to === 'SHIPPED') {
    await consumeReservations(tx, order.id);
  } else if (input.to === 'RETURNED') {
    // The parcel is back: units wait in quarantine until someone inspects them (A-28).
    const items = await tx.orderItem.findMany({
      where: { orderId: order.id, variantId: { not: null } },
      select: { variantId: true, qty: true },
    });
    await receiveReturn(tx, {
      orderId: order.id,
      lines: items.flatMap((i) => (i.variantId ? [{ variantId: i.variantId, qty: i.qty }] : [])),
      actor: input.actor,
    });
  }

  if (input.actor.type === 'STAFF') {
    await writeAudit(tx, {
      actor: input.actor,
      action: 'order.status.change',
      entity: 'Order',
      entityId: order.id,
      before: { status: from },
      after: { status: input.to, note: input.note ?? null },
      requestId: input.requestId ?? null,
    });
  }

  return input.to;
}

export interface ChangePaymentStatusInput {
  orderId: string;
  to: PaymentStatus;
  actor: Actor;
  source: PaymentChangeSource;
  transactionId?: string;
  requestId?: string;
}

export async function changePaymentStatus(
  tx: Tx,
  input: ChangePaymentStatusInput,
): Promise<PaymentStatus> {
  const order = await loadOrder(tx, input.orderId);
  const from = order.paymentStatus;

  assertPaymentTransition(from, input.to, {
    method: order.paymentMethod,
    orderStatus: order.status,
    source: input.source,
  });

  const updated = await tx.order.updateMany({
    where: { id: order.id, paymentStatus: from },
    data: { paymentStatus: input.to },
  });
  if (updated.count !== 1) {
    throw new StatusTransitionError(
      'ORDER_CHANGED',
      'The payment was changed by someone else; reload and try again',
      {
        from,
        to: input.to,
      },
    );
  }

  await tx.paymentStatusEvent.create({
    data: {
      orderId: order.id,
      fromStatus: from,
      toStatus: input.to,
      actorType: input.actor.type,
      actorId: input.actor.id,
      transactionId: input.transactionId ?? null,
    },
  });

  if (input.actor.type === 'STAFF') {
    await writeAudit(tx, {
      actor: input.actor,
      action: 'order.payment_status.change',
      entity: 'Order',
      entityId: order.id,
      before: { paymentStatus: from },
      after: { paymentStatus: input.to, source: input.source },
      requestId: input.requestId ?? null,
    });
  }

  return input.to;
}
