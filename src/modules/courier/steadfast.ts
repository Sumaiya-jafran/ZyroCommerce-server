/**
 * Steadfast Courier (Q-03, A-88). Built from Steadfast's own Laravel package
 * (github.com/steadfast-it/SteadFast-Laravel-Package, commit 6322bb0, 28 Nov 2026):
 * - API base https://portal.packzy.com/api/v1, headers Api-Key and Secret-Key, JSON.
 * - POST /create_order with invoice, recipient_name, recipient_phone, recipient_address,
 *   cod_amount (taka) and optional note / item_description; answers consignment.consignment_id
 *   and consignment.tracking_code.
 * - Webhooks carry "Authorization: Bearer <token>", where the token is one the merchant sets in
 *   the Steadfast panel. Parcel updates hold consignment_id, invoice, status, cod_amount and
 *   updated_at. Steadfast may send the same update more than once.
 *
 * Steadfast publishes no sandbox address, so this adapter is only registered when real
 * credentials are configured, and bookings also need Settings > courier mode = live (A-89).
 */
import { timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

import {
  CourierRejectedError,
  CourierUnavailableError,
  type BookingRequest,
  type BookingResult,
  type CourierAdapter,
  type TrackingStatus,
  type TrackingUpdate,
} from './adapter.js';

export const STEADFAST_DEFAULT_BASE_URL = 'https://portal.packzy.com/api/v1';

/**
 * Steadfast's delivery statuses mapped onto ours. Conservative on purpose (A-90): a status only
 * moves the order when its meaning is unambiguous. "pending" is not treated as picked up, and
 * partial deliveries, holds and unknown states are left for staff (NEEDS_ATTENTION).
 */
export const STEADFAST_STATUS_MAP: Readonly<Record<string, TrackingStatus>> = {
  in_review: 'BOOKED',
  pending: 'BOOKED',
  delivered_approval_pending: 'OUT_FOR_DELIVERY',
  delivered: 'DELIVERED',
  cancelled: 'DELIVERY_FAILED',
  cancelled_return_proccessing: 'DELIVERY_FAILED', // spelled this way by Steadfast
  cancelled_return_rider_assigned: 'DELIVERY_FAILED',
  cancelled_return_received: 'RETURNED',
};

const Booked = z.object({
  consignment: z.object({
    consignment_id: z.union([z.number().int(), z.string().min(1)]),
    tracking_code: z.string().min(1).max(100),
  }),
});

const ParcelUpdate = z.object({
  consignment_id: z.union([z.number().int(), z.string().min(1).max(100)]),
  status: z.string().min(1).max(100),
  updated_at: z.string().max(60).optional(),
});

export interface SteadfastOptions {
  apiKey: string;
  secretKey: string;
  webhookToken: string;
  baseUrl?: string;
  /** Tests pass a stand-in; production uses the global fetch. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Shortens to Steadfast's documented limits (it would cut them itself). */
function cut(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

export class SteadfastCourier implements CourierAdapter {
  readonly provider = 'STEADFAST' as const;
  readonly label = 'Steadfast';
  readonly #options: Required<Omit<SteadfastOptions, 'fetch'>> & { fetch: typeof fetch };

  constructor(options: SteadfastOptions) {
    this.#options = {
      baseUrl: STEADFAST_DEFAULT_BASE_URL,
      timeoutMs: 15_000,
      fetch: globalThis.fetch.bind(globalThis),
      ...options,
    };
    this.#options.baseUrl = this.#options.baseUrl.replace(/\/+$/, '');
  }

  /** The JSON body for POST /create_order. Exported shape is tested; it holds no secrets. */
  static orderBody(request: BookingRequest): Record<string, string | number> {
    const address = [request.address, request.upazila, request.district].join(', ');
    return {
      invoice: cut(request.orderNumber, 100),
      recipient_name: cut(request.recipientName, 100),
      recipient_phone: cut(request.recipientPhone.replace(/\D/g, ''), 40),
      recipient_address: cut(address, 490),
      // Steadfast takes taka; our money is paisa.
      cod_amount: request.codAmount / 100,
      item_description: `${request.itemCount} item${request.itemCount === 1 ? '' : 's'}`,
      ...(request.note ? { note: cut(request.note, 480) } : {}),
    };
  }

  async book(request: BookingRequest): Promise<BookingResult> {
    let response: Response;
    try {
      response = await this.#options.fetch(`${this.#options.baseUrl}/create_order`, {
        method: 'POST',
        headers: {
          'Api-Key': this.#options.apiKey,
          'Secret-Key': this.#options.secretKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(SteadfastCourier.orderBody(request)),
        signal: AbortSignal.timeout(this.#options.timeoutMs),
      });
    } catch (error) {
      throw new CourierUnavailableError('Steadfast could not be reached', error);
    }
    // Rate limits and server errors pass; retry later. Other 4xx answers are a refusal.
    if (response.status === 429 || response.status >= 500) {
      throw new CourierUnavailableError(`Steadfast answered ${response.status}`);
    }
    const json: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      // Only the status and field names: Steadfast's messages can repeat the customer's data.
      const fields =
        json && typeof json === 'object' && 'errors' in json && json.errors
          ? Object.keys(json.errors).slice(0, 10).join(', ')
          : '';
      throw new CourierRejectedError(
        `Steadfast refused the parcel (${response.status}${fields ? `: ${fields}` : ''})`,
      );
    }
    const parsed = Booked.safeParse(json);
    if (!parsed.success) throw new CourierRejectedError('Steadfast sent an unexpected answer');
    return {
      consignmentId: String(parsed.data.consignment.consignment_id),
      trackingCode: parsed.data.consignment.tracking_code,
    };
  }

  verifyWebhook(_rawBody: Buffer, headers: Record<string, string | undefined>): boolean {
    const given = Buffer.from(headers.authorization ?? '');
    const expected = Buffer.from(`Bearer ${this.#options.webhookToken}`);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  parseWebhook(body: unknown): TrackingUpdate | null {
    // Return-list and payout notices have no consignment status; they are not used yet.
    const parsed = ParcelUpdate.safeParse(body);
    if (!parsed.success) return null;
    const { status } = parsed.data;
    const consignmentId = String(parsed.data.consignment_id);
    const rawStatus = status.toLowerCase();
    return {
      // Steadfast sends no event id; the same parcel, status and time is the same event.
      eventId: cut(`${consignmentId}:${rawStatus}:${parsed.data.updated_at ?? ''}`, 200),
      consignmentId,
      status: STEADFAST_STATUS_MAP[rawStatus] ?? 'NEEDS_ATTENTION',
      rawStatus,
    };
  }

  trackingUrl(): string | null {
    // Steadfast's documentation names no customer tracking address, so none is invented.
    return null;
  }
}
