/**
 * A stand-in courier for development and tests (A-20). It never makes a network call. Bookings
 * get a MOCK- consignment id; status updates arrive as signed webhooks like a real courier's,
 * so the whole flow can be tried before a courier is chosen (Q-03).
 */
import { randomBytes } from 'node:crypto';

import { z } from 'zod';

import {
  CourierUnavailableError,
  TRACKING_STATUSES,
  verifyHmacSignature,
  type BookingRequest,
  type BookingResult,
  type CourierAdapter,
  type TrackingUpdate,
} from './adapter.js';

export const MOCK_SIGNATURE_HEADER = 'x-mock-courier-signature';

const MockEvent = z.object({
  eventId: z.string().min(1).max(100),
  consignmentId: z.string().min(1).max(100),
  status: z.enum(TRACKING_STATUSES),
});

export class MockCourier implements CourierAdapter {
  readonly provider = 'MOCK' as const;
  readonly label = 'Test courier (mock)';
  /** Tests set this to act out a courier outage. */
  down = false;
  readonly booked: BookingRequest[] = [];

  constructor(private readonly webhookSecret: string) {}

  book(request: BookingRequest): Promise<BookingResult> {
    if (this.down) return Promise.reject(new CourierUnavailableError('Mock courier is down'));
    this.booked.push(request);
    const id = `MOCK-${randomBytes(5).toString('hex').toUpperCase()}`;
    return Promise.resolve({ consignmentId: id, trackingCode: id });
  }

  verifyWebhook(rawBody: Buffer, headers: Record<string, string | undefined>): boolean {
    return verifyHmacSignature(rawBody, headers[MOCK_SIGNATURE_HEADER], this.webhookSecret);
  }

  parseWebhook(body: unknown): TrackingUpdate | null {
    const parsed = MockEvent.safeParse(body);
    if (!parsed.success) return null;
    return { ...parsed.data, rawStatus: parsed.data.status };
  }

  trackingUrl(): string | null {
    return null;
  }
}
