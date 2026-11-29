/**
 * Housekeeping the worker runs on a timer. Each task is safe to run twice at once (for example
 * from two worker processes): every change is a compare-and-set or an idempotent delete.
 */
import { SYSTEM_ACTOR } from '../../domain/actor.js';
import { StatusTransitionError } from '../../domain/status-machines.js';
import type { Logger } from '../../lib/logger.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { purgeExpiredKeys } from '../checkout/service.js';
import { changeOrderStatus } from '../orders/status-service.js';
import { getSetting } from '../settings/service.js';

export const AUTO_CANCEL_REASON = 'Not confirmed in time (cancelled automatically)';
const HOUR_MS = 60 * 60 * 1000;

/**
 * A-19: COD orders that staff have not confirmed within the window (default 48 hours) are
 * cancelled and their stock released. ON_HOLD orders count only if they were never confirmed.
 */
export async function autoCancelUnconfirmed(
  prisma: PrismaClient,
  now: Date,
  logger: Logger,
  limit = 100,
): Promise<number> {
  const hours = await getSetting(prisma, 'orders.autoCancelHours');
  const cutoff = new Date(now.getTime() - hours * HOUR_MS);
  const due = await prisma.order.findMany({
    where: {
      paymentMethod: 'COD',
      status: { in: ['PENDING', 'ON_HOLD'] },
      confirmedAt: null,
      placedAt: { lte: cutoff },
    },
    select: { id: true, orderNumber: true },
    orderBy: { placedAt: 'asc' },
    take: limit,
  });
  let cancelled = 0;
  for (const order of due) {
    try {
      await prisma.$transaction((tx) =>
        changeOrderStatus(tx, {
          orderId: order.id,
          to: 'CANCELLED',
          actor: SYSTEM_ACTOR,
          cancelReason: AUTO_CANCEL_REASON,
          note: `No confirmation within ${String(hours)} hours`,
        }),
      );
      cancelled += 1;
    } catch (error) {
      // Staff changed it a moment ago: their change wins.
      if (error instanceof StatusTransitionError) continue;
      logger.error({ err: error, orderNumber: order.orderNumber }, 'Auto-cancel failed');
    }
  }
  if (cancelled > 0) logger.info({ cancelled }, 'Cancelled unconfirmed COD orders');
  return cancelled;
}

/** Deletes carts past their expiry (30 days after the last change, A-46). */
export async function purgeExpiredCarts(prisma: PrismaClient, now: Date): Promise<number> {
  const result = await prisma.cart.deleteMany({ where: { expiresAt: { lte: now } } });
  return result.count;
}

/** Finished jobs are kept 14 days for troubleshooting, then deleted. */
export async function purgeFinishedJobs(prisma: PrismaClient, now: Date): Promise<number> {
  const result = await prisma.job.deleteMany({
    where: { completedAt: { lte: new Date(now.getTime() - 14 * 24 * HOUR_MS) } },
  });
  return result.count;
}

export async function runHousekeeping(
  prisma: PrismaClient,
  now: Date,
  logger: Logger,
): Promise<void> {
  const [carts, keys, jobs] = await Promise.all([
    purgeExpiredCarts(prisma, now),
    purgeExpiredKeys(prisma, now),
    purgeFinishedJobs(prisma, now),
  ]);
  if (carts + keys + jobs > 0) logger.info({ carts, keys, jobs }, 'Housekeeping done');
}
