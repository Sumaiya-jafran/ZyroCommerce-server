/**
 * Runs queued jobs and timed housekeeping. Jobs are claimed with FOR UPDATE SKIP LOCKED, so any
 * number of workers can run side by side without taking the same job. A job whose worker died is
 * picked up again after LOCK_TIMEOUT. Failed jobs are retried with growing delays up to
 * maxAttempts; after that they stay in the table (completedAt null) and are logged as dead.
 */
import { reportError } from '../../lib/error-tracking.js';
import { randomUUID } from 'node:crypto';

import type { Logger } from '../../lib/logger.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { retryBookingJob } from '../courier/service.js';
import type { CourierRegistry } from '../courier/adapter.js';
import type { Mailer } from '../mail/mailer.js';
import { newOrderAlertEmail, orderConfirmationEmail } from '../mail/templates.js';
import { getSetting } from '../settings/service.js';
import type { OrderLinkCodec } from '../orders/identifiers.js';
import { retryDelayMs, safeErrorText, type JobPayloads, type JobType } from './queue.js';
import { autoCancelUnconfirmed, runHousekeeping } from './tasks.js';

const LOCK_TIMEOUT_MS = 10 * 60 * 1000;
const AUTO_CANCEL_EVERY_MS = 60 * 1000;
const HOUSEKEEPING_EVERY_MS = 60 * 60 * 1000;

export interface WorkerDeps {
  prisma: PrismaClient;
  mailer: Mailer;
  logger: Logger;
  links: OrderLinkCodec;
  webOrigin: string;
  /** Couriers for queued bookings. Without it, courier jobs fail and retry. */
  couriers?: CourierRegistry;
  now?: () => Date;
}

interface JobMeta {
  /** True on the last allowed try, so a handler can record a final failure. */
  lastAttempt: boolean;
}

type Handler<T extends JobType> = (payload: JobPayloads[T], meta: JobMeta) => Promise<void>;

interface ClaimedJob {
  id: string;
  type: string;
  payload: unknown;
  attempts: number;
  maxAttempts: number;
}

export class JobWorker {
  readonly #deps: WorkerDeps;
  readonly #id = `worker-${randomUUID().slice(0, 8)}`;
  readonly #now: () => Date;
  readonly #handlers: { [T in JobType]: Handler<T> };
  #lastAutoCancel = 0;
  #lastHousekeeping = 0;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<void> | null = null;

