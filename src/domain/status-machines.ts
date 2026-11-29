/**
 * The ONLY place that defines which order-status and payment-status changes are allowed
 * (build rule 1). Order status and payment status are independent state machines: neither is
 * derived from the other. A few guards look at the other machine before allowing a move
 * (for example, COD becomes PAID only after delivery), but never change it.
 *
 * Transition tables follow docs/decisions.md A-13 (order) and the PRD payment lifecycle.
 */
import { AppError } from '../lib/errors.js';
import type { PaymentMethod } from '../generated/prisma/enums.js';
import { OrderStatus, PaymentStatus } from '../generated/prisma/enums.js';

export { OrderStatus, PaymentStatus };

type Table<S extends string> = Readonly<Record<S, readonly S[]>>;

export const ORDER_TRANSITIONS: Table<OrderStatus> = {
  PENDING: ['CONFIRMED', 'ON_HOLD', 'CANCELLED'],
  CONFIRMED: ['PROCESSING', 'ON_HOLD', 'CANCELLED'],
  PROCESSING: ['SHIPPED', 'ON_HOLD', 'CANCELLED'],
  // Leaving ON_HOLD returns to the status it came from (guard below), or cancels.
  ON_HOLD: ['PENDING', 'CONFIRMED', 'PROCESSING', 'CANCELLED'],
  SHIPPED: ['DELIVERED', 'FAILED'],
  // FAILED = a delivery attempt failed: try again, or the parcel comes back.
  FAILED: ['SHIPPED', 'RETURNED'],
  DELIVERED: ['RETURNED'],
  CANCELLED: [],
  RETURNED: [],
};

export const PAYMENT_TRANSITIONS: Table<PaymentStatus> = {
  UNPAID: ['PENDING', 'PAID'],
  PENDING: ['PAID', 'FAILED', 'UNPAID'],
  FAILED: ['PENDING', 'UNPAID'],
  PAID: ['PARTIALLY_REFUNDED', 'REFUNDED'],
  // A further partial refund keeps the status; the Refund rows carry the amounts.
  PARTIALLY_REFUNDED: ['PARTIALLY_REFUNDED', 'REFUNDED'],
  REFUNDED: [],
};

export const TERMINAL_ORDER_STATUSES: readonly OrderStatus[] = ['CANCELLED', 'RETURNED'];

export class StatusTransitionError extends AppError {
  constructor(code: string, message: string, details: Record<string, unknown>) {
    super(409, code, message, details);
    this.name = 'StatusTransitionError';
  }
}

export function canTransitionOrder(from: OrderStatus, to: OrderStatus): boolean {
  return ORDER_TRANSITIONS[from].includes(to);
}

export function canTransitionPayment(from: PaymentStatus, to: PaymentStatus): boolean {
  return PAYMENT_TRANSITIONS[from].includes(to);
}

export interface OrderTransitionContext {
  /** Status recorded when the order went ON_HOLD. Required to leave ON_HOLD. */
  holdFromStatus: OrderStatus | null;
  /** Set by the risk score; such an order needs a phone confirmation before CONFIRMED. */
  needsPhoneConfirm: boolean;
  phoneConfirmed: boolean;
  /** Required for DELIVERED -> RETURNED: whether the return window is still open (A-26 default 7 days). */
  returnWindowOpen?: boolean;
}

export function assertOrderTransition(
  from: OrderStatus,
  to: OrderStatus,
  context: OrderTransitionContext,
): void {
  if (!canTransitionOrder(from, to)) {
    throw new StatusTransitionError(
      'INVALID_ORDER_TRANSITION',
      `An order cannot move from ${from} to ${to}`,
      { from, to },
    );
  }
  if (from === 'ON_HOLD' && to !== 'CANCELLED' && to !== context.holdFromStatus) {
    throw new StatusTransitionError(
      'INVALID_ORDER_TRANSITION',
      `An order on hold can only return to ${context.holdFromStatus ?? 'its previous status'} or be cancelled`,
      { from, to, holdFromStatus: context.holdFromStatus },
    );
  }
  if (to === 'CONFIRMED' && context.needsPhoneConfirm && !context.phoneConfirmed) {
    throw new StatusTransitionError(
      'PHONE_CONFIRMATION_REQUIRED',
      'This order needs a phone confirmation before it can be confirmed',
      { from, to },
    );
  }
  if (from === 'DELIVERED' && to === 'RETURNED' && context.returnWindowOpen !== true) {
    throw new StatusTransitionError(
      'RETURN_WINDOW_CLOSED',
      'The return window for this order has closed',
      { from, to },
    );
  }
}

/** Who or what is asking for a payment-status change. Only verified sources may mark online payments paid. */
export type PaymentChangeSource =
  | 'COD_CASH_RECEIVED'
  | 'GATEWAY_WEBHOOK_VERIFIED'
  | 'GATEWAY_RETURN_URL'
  | 'STAFF'
  | 'SYSTEM';

export interface PaymentTransitionContext {
  method: PaymentMethod;
  orderStatus: OrderStatus;
  source: PaymentChangeSource;
}

export function assertPaymentTransition(
  from: PaymentStatus,
  to: PaymentStatus,
  context: PaymentTransitionContext,
): void {
  if (!canTransitionPayment(from, to)) {
    throw new StatusTransitionError(
      'INVALID_PAYMENT_TRANSITION',
      `A payment cannot move from ${from} to ${to}`,
      { from, to },
    );
  }
  if (to === 'PAID') {
    if (context.method === 'COD') {
      // PRD: a COD order becomes PAID when delivery is confirmed and cash is received.
      if (context.source !== 'COD_CASH_RECEIVED' || context.orderStatus !== 'DELIVERED') {
        throw new StatusTransitionError(
          'PAYMENT_NOT_CONFIRMED',
          'A cash-on-delivery order is marked paid only when it is delivered and the cash is received',
          { from, to },
        );
      }
    } else if (context.source !== 'GATEWAY_WEBHOOK_VERIFIED') {
      // PRD / FR-08: never from the return URL or by hand; only a verified server webhook.
      throw new StatusTransitionError(
        'PAYMENT_NOT_CONFIRMED',
        'An online payment is marked paid only from a verified gateway webhook',
        { from, to },
      );
    }
  }
  if ((to === 'PENDING' || to === 'FAILED') && context.method === 'COD') {
    throw new StatusTransitionError(
      'INVALID_PAYMENT_TRANSITION',
      `Cash-on-delivery payments do not use the ${to} status`,
      { from, to },
    );
  }
}
