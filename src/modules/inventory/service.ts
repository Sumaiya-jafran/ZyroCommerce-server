/**
 * Stock changes (build rule 2, PRD inventory rules, FR-14).
 *
 * - Stock is per variant. `stockQty` is what can still be sold; reserving takes stock out of it.
 * - Every change is one conditional UPDATE (`... WHERE stockQty >= qty`), so two checkouts can never
 *   sell the last jersey twice. The CHECK constraint `stockQty >= 0` is the database backstop.
 * - Every change writes an InventoryMovement in the same transaction. Manual changes also write an
 *   AuditLog entry.
 * - Returned units go to `quarantineQty` and are not sellable until an admin restocks or writes them off.
 *
 * Every function takes a transaction client; callers decide the transaction boundary.
 */
import type { Actor } from '../../domain/actor.js';
import type { MovementReason, StockBucket } from '../../generated/prisma/enums.js';
import { AppError } from '../../lib/errors.js';
import type { Tx } from '../../lib/prisma.js';
import { writeAudit } from '../audit/service.js';

export class InventoryError extends AppError {
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(422, code, message, details);
    this.name = 'InventoryError';
  }
}

export interface StockLine {
  variantId: string;
  qty: number;
}

function assertPositiveQty(qty: number): void {
  if (!Number.isSafeInteger(qty) || qty <= 0) {
    throw new InventoryError('INVALID_QUANTITY', 'Quantity must be a whole number above zero', {
      qty,
    });
  }
}

interface LevelRow {
  level: number;
}

/** Atomically moves `delta` units in or out of a bucket. Returns the new level, or null if it would go below zero. */
async function shiftBucket(
  tx: Tx,
  variantId: string,
  bucket: StockBucket,
  delta: number,
  options: { requireActive?: boolean } = {},
): Promise<number | null> {
  const requireActive = options.requireActive ?? false;
  const rows =
    bucket === 'SELLABLE'
      ? await tx.$queryRaw<LevelRow[]>`
          UPDATE "ProductVariant"
             SET "stockQty" = "stockQty" + ${delta}, "updatedAt" = now()
           WHERE "id" = ${variantId}::uuid
             AND "stockQty" + ${delta} >= 0
             AND (${!requireActive} OR "isActive")
       RETURNING "stockQty" AS level`
      : await tx.$queryRaw<LevelRow[]>`
          UPDATE "ProductVariant"
             SET "quarantineQty" = "quarantineQty" + ${delta}, "updatedAt" = now()
           WHERE "id" = ${variantId}::uuid
             AND "quarantineQty" + ${delta} >= 0
       RETURNING "quarantineQty" AS level`;
  return rows[0]?.level ?? null;
}

async function recordMovement(
  tx: Tx,
  data: {
    variantId: string;
    bucket: StockBucket;
    qtyChange: number;
    qtyAfter: number;
    reason: MovementReason;
    actor: Actor;
    orderId?: string | null;
    note?: string | null;
  },
): Promise<void> {
  await tx.inventoryMovement.create({
    data: {
      variantId: data.variantId,
      bucket: data.bucket,
      qtyChange: data.qtyChange,
      qtyAfter: data.qtyAfter,
      reason: data.reason,
      actorId: data.actor.id,
      orderId: data.orderId ?? null,
      note: data.note ?? null,
    },
  });
}

async function variantExists(tx: Tx, variantId: string): Promise<boolean> {
  return (await tx.productVariant.count({ where: { id: variantId } })) === 1;
}

/**
 * Reserves stock for an order. All lines succeed or the whole call throws (and the caller's
 * transaction rolls back). Lines are processed in variant-id order so concurrent orders lock rows
 * in the same order and cannot deadlock.
 */
