import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { staffActor, SYSTEM_ACTOR } from '../../src/domain/actor.js';
import { StatusTransitionError } from '../../src/domain/status-machines.js';
import type { OrderStatus } from '../../src/generated/prisma/enums.js';
import { writeAudit } from '../../src/modules/audit/service.js';
import { reserveStock } from '../../src/modules/inventory/service.js';
import { changeOrderStatus, changePaymentStatus } from '../../src/modules/orders/status-service.js';
import { prisma, resetDatabase } from '../helpers/db.js';
import { createOrder, createStaffUser, createVariant } from '../helpers/fixtures.js';

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await prisma.$disconnect();
});

async function orderWithStock(options: { needsPhoneConfirm?: boolean } = {}) {
  const variant = await createVariant({ stockQty: 5 });
  const order = await createOrder(options);
  await prisma.$transaction((tx) =>
    reserveStock(tx, {
      orderId: order.id,
      lines: [{ variantId: variant.id, qty: 2 }],
      actor: SYSTEM_ACTOR,
      expiresAt: null,
    }),
  );
  return { variant, order };
}

async function move(
  orderId: string,
  to: OrderStatus,
  actorId: string,
  extra: { returnWindowOpen?: boolean } = {},
) {
  return prisma.$transaction((tx) =>
    changeOrderStatus(tx, { orderId, to, actor: staffActor(actorId), ...extra }),
  );
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof StatusTransitionError) return error.code;
    throw error;
  }
  throw new Error('expected a StatusTransitionError');
}

