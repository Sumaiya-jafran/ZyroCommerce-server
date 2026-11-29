import { describe, expect, it } from 'vitest';

import {
  assertOrderTransition,
  assertPaymentTransition,
  canTransitionOrder,
  canTransitionPayment,
  ORDER_TRANSITIONS,
  PAYMENT_TRANSITIONS,
  StatusTransitionError,
  type OrderTransitionContext,
  type PaymentTransitionContext,
} from '../../src/domain/status-machines.js';
import { OrderStatus, PaymentStatus } from '../../src/generated/prisma/enums.js';

const ORDER = Object.values(OrderStatus);
const PAYMENT = Object.values(PaymentStatus);

// Written out independently of the module, so a change to the table must also change this test.
const EXPECTED_ORDER = new Set([
  'PENDING>CONFIRMED',
  'PENDING>ON_HOLD',
  'PENDING>CANCELLED',
  'CONFIRMED>PROCESSING',
  'CONFIRMED>ON_HOLD',
  'CONFIRMED>CANCELLED',
  'PROCESSING>SHIPPED',
  'PROCESSING>ON_HOLD',
  'PROCESSING>CANCELLED',
  'ON_HOLD>PENDING',
  'ON_HOLD>CONFIRMED',
  'ON_HOLD>PROCESSING',
  'ON_HOLD>CANCELLED',
  'SHIPPED>DELIVERED',
  'SHIPPED>FAILED',
  'FAILED>SHIPPED',
  'FAILED>RETURNED',
  'DELIVERED>RETURNED',
]);

const EXPECTED_PAYMENT = new Set([
  'UNPAID>PENDING',
  'UNPAID>PAID',
  'PENDING>PAID',
  'PENDING>FAILED',
  'PENDING>UNPAID',
  'FAILED>PENDING',
  'FAILED>UNPAID',
  'PAID>PARTIALLY_REFUNDED',
  'PAID>REFUNDED',
  'PARTIALLY_REFUNDED>PARTIALLY_REFUNDED',
  'PARTIALLY_REFUNDED>REFUNDED',
]);

const orderPairs = ORDER.flatMap((from) => ORDER.map((to) => [from, to] as const));
const paymentPairs = PAYMENT.flatMap((from) => PAYMENT.map((to) => [from, to] as const));

/** A context that satisfies every guard, so only the table decides. */
function permissiveOrderContext(from: OrderStatus, to: OrderStatus): OrderTransitionContext {
  return {
    holdFromStatus: from === 'ON_HOLD' ? to : null,
    needsPhoneConfirm: false,
    phoneConfirmed: false,
    returnWindowOpen: true,
  };
}

function captureError(fn: () => void): StatusTransitionError {
  try {
    fn();
  } catch (error) {
    if (error instanceof StatusTransitionError) return error;
    throw error;
  }
  throw new Error('expected a StatusTransitionError');
}

describe('order status machine', () => {
  it('covers every status in the table', () => {
    expect(Object.keys(ORDER_TRANSITIONS).sort()).toEqual([...ORDER].sort());
  });

  it.each(orderPairs)('%s -> %s matches the approved table', (from, to) => {
    const allowed = EXPECTED_ORDER.has(`${from}>${to}`);
    expect(canTransitionOrder(from, to)).toBe(allowed);
    const attempt = () => {
      assertOrderTransition(from, to, permissiveOrderContext(from, to));
    };
    if (allowed) {
      expect(attempt).not.toThrow();
    } else {
      const error = captureError(attempt);
      expect(error.code).toBe('INVALID_ORDER_TRANSITION');
      expect(error.status).toBe(409);
    }
  });

  it('treats CANCELLED and RETURNED as terminal', () => {
    for (const to of ORDER) {
      expect(canTransitionOrder('CANCELLED', to)).toBe(false);
      expect(canTransitionOrder('RETURNED', to)).toBe(false);
    }
  });

  it('only leaves ON_HOLD for the status it came from, or CANCELLED', () => {
    const context = {
      holdFromStatus: 'CONFIRMED' as const,
      needsPhoneConfirm: false,
      phoneConfirmed: false,
    };
    expect(() => {
      assertOrderTransition('ON_HOLD', 'CONFIRMED', context);
    }).not.toThrow();
    expect(() => {
      assertOrderTransition('ON_HOLD', 'CANCELLED', context);
    }).not.toThrow();
    expect(
      captureError(() => {
        assertOrderTransition('ON_HOLD', 'PROCESSING', context);
      }).code,
    ).toBe('INVALID_ORDER_TRANSITION');
    expect(
      captureError(() => {
        assertOrderTransition('ON_HOLD', 'PENDING', { ...context, holdFromStatus: null });
      }).code,
    ).toBe('INVALID_ORDER_TRANSITION');
  });

  it('requires phone confirmation for risky orders before CONFIRMED', () => {
    const risky = { holdFromStatus: null, needsPhoneConfirm: true, phoneConfirmed: false };
    expect(
      captureError(() => {
        assertOrderTransition('PENDING', 'CONFIRMED', risky);
      }).code,
    ).toBe('PHONE_CONFIRMATION_REQUIRED');
    expect(() => {
      assertOrderTransition('PENDING', 'CONFIRMED', { ...risky, phoneConfirmed: true });
    }).not.toThrow();
    // Cancelling a risky order needs no confirmation.
    expect(() => {
      assertOrderTransition('PENDING', 'CANCELLED', risky);
    }).not.toThrow();
  });

  it('allows DELIVERED -> RETURNED only while the return window is open', () => {
    const base = { holdFromStatus: null, needsPhoneConfirm: false, phoneConfirmed: false };
    expect(
      captureError(() => {
        assertOrderTransition('DELIVERED', 'RETURNED', base);
      }).code,
    ).toBe('RETURN_WINDOW_CLOSED');
    expect(
      captureError(() => {
        assertOrderTransition('DELIVERED', 'RETURNED', { ...base, returnWindowOpen: false });
      }).code,
    ).toBe('RETURN_WINDOW_CLOSED');
    expect(() => {
      assertOrderTransition('DELIVERED', 'RETURNED', { ...base, returnWindowOpen: true });
    }).not.toThrow();
    // A failed delivery coming back is not a customer return, so no window applies.
    expect(() => {
      assertOrderTransition('FAILED', 'RETURNED', base);
    }).not.toThrow();
  });
});

