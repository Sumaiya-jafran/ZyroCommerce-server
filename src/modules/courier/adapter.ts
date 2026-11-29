/**
 * The shared courier interface (FR-12). Each courier (Pathao, Steadfast, RedX, Q-03) gets one
 * adapter; the rest of the code only talks to this interface. A real courier is only registered
 * when its credentials are supplied; otherwise no live courier API is called (A-20, A-89).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import type { CourierProvider } from '../../generated/prisma/enums.js';

/** Our own tracking statuses; adapters map the courier's values onto these. */
export const TRACKING_STATUSES = [
  'BOOKED',
  'PICKED_UP',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'DELIVERY_FAILED',
  'RETURNED',
  'CANCELLED',
  /** The courier reported something staff should look at (hold, partial delivery, unknown). */
  'NEEDS_ATTENTION',
] as const;
export type TrackingStatus = (typeof TRACKING_STATUSES)[number];

export interface BookingRequest {
  /** Our order number, sent as the merchant reference. */
  orderNumber: string;
  recipientName: string;
  recipientPhone: string;
  address: string;
  district: string;
  upazila: string;
  /** Cash the courier collects, in paisa. */
  codAmount: number;
  itemCount: number;
  note: string | null;
}

export interface BookingResult {
  consignmentId: string;
  trackingCode: string;
}

export interface TrackingUpdate {
  /** The courier's id for this event, used to ignore repeats. */
  eventId: string;
  consignmentId: string;
  status: TrackingStatus;
  rawStatus: string;
}

export class CourierUnavailableError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'CourierUnavailableError';
  }
}

/** The courier refused the booking (bad data, bad keys, duplicate). Retrying will not help. */
export class CourierRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CourierRejectedError';
  }
}

export interface CourierAdapter {
  readonly provider: CourierProvider;
  readonly label: string;
  /**
   * Books a parcel. Throws CourierUnavailableError when the courier cannot be reached (retried)
   * and CourierRejectedError when it refuses the parcel (not retried).
   */
  book(request: BookingRequest): Promise<BookingResult>;
  /** True when the callback really came from the courier. */
  verifyWebhook(rawBody: Buffer, headers: Record<string, string | undefined>): boolean;
  /** Reads a verified callback. Returns null for events we do not use. */
  parseWebhook(body: unknown): TrackingUpdate | null;
  /** Public tracking page for customers, if the courier has one. */
  trackingUrl(trackingCode: string): string | null;
}

/** HMAC-SHA256 of the raw body, hex, compared in constant time. */
export function verifyHmacSignature(
  rawBody: Buffer,
  signature: string | undefined,
  secret: string,
): boolean {
  if (!signature || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const given = Buffer.from(signature, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function signBody(rawBody: string | Buffer, secret: string): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

export type CourierRegistry = ReadonlyMap<CourierProvider, CourierAdapter>;