describe('changeOrderStatus', () => {
  it('walks a COD order to DELIVERED and PAID with a full timeline', async () => {
    const { order } = await orderWithStock();
    const user = await createStaffUser();
    for (const to of ['CONFIRMED', 'PROCESSING', 'SHIPPED', 'DELIVERED'] as const)
      await move(order.id, to, user.id);

    // Payment is still UNPAID: the machines are independent.
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).paymentStatus).toBe(
      'UNPAID',
    );

    await prisma.$transaction((tx) =>
      changePaymentStatus(tx, {
        orderId: order.id,
        to: 'PAID',
        actor: staffActor(user.id),
        source: 'COD_CASH_RECEIVED',
      }),
    );
    const final = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(final).toMatchObject({ status: 'DELIVERED', paymentStatus: 'PAID' });
    expect(final.confirmedAt).not.toBeNull();
    expect(final.shippedAt).not.toBeNull();
    expect(final.deliveredAt).not.toBeNull();

    const timeline = await prisma.orderStatusEvent.findMany({
      where: { orderId: order.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(timeline.map((e) => `${e.fromStatus}>${e.toStatus}`)).toEqual([
      'PENDING>CONFIRMED',
      'CONFIRMED>PROCESSING',
      'PROCESSING>SHIPPED',
      'SHIPPED>DELIVERED',
    ]);
    expect(await prisma.paymentStatusEvent.count({ where: { orderId: order.id } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { entityId: order.id } })).toBe(5);
    expect(
      await prisma.stockReservation.count({ where: { orderId: order.id, status: 'CONSUMED' } }),
    ).toBe(1);
  });

  it('rejects marking COD paid before delivery', async () => {
    const { order } = await orderWithStock();
    const user = await createStaffUser();
    await move(order.id, 'CONFIRMED', user.id);
    expect(
      await codeOf(
        prisma.$transaction((tx) =>
          changePaymentStatus(tx, {
            orderId: order.id,
            to: 'PAID',
            actor: staffActor(user.id),
            source: 'COD_CASH_RECEIVED',
          }),
        ),
      ),
    ).toBe('PAYMENT_NOT_CONFIRMED');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).paymentStatus).toBe(
      'UNPAID',
    );
  });

  it('releases reserved stock when an order is cancelled', async () => {
    const { order, variant } = await orderWithStock();
    const user = await createStaffUser();
    await prisma.$transaction((tx) =>
      changeOrderStatus(tx, {
        orderId: order.id,
        to: 'CANCELLED',
        actor: staffActor(user.id),
        cancelReason: 'Customer request',
      }),
    );
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockQty,
    ).toBe(5);
    const cancelled = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(cancelled).toMatchObject({ status: 'CANCELLED', cancelReason: 'Customer request' });
  });

  it('rejects an invalid move and writes nothing', async () => {
    const { order } = await orderWithStock();
    const user = await createStaffUser();
    expect(await codeOf(move(order.id, 'DELIVERED', user.id))).toBe('INVALID_ORDER_TRANSITION');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'PENDING',
    );
    expect(await prisma.orderStatusEvent.count()).toBe(0);
    expect(await prisma.auditLog.count()).toBe(0);
  });

  it('returns from ON_HOLD only to where it came from', async () => {
    const { order } = await orderWithStock();
    const user = await createStaffUser();
    await move(order.id, 'CONFIRMED', user.id);
    await move(order.id, 'ON_HOLD', user.id);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).holdFromStatus).toBe(
      'CONFIRMED',
    );
    expect(await codeOf(move(order.id, 'PENDING', user.id))).toBe('INVALID_ORDER_TRANSITION');
    await move(order.id, 'CONFIRMED', user.id);
    const resumed = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(resumed).toMatchObject({ status: 'CONFIRMED', holdFromStatus: null });
  });

  it('blocks confirmation of a risky order until the phone is confirmed', async () => {
    const { order } = await orderWithStock({ needsPhoneConfirm: true });
    const user = await createStaffUser();
    expect(await codeOf(move(order.id, 'CONFIRMED', user.id))).toBe('PHONE_CONFIRMATION_REQUIRED');
    await prisma.order.update({
      where: { id: order.id },
      data: { phoneConfirmedAt: new Date(), phoneConfirmedById: user.id },
    });
    await move(order.id, 'CONFIRMED', user.id);
  });

  it('lets only one of two simultaneous identical changes win (double click)', async () => {
    const { order } = await orderWithStock();
    const user = await createStaffUser();
    const results = await Promise.allSettled([
      move(order.id, 'CONFIRMED', user.id),
      move(order.id, 'CONFIRMED', user.id),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await prisma.orderStatusEvent.count({ where: { orderId: order.id } })).toBe(1);
  });

  it('enforces the return window for delivered orders', async () => {
    const { order } = await orderWithStock();
    const user = await createStaffUser();
    for (const to of ['CONFIRMED', 'PROCESSING', 'SHIPPED', 'DELIVERED'] as const)
      await move(order.id, to, user.id);
    expect(await codeOf(move(order.id, 'RETURNED', user.id, { returnWindowOpen: false }))).toBe(
      'RETURN_WINDOW_CLOSED',
    );
    await move(order.id, 'RETURNED', user.id, { returnWindowOpen: true });
  });

  it('does not audit system changes but still records the timeline', async () => {
    const { order } = await orderWithStock();
    await prisma.$transaction((tx) =>
      changeOrderStatus(tx, { orderId: order.id, to: 'CANCELLED', actor: SYSTEM_ACTOR }),
    );
    expect(await prisma.orderStatusEvent.count()).toBe(1);
    expect(await prisma.auditLog.count()).toBe(0);
  });
});

describe('audit log', () => {
  it('redacts personal data and is append-only', async () => {
    const user = await createStaffUser();
    await prisma.$transaction((tx) =>
      writeAudit(tx, {
        actor: staffActor(user.id),
        action: 'customer.block',
        entity: 'Customer',
        entityId: 'c1',
        before: { blocked: false, phone: '+8801712345678' },
        after: { blocked: true, reason: 'Fake orders from 01812345678' },
      }),
    );
    const entry = await prisma.auditLog.findFirstOrThrow();
    expect(JSON.stringify([entry.before, entry.after])).not.toMatch(/171234|181234/);
    expect(entry.before).toEqual({ blocked: false, phone: '[REDACTED]' });
    await expect(
      prisma.auditLog.update({ where: { id: entry.id }, data: { action: 'x.y' } }),
    ).rejects.toThrow(/append-only/);
    await expect(prisma.auditLog.delete({ where: { id: entry.id } })).rejects.toThrow(
      /append-only/,
    );
  });
});