export async function reserveStock(
  tx: Tx,
  input: { orderId: string; lines: readonly StockLine[]; actor: Actor; expiresAt: Date | null },
): Promise<void> {
  const merged = new Map<string, number>();
  for (const line of input.lines) {
    assertPositiveQty(line.qty);
    merged.set(line.variantId, (merged.get(line.variantId) ?? 0) + line.qty);
  }
  const ordered = [...merged].sort(([a], [b]) => a.localeCompare(b));

  for (const [variantId, qty] of ordered) {
    const level = await shiftBucket(tx, variantId, 'SELLABLE', -qty, { requireActive: true });
    if (level === null) {
      throw new InventoryError('OUT_OF_STOCK', 'Not enough stock for an item in this order', {
        variantId,
        requested: qty,
      });
    }
    await tx.stockReservation.create({
      data: {
        variantId,
        orderId: input.orderId,
        qty,
        status: 'ACTIVE',
        expiresAt: input.expiresAt,
      },
    });
    await recordMovement(tx, {
      variantId,
      bucket: 'SELLABLE',
      qtyChange: -qty,
      qtyAfter: level,
      reason: 'RESERVED',
      actor: input.actor,
      orderId: input.orderId,
    });
  }
}

/**
 * Returns an order's ACTIVE reservations to stock. Safe to call twice: a reservation already
 * released, expired or consumed is skipped, so stock is never returned twice.
 */
export async function releaseReservations(
  tx: Tx,
  input: { orderId: string; actor: Actor; reason: 'RELEASED' | 'EXPIRED' },
): Promise<number> {
  const reservations = await tx.stockReservation.findMany({
    where: { orderId: input.orderId, status: 'ACTIVE' },
    orderBy: { variantId: 'asc' },
  });
  let released = 0;
  for (const reservation of reservations) {
    const claimed = await tx.stockReservation.updateMany({
      where: { id: reservation.id, status: 'ACTIVE' },
      data: { status: input.reason, resolvedAt: new Date() },
    });
    if (claimed.count !== 1) continue; // someone else resolved it first
    const level = await shiftBucket(tx, reservation.variantId, 'SELLABLE', reservation.qty);
    if (level === null) throw new Error('Variant disappeared while releasing a reservation');
    await recordMovement(tx, {
      variantId: reservation.variantId,
      bucket: 'SELLABLE',
      qtyChange: reservation.qty,
      qtyAfter: level,
      reason: input.reason === 'EXPIRED' ? 'RESERVATION_EXPIRED' : 'RESERVATION_RELEASED',
      actor: input.actor,
      orderId: input.orderId,
    });
    released += 1;
  }
  return released;
}

/** Marks an order's reservations as consumed when it ships. Stock was already taken at reservation. */
export async function consumeReservations(tx: Tx, orderId: string): Promise<number> {
  const result = await tx.stockReservation.updateMany({
    where: { orderId, status: 'ACTIVE' },
    data: { status: 'CONSUMED', resolvedAt: new Date() },
  });
  return result.count;
}

/** Ids of orders that hold at least one reservation past its expiry time (used by the worker). */
export async function findOrdersWithExpiredReservations(
  tx: Tx,
  now: Date,
  limit = 100,
): Promise<string[]> {
  const rows = await tx.stockReservation.findMany({
    where: { status: 'ACTIVE', expiresAt: { lte: now } },
    select: { orderId: true },
    distinct: ['orderId'],
    take: limit,
  });
  return rows.map((row) => row.orderId);
}

const MANUAL_REASONS = {
  INITIAL_STOCK: 1,
  RESTOCK: 1,
  ADJUSTMENT_UP: 1,
  ADJUSTMENT_DOWN: -1,
  DAMAGE: -1,
  LOSS: -1,
} as const satisfies Partial<Record<MovementReason, 1 | -1>>;

export type ManualReason = keyof typeof MANUAL_REASONS;

/**
 * A staff stock change (FR-14): requires a reason and a note, writes a movement and an audit entry.
 * `qty` is always positive; the reason decides the direction.
 */
