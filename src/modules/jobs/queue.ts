/**
 * Postgres job queue (D-05). Jobs are written in the same transaction as the change that needs
 * them (an outbox), so an order email is never lost when the order commits and never sent when
 * it rolls back. Payloads hold ids only, never personal data or secrets.
 */
import type { PrismaClient, Tx } from '../../lib/prisma.js';

export const JOB_TYPES = [
  'email.order_confirmation',
  'email.new_order_alert',
  'courier.book',
] as const;
export type JobType = (typeof JOB_TYPES)[number];

export interface JobPayloads {
  'email.order_confirmation': { orderId: string };
  'email.new_order_alert': { orderId: string };
  'courier.book': { shipmentId: string };
}

export async function enqueueJob<T extends JobType>(
  db: Tx | PrismaClient,
  type: T,
  payload: JobPayloads[T],
  options: { runAt?: Date; maxAttempts?: number } = {},
): Promise<void> {
  await db.job.create({
    data: {
      type,
      payload,
      ...(options.runAt ? { runAt: options.runAt } : {}),
      ...(options.maxAttempts ? { maxAttempts: options.maxAttempts } : {}),
    },
  });
}

/** Wait before the next try: 1, 2, 4 … minutes, at most 6 hours. */
export function retryDelayMs(attempts: number): number {
  const minutes = 2 ** Math.max(0, attempts - 1);
  return Math.min(minutes, 360) * 60_000;
}

const EMAIL = /[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+/g;
const PHONE = /\+?\d[\d\s-]{8,}\d/g;

/** Error text safe to store on the job row: no email addresses or phone numbers, short. */
export function safeErrorText(error: unknown): string {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : 'Unknown error';
  return raw.replace(EMAIL, '[email]').replace(PHONE, '[number]').slice(0, 300);
}