  constructor(deps: WorkerDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => new Date());
    this.#handlers = {
      'email.order_confirmation': (p) => this.#sendOrderConfirmation(p.orderId),
      'email.new_order_alert': (p) => this.#sendNewOrderAlert(p.orderId),
      'courier.book': (p, meta) => {
        if (!deps.couriers) return Promise.reject(new Error('No couriers configured'));
        return retryBookingJob(deps.prisma, deps.couriers, p.shipmentId, meta.lastAttempt);
      },
    };
  }

  /** Claims and runs up to `limit` due jobs. Returns how many ran (succeeded or failed). */
  async runDue(limit = 20): Promise<number> {
    const { prisma, logger } = this.#deps;
    const now = this.#now();
    const staleBefore = new Date(now.getTime() - LOCK_TIMEOUT_MS);
    const jobs = await prisma.$queryRaw<ClaimedJob[]>`
      UPDATE "Job" SET "lockedAt" = ${now}, "lockedBy" = ${this.#id}, "attempts" = "attempts" + 1
      WHERE "id" IN (
        SELECT "id" FROM "Job"
        WHERE "completedAt" IS NULL AND "runAt" <= ${now} AND "attempts" < "maxAttempts"
          AND ("lockedAt" IS NULL OR "lockedAt" < ${staleBefore})
        ORDER BY "runAt"
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED)
      RETURNING "id", "type", "payload", "attempts", "maxAttempts"`;

    for (const job of jobs) {
      try {
        const handler = this.#handlers[job.type as JobType] as Handler<JobType> | undefined;
        if (!handler) throw new Error(`No handler for job type ${job.type}`);
        await handler(job.payload as JobPayloads[JobType], {
          lastAttempt: job.attempts >= job.maxAttempts,
        });
        await prisma.job.update({
          where: { id: job.id },
          data: { completedAt: this.#now(), lockedAt: null, lockedBy: null, lastError: null },
        });
      } catch (error) {
        const dead = job.attempts >= job.maxAttempts;
        await prisma.job.update({
          where: { id: job.id },
          data: {
            lockedAt: null,
            lockedBy: null,
            lastError: safeErrorText(error),
            runAt: new Date(this.#now().getTime() + retryDelayMs(job.attempts)),
          },
        });
        // Job ids and types only: payloads stay out of the logs.
        logger[dead ? 'error' : 'warn'](
          { jobId: job.id, type: job.type, attempts: job.attempts, err: safeErrorText(error) },
          dead ? 'Job failed for the last time' : 'Job failed; will retry',
        );
        if (dead) reportError(error, { job: job.type });
      }
    }
    return jobs.length;
  }

  /** One pass: due jobs, plus the timed tasks when their interval has passed. */
  async tick(): Promise<void> {
    const { prisma, logger } = this.#deps;
    const now = this.#now();
    if (now.getTime() - this.#lastAutoCancel >= AUTO_CANCEL_EVERY_MS) {
      this.#lastAutoCancel = now.getTime();
      await autoCancelUnconfirmed(prisma, now, logger);
    }
    if (now.getTime() - this.#lastHousekeeping >= HOUSEKEEPING_EVERY_MS) {
      this.#lastHousekeeping = now.getTime();
      await runHousekeeping(prisma, now, logger);
    }
    while ((await this.runDue()) > 0) {
      // keep going while there is a backlog
    }
  }

  /** Polls every `intervalMs` until stop() is called. Errors are logged, never thrown. */
  start(intervalMs = 5_000): void {
    const loop = () => {
      this.#running = this.tick()
        .catch((error: unknown) => {
          this.#deps.logger.error({ err: error }, 'Worker tick failed');
          reportError(error, { job: 'tick' });
        })
        .finally(() => {
          this.#running = null;
          if (this.#timer !== null) this.#timer = setTimeout(loop, intervalMs);
        });
    };
    this.#timer = setTimeout(loop, 0);
    this.#deps.logger.info({ worker: this.#id }, 'Job worker started');
  }

  async stop(): Promise<void> {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running;
  }

  async #sendOrderConfirmation(orderId: string): Promise<void> {
    const { prisma, mailer, links, webOrigin } = this.#deps;
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: { orderBy: { id: 'asc' } } },
    });
    if (!order?.customerEmail) return; // nothing to send
    if (!(await getSetting(prisma, 'notifications.customerOrderEmail'))) return; // switched off
    const token = links.token(order.orderNumber);
    const url = `${webOrigin}/orders/track#${new URLSearchParams({ t: token }).toString()}`;
    await mailer.send(orderConfirmationEmail(order.customerEmail, order, url));
  }

  /** Tells the shop about a new storefront order: number, total and a link, no customer details. */
  async #sendNewOrderAlert(orderId: string): Promise<void> {
    const { prisma, mailer, webOrigin } = this.#deps;
    const to = await getSetting(prisma, 'notifications.newOrderEmail');
    if (!to) return;
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        orderNumber: true,
        total: true,
        district: true,
        items: { select: { qty: true } },
      },
    });
    if (!order) return;
    await mailer.send(
      newOrderAlertEmail(to, {
        orderNumber: order.orderNumber,
        total: order.total,
        district: order.district,
        itemCount: order.items.reduce((sum, i) => sum + i.qty, 0),
        url: `${webOrigin}/admin/orders/${order.id}`,
      }),
    );
  }
}