describe('payment status machine', () => {
  it('covers every status in the table', () => {
    expect(Object.keys(PAYMENT_TRANSITIONS).sort()).toEqual([...PAYMENT].sort());
  });

  /** Online payment, verified webhook, delivered order: only the table decides. */
  const permissive: PaymentTransitionContext = {
    method: 'ONLINE',
    orderStatus: 'DELIVERED',
    source: 'GATEWAY_WEBHOOK_VERIFIED',
  };

  it.each(paymentPairs)('%s -> %s matches the approved table', (from, to) => {
    const allowed = EXPECTED_PAYMENT.has(`${from}>${to}`);
    expect(canTransitionPayment(from, to)).toBe(allowed);
    const attempt = () => {
      assertPaymentTransition(from, to, permissive);
    };
    if (allowed) {
      expect(attempt).not.toThrow();
    } else {
      expect(captureError(attempt).code).toBe('INVALID_PAYMENT_TRANSITION');
    }
  });

  it('marks COD paid only when delivered and cash is received', () => {
    const cod = { method: 'COD' as const, source: 'COD_CASH_RECEIVED' as const };
    expect(() => {
      assertPaymentTransition('UNPAID', 'PAID', { ...cod, orderStatus: 'DELIVERED' });
    }).not.toThrow();
    for (const orderStatus of ['PENDING', 'CONFIRMED', 'PROCESSING', 'SHIPPED'] as const) {
      expect(
        captureError(() => {
          assertPaymentTransition('UNPAID', 'PAID', { ...cod, orderStatus });
        }).code,
      ).toBe('PAYMENT_NOT_CONFIRMED');
    }
    expect(
      captureError(() => {
        assertPaymentTransition('UNPAID', 'PAID', {
          method: 'COD',
          orderStatus: 'DELIVERED',
          source: 'STAFF',
        });
      }).code,
    ).toBe('PAYMENT_NOT_CONFIRMED');
  });

  it('lets a COD order be confirmed while UNPAID: the machines are independent', () => {
    expect(() => {
      assertOrderTransition('PENDING', 'CONFIRMED', {
        holdFromStatus: null,
        needsPhoneConfirm: false,
        phoneConfirmed: false,
      });
    }).not.toThrow();
  });

  it.each(['GATEWAY_RETURN_URL', 'STAFF', 'SYSTEM', 'COD_CASH_RECEIVED'] as const)(
    'never marks an online payment paid from %s',
    (source) => {
      expect(
        captureError(() => {
          assertPaymentTransition('PENDING', 'PAID', {
            method: 'ONLINE',
            orderStatus: 'CONFIRMED',
            source,
          });
        }).code,
      ).toBe('PAYMENT_NOT_CONFIRMED');
    },
  );

  it('does not use PENDING or FAILED for COD', () => {
    const cod = {
      method: 'COD' as const,
      orderStatus: 'CONFIRMED' as const,
      source: 'SYSTEM' as const,
    };
    expect(
      captureError(() => {
        assertPaymentTransition('UNPAID', 'PENDING', cod);
      }).code,
    ).toBe('INVALID_PAYMENT_TRANSITION');
  });

  it('never leaves REFUNDED', () => {
    for (const to of PAYMENT) expect(canTransitionPayment('REFUNDED', to)).toBe(false);
  });
});
