import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { staffActor, SYSTEM_ACTOR } from '../../src/domain/actor.js';
import {
  adjustStock,
  consumeReservations,
  findOrdersWithExpiredReservations,
  InventoryError,
  receiveReturn,
  releaseReservations,
  reserveStock,
  resolveQuarantine,
} from '../../src/modules/inventory/service.js';
import { prisma, resetDatabase } from '../helpers/db.js';
import { createOrder, createStaffUser, createVariant } from '../helpers/fixtures.js';

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await prisma.$disconnect();
});

async function stockOf(variantId: string) {
  const v = await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } });
  return { stock: v.stockQty, quarantine: v.quarantineQty };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof InventoryError) return error.code;
    throw error;
  }
  throw new Error('expected an InventoryError');
}

describe('reserveStock', () => {
  it('takes stock, records the reservation and a movement', async () => {
    const variant = await createVariant({ stockQty: 5 });
    const order = await createOrder();
    await prisma.$transaction((tx) =>
      reserveStock(tx, {
        orderId: order.id,
        lines: [{ variantId: variant.id, qty: 2 }],
        actor: SYSTEM_ACTOR,
        expiresAt: null,
      }),
    );
    expect(await stockOf(variant.id)).toEqual({ stock: 3, quarantine: 0 });
    const reservation = await prisma.stockReservation.findFirstOrThrow({
      where: { orderId: order.id },
    });
    expect(reservation).toMatchObject({ qty: 2, status: 'ACTIVE' });
    const movements = await prisma.inventoryMovement.findMany({ where: { variantId: variant.id } });
    expect(movements).toHaveLength(1);
    expect(movements[0]).toMatchObject({
      qtyChange: -2,
      qtyAfter: 3,
      reason: 'RESERVED',
      orderId: order.id,
    });
  });

  it('rolls back every line when one line is out of stock', async () => {
    const plenty = await createVariant({ stockQty: 5 });
    const scarce = await createVariant({ stockQty: 1 });
    const order = await createOrder();
    const code = await codeOf(
      prisma.$transaction((tx) =>
        reserveStock(tx, {
          orderId: order.id,
          lines: [
            { variantId: plenty.id, qty: 2 },
            { variantId: scarce.id, qty: 2 },
          ],
          actor: SYSTEM_ACTOR,
          expiresAt: null,
        }),
      ),
    );
    expect(code).toBe('OUT_OF_STOCK');
    expect((await stockOf(plenty.id)).stock).toBe(5);
    expect((await stockOf(scarce.id)).stock).toBe(1);
    expect(await prisma.stockReservation.count()).toBe(0);
    expect(await prisma.inventoryMovement.count()).toBe(0);
  });

  it('refuses inactive variants', async () => {
    const variant = await createVariant({ stockQty: 5, isActive: false });
    const order = await createOrder();
    const code = await codeOf(
      prisma.$transaction((tx) =>
        reserveStock(tx, {
          orderId: order.id,
          lines: [{ variantId: variant.id, qty: 1 }],
          actor: SYSTEM_ACTOR,
          expiresAt: null,
        }),
      ),
    );
    expect(code).toBe('OUT_OF_STOCK');
  });

  it('never sells the last jersey twice when two checkouts race', async () => {
    const variant = await createVariant({ stockQty: 1 });
    const [first, second] = await Promise.all([createOrder(), createOrder()]);
    const attempt = (orderId: string) =>
      prisma.$transaction((tx) =>
        reserveStock(tx, {
          orderId,
          lines: [{ variantId: variant.id, qty: 1 }],
          actor: SYSTEM_ACTOR,
          expiresAt: null,
        }),
      );
    const results = await Promise.allSettled([attempt(first.id), attempt(second.id)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected');
    expect(rejected && (rejected.reason as InventoryError).code).toBe('OUT_OF_STOCK');
    expect((await stockOf(variant.id)).stock).toBe(0);
    expect(await prisma.stockReservation.count()).toBe(1);
  });

  it('sells exactly the stock available under heavy concurrency', async () => {
    const variant = await createVariant({ stockQty: 5 });
    const orders = await Promise.all(Array.from({ length: 20 }, () => createOrder()));
    const results = await Promise.allSettled(
      orders.map((order) =>
        prisma.$transaction((tx) =>
          reserveStock(tx, {
            orderId: order.id,
            lines: [{ variantId: variant.id, qty: 1 }],
            actor: SYSTEM_ACTOR,
            expiresAt: null,
          }),
        ),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
    expect((await stockOf(variant.id)).stock).toBe(0);
    expect(await prisma.inventoryMovement.count({ where: { reason: 'RESERVED' } })).toBe(5);
  });
});

describe('database guards', () => {
  it('rejects negative stock even from code that skips the service', async () => {
    const variant = await createVariant({ stockQty: 1 });
    await expect(
      prisma.productVariant.update({ where: { id: variant.id }, data: { stockQty: -1 } }),
    ).rejects.toThrow();
    expect((await stockOf(variant.id)).stock).toBe(1);
  });

  it('keeps inventory movements append-only', async () => {
    const variant = await createVariant({ stockQty: 5 });
    const order = await createOrder();
    await prisma.$transaction((tx) =>
      reserveStock(tx, {
        orderId: order.id,
        lines: [{ variantId: variant.id, qty: 1 }],
        actor: SYSTEM_ACTOR,
        expiresAt: null,
      }),
    );
    const movement = await prisma.inventoryMovement.findFirstOrThrow();
    await expect(
      prisma.inventoryMovement.update({ where: { id: movement.id }, data: { qtyChange: -5 } }),
    ).rejects.toThrow(/append-only/);
    await expect(prisma.inventoryMovement.delete({ where: { id: movement.id } })).rejects.toThrow(
      /append-only/,
    );
  });

  it('requires a note on manual movements at the database level', async () => {
    const variant = await createVariant();
    await expect(
      prisma.inventoryMovement.create({
        data: {
          variantId: variant.id,
          bucket: 'SELLABLE',
          qtyChange: -1,
          qtyAfter: 9,
          reason: 'DAMAGE',
        },
      }),
    ).rejects.toThrow();
  });
});

describe('releaseReservations and consumeReservations', () => {
  async function reserved(qty = 2) {
    const variant = await createVariant({ stockQty: 5 });
    const order = await createOrder();
    await prisma.$transaction((tx) =>
      reserveStock(tx, {
        orderId: order.id,
        lines: [{ variantId: variant.id, qty }],
        actor: SYSTEM_ACTOR,
        expiresAt: null,
      }),
    );
    return { variant, order };
  }

  it('returns stock once, even when called twice', async () => {
    const { variant, order } = await reserved();
    const first = await prisma.$transaction((tx) =>
      releaseReservations(tx, { orderId: order.id, actor: SYSTEM_ACTOR, reason: 'RELEASED' }),
    );
    const second = await prisma.$transaction((tx) =>
      releaseReservations(tx, { orderId: order.id, actor: SYSTEM_ACTOR, reason: 'RELEASED' }),
    );
    expect([first, second]).toEqual([1, 0]);
    expect((await stockOf(variant.id)).stock).toBe(5);
    expect(
      await prisma.inventoryMovement.count({ where: { reason: 'RESERVATION_RELEASED' } }),
    ).toBe(1);
  });

  it('returns stock once when two releases race', async () => {
    const { variant, order } = await reserved();
    await Promise.allSettled([
      prisma.$transaction((tx) =>
        releaseReservations(tx, { orderId: order.id, actor: SYSTEM_ACTOR, reason: 'RELEASED' }),
      ),
      prisma.$transaction((tx) =>
        releaseReservations(tx, { orderId: order.id, actor: SYSTEM_ACTOR, reason: 'EXPIRED' }),
      ),
    ]);
    expect((await stockOf(variant.id)).stock).toBe(5);
    expect(await prisma.inventoryMovement.count({ where: { qtyChange: { gt: 0 } } })).toBe(1);
  });

  it('does not return consumed (shipped) stock', async () => {
    const { variant, order } = await reserved();
    expect(await prisma.$transaction((tx) => consumeReservations(tx, order.id))).toBe(1);
    await prisma.$transaction((tx) =>
      releaseReservations(tx, { orderId: order.id, actor: SYSTEM_ACTOR, reason: 'RELEASED' }),
    );
    expect((await stockOf(variant.id)).stock).toBe(3);
  });

  it('finds orders whose reservations have expired', async () => {
    const variant = await createVariant({ stockQty: 5 });
    const [expired, live, cod] = await Promise.all([createOrder(), createOrder(), createOrder()]);
    const now = new Date('2026-11-29T12:00:00Z');
    await prisma.$transaction(async (tx) => {
      await reserveStock(tx, {
        orderId: expired.id,
        lines: [{ variantId: variant.id, qty: 1 }],
        actor: SYSTEM_ACTOR,
        expiresAt: new Date('2026-11-29T11:45:00Z'),
      });
      await reserveStock(tx, {
        orderId: live.id,
        lines: [{ variantId: variant.id, qty: 1 }],
        actor: SYSTEM_ACTOR,
        expiresAt: new Date('2026-11-29T12:10:00Z'),
      });
      await reserveStock(tx, {
        orderId: cod.id,
        lines: [{ variantId: variant.id, qty: 1 }],
        actor: SYSTEM_ACTOR,
        expiresAt: null,
      });
    });
    expect(await prisma.$transaction((tx) => findOrdersWithExpiredReservations(tx, now))).toEqual([
      expired.id,
    ]);
  });
});

describe('adjustStock', () => {
  it('moves stock with a reason, a note, a movement and an audit entry', async () => {
    const variant = await createVariant({ stockQty: 4 });
    const user = await createStaffUser();
    const level = await prisma.$transaction((tx) =>
      adjustStock(tx, {
        variantId: variant.id,
        qty: 3,
        reason: 'DAMAGE',
        note: 'Torn seam',
        actor: staffActor(user.id),
      }),
    );
    expect(level).toBe(1);
    const movement = await prisma.inventoryMovement.findFirstOrThrow();
    expect(movement).toMatchObject({
      qtyChange: -3,
      qtyAfter: 1,
      reason: 'DAMAGE',
      note: 'Torn seam',
      actorId: user.id,
    });
    const audit = await prisma.auditLog.findFirstOrThrow();
    expect(audit).toMatchObject({
      action: 'variant.stock.adjust',
      entityId: variant.id,
      actorId: user.id,
      actorType: 'STAFF',
    });
    expect(audit.before).toEqual({ stockQty: 4 });
    expect(audit.after).toMatchObject({ stockQty: 1, reason: 'DAMAGE' });
  });

  it('refuses to go below zero and changes nothing', async () => {
    const variant = await createVariant({ stockQty: 2 });
    const user = await createStaffUser();
    const code = await codeOf(
      prisma.$transaction((tx) =>
        adjustStock(tx, {
          variantId: variant.id,
          qty: 3,
          reason: 'LOSS',
          note: 'Missing',
          actor: staffActor(user.id),
        }),
      ),
    );
    expect(code).toBe('INSUFFICIENT_STOCK');
    expect((await stockOf(variant.id)).stock).toBe(2);
    expect(await prisma.auditLog.count()).toBe(0);
  });

  it.each(['', '   '])('requires a note (%j)', async (note) => {
    const variant = await createVariant();
    const user = await createStaffUser();
    expect(
      await codeOf(
        prisma.$transaction((tx) =>
          adjustStock(tx, {
            variantId: variant.id,
            qty: 1,
            reason: 'RESTOCK',
            note,
            actor: staffActor(user.id),
          }),
        ),
      ),
    ).toBe('NOTE_REQUIRED');
  });
});

describe('returns', () => {
  it('keeps returned units out of sale until restocked', async () => {
    const variant = await createVariant({ stockQty: 0 });
    const order = await createOrder();
    const user = await createStaffUser();
    await prisma.$transaction((tx) =>
      receiveReturn(tx, {
        orderId: order.id,
        lines: [{ variantId: variant.id, qty: 2 }],
        actor: staffActor(user.id),
      }),
    );
    expect(await stockOf(variant.id)).toEqual({ stock: 0, quarantine: 2 });

    await prisma.$transaction((tx) =>
      resolveQuarantine(tx, {
        variantId: variant.id,
        qty: 1,
        outcome: 'RESTOCK',
        note: 'As new',
        actor: staffActor(user.id),
      }),
    );
    await prisma.$transaction((tx) =>
      resolveQuarantine(tx, {
        variantId: variant.id,
        qty: 1,
        outcome: 'WRITE_OFF',
        note: 'Stained',
        actor: staffActor(user.id),
      }),
    );
    expect(await stockOf(variant.id)).toEqual({ stock: 1, quarantine: 0 });
    expect(await prisma.auditLog.count()).toBe(2);
    const reasons = (
      await prisma.inventoryMovement.findMany({ orderBy: { createdAt: 'asc' } })
    ).map((m) => `${m.bucket}:${m.reason}:${m.qtyChange}`);
    expect(reasons).toEqual([
      'QUARANTINE:RETURN_RECEIVED:2',
      'QUARANTINE:RETURN_RESTOCKED:-1',
      'SELLABLE:RETURN_RESTOCKED:1',
      'QUARANTINE:RETURN_WRITTEN_OFF:-1',
    ]);
  });

  it('cannot resolve more units than are waiting', async () => {
    const variant = await createVariant({ stockQty: 0 });
    const user = await createStaffUser();
    expect(
      await codeOf(
        prisma.$transaction((tx) =>
          resolveQuarantine(tx, {
            variantId: variant.id,
            qty: 1,
            outcome: 'RESTOCK',
            note: '',
            actor: staffActor(user.id),
          }),
        ),
      ),
    ).toBe('INSUFFICIENT_QUARANTINE');
  });
});