export async function adjustStock(
  tx: Tx,
  input: {
    variantId: string;
    qty: number;
    reason: ManualReason;
    note: string;
    actor: Actor;
    requestId?: string;
  },
): Promise<number> {
  assertPositiveQty(input.qty);
  const note = input.note.trim();
  if (note.length === 0) {
    throw new InventoryError('NOTE_REQUIRED', 'A stock adjustment needs a note explaining why');
  }
  const delta = MANUAL_REASONS[input.reason] * input.qty;
  const level = await shiftBucket(tx, input.variantId, 'SELLABLE', delta);
  if (level === null) {
    if (!(await variantExists(tx, input.variantId))) {
      throw new AppError(404, 'NOT_FOUND', 'Variant not found');
    }
    throw new InventoryError('INSUFFICIENT_STOCK', 'Stock cannot go below zero', {
      variantId: input.variantId,
      requested: delta,
    });
  }
  await recordMovement(tx, {
    variantId: input.variantId,
    bucket: 'SELLABLE',
    qtyChange: delta,
    qtyAfter: level,
    reason: input.reason,
    actor: input.actor,
    note,
  });
  await writeAudit(tx, {
    actor: input.actor,
    action: 'variant.stock.adjust',
    entity: 'ProductVariant',
    entityId: input.variantId,
    before: { stockQty: level - delta },
    after: { stockQty: level, reason: input.reason, note },
    requestId: input.requestId ?? null,
  });
  return level;
}

/** A returned parcel arrives: units go to quarantine, not back on sale (PRD inventory rules). */
export async function receiveReturn(
  tx: Tx,
  input: { orderId: string; lines: readonly StockLine[]; actor: Actor },
): Promise<void> {
  for (const line of input.lines) {
    assertPositiveQty(line.qty);
    const level = await shiftBucket(tx, line.variantId, 'QUARANTINE', line.qty);
    if (level === null) throw new AppError(404, 'NOT_FOUND', 'Variant not found');
    await recordMovement(tx, {
      variantId: line.variantId,
      bucket: 'QUARANTINE',
      qtyChange: line.qty,
      qtyAfter: level,
      reason: 'RETURN_RECEIVED',
      actor: input.actor,
      orderId: input.orderId,
    });
  }
}

/**
 * An admin has inspected returned units: either restock them (sellable again) or write them off.
 */
export async function resolveQuarantine(
  tx: Tx,
  input: {
    variantId: string;
    qty: number;
    outcome: 'RESTOCK' | 'WRITE_OFF';
    note: string;
    actor: Actor;
    requestId?: string;
  },
): Promise<void> {
  assertPositiveQty(input.qty);
  const note = input.note.trim();
  if (input.outcome === 'WRITE_OFF' && note.length === 0) {
    throw new InventoryError('NOTE_REQUIRED', 'Writing off returned stock needs a note');
  }
  const quarantineLevel = await shiftBucket(tx, input.variantId, 'QUARANTINE', -input.qty);
  if (quarantineLevel === null) {
    throw new InventoryError(
      'INSUFFICIENT_QUARANTINE',
      'Not that many returned units are waiting for inspection',
      {
        variantId: input.variantId,
      },
    );
  }
  const reason: MovementReason =
    input.outcome === 'RESTOCK' ? 'RETURN_RESTOCKED' : 'RETURN_WRITTEN_OFF';
  await recordMovement(tx, {
    variantId: input.variantId,
    bucket: 'QUARANTINE',
    qtyChange: -input.qty,
    qtyAfter: quarantineLevel,
    reason,
    actor: input.actor,
    note: note || null,
  });

  let stockAfter: number | null = null;
  if (input.outcome === 'RESTOCK') {
    stockAfter = await shiftBucket(tx, input.variantId, 'SELLABLE', input.qty);
    if (stockAfter === null) throw new Error('Variant disappeared while restocking');
    await recordMovement(tx, {
      variantId: input.variantId,
      bucket: 'SELLABLE',
      qtyChange: input.qty,
      qtyAfter: stockAfter,
      reason,
      actor: input.actor,
      note: note || null,
    });
  }

  await writeAudit(tx, {
    actor: input.actor,
    action: input.outcome === 'RESTOCK' ? 'variant.return.restock' : 'variant.return.write_off',
    entity: 'ProductVariant',
    entityId: input.variantId,
    before: { quarantineQty: quarantineLevel + input.qty },
    after: {
      quarantineQty: quarantineLevel,
      stockQty: stockAfter,
      qty: input.qty,
      note: note || null,
    },
    requestId: input.requestId ?? null,
  });
}
