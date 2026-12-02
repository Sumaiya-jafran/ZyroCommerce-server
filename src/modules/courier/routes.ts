import { randomUUID } from 'node:crypto';

import { Router } from 'express';
import { z } from 'zod';

import { requestId } from '../../http/client-ip.js';
import { rawBodyOf } from '../../http/raw-body.js';
import { defineRoute, type RouteRegistry } from '../../http/route.js';
import type { Logger } from '../../lib/logger.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { AppError } from '../../lib/errors.js';
import { access } from '../auth/gate.js';
import { TRACKING_STATUSES, type CourierRegistry } from './adapter.js';
import { COURIER_LABEL } from './labels.js';
import {
  addManualTracking,
  BULK_SHIP_MAX,
  bookShipment,
  bulkBookShipments,
  handleCourierWebhook,
  processTrackingUpdate,
} from './service.js';

const Id = z.uuid();
const Provider = z.enum(['MOCK', 'PATHAO', 'STEADFAST', 'REDX']);
/** Booking and tracking need both: the order permission and Manage couriers (PRD permissions). */
/** Real couriers the shop can work with (Q-03). Each stays listed, not connected, until its keys are set. */
const REAL_COURIERS = ['PATHAO', 'STEADFAST', 'REDX'] as const;
const SHIPPING = access.staff('ORDERS_UPDATE', 'COURIERS_MANAGE');

export function adminCourierRouter(
  registry: RouteRegistry,
  prisma: PrismaClient,
  couriers: CourierRegistry,
  logger: Logger,
): Router {
  const router = Router();
  const mount = '/admin';
  const tags = ['admin-shipping'];

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/couriers',
      access: access.staff('ORDERS_VIEW'),
      summary:
        'Every courier the shop can use, and whether it is connected (A-109). Pathao, Steadfast and RedX are always listed; one is connected only when its API keys are set on the server. Only connected couriers can be booked.',
      tags,
      response: z.object({
        items: z.array(
          z.object({
            provider: Provider,
            label: z.string(),
            canSimulate: z.boolean(),
            connected: z.boolean(),
          }),
        ),
      }),
    },
    () =>
      Promise.resolve({
        items: [...(couriers.has('MOCK') ? (['MOCK'] as const) : []), ...REAL_COURIERS].map(
          (provider) => ({
            provider,
            label: couriers.get(provider)?.label ?? COURIER_LABEL[provider],
            canSimulate: provider === 'MOCK',
            connected: couriers.has(provider),
          }),
        ),
      }),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/orders/:id/shipments',
      access: SHIPPING,
      summary:
        'Book the parcel with a courier (FR-12). If the courier cannot be reached the booking is queued and retried (queued true). If it refuses the parcel the booking is marked failed (failed true). Real couriers need courier mode live (409 COURIER_SANDBOX).',
      tags,
      params: z.object({ id: Id }),
      body: z.object({ courier: Provider }).strict(),
      response: z.object({ queued: z.boolean(), failed: z.boolean() }),
      successStatus: 201,
    },
    async ({ params, body }, { req, auth }) =>
      bookShipment(prisma, couriers, params.id, body.courier, auth.actor, logger, requestId(req)),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/orders/bulk-shipments',
      access: SHIPPING,
      summary:
        'Books up to 50 orders with one courier (R2-6). Each order is booked on its own, one after another; the result says what happened to each.',
      tags,
      body: z
        .object({ orderIds: z.array(Id).min(1).max(BULK_SHIP_MAX), courier: Provider })
        .strict(),
      response: z.object({
        results: z.array(
          z.object({
            orderId: Id,
            orderNumber: z.string().nullable(),
            /** BOOKED, QUEUED (courier unreachable, retried by the worker), REFUSED or ERROR. */
            outcome: z.enum(['BOOKED', 'QUEUED', 'REFUSED', 'ERROR']),
            code: z.string().nullable(),
            message: z.string().nullable(),
          }),
        ),
      }),
    },
    async ({ body }, { req, auth }) =>
      bulkBookShipments(
        prisma,
        couriers,
        [...new Set(body.orderIds)],
        body.courier,
        auth.actor,
        logger,
        requestId(req),
      ),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/orders/:id/shipments/manual',
      access: SHIPPING,
      summary:
        'Enter a tracking id by hand (the fallback when the courier API is down or another courier is used). Cancels queued bookings; marks the order shipped unless markShipped is false.',
      tags,
      params: z.object({ id: Id }),
      body: z
        .object({
          carrierName: z.string().trim().min(2).max(60),
          trackingCode: z.string().trim().min(3).max(60),
          markShipped: z.boolean().default(true),
        })
        .strict(),
      response: z.object({ ok: z.literal(true) }),
      successStatus: 201,
    },
    async ({ params, body }, { req, auth }) => {
      await addManualTracking(prisma, params.id, body, auth.actor, requestId(req));
      return { ok: true as const };
    },
  );

  if (couriers.has('MOCK')) {
    // Development only (never registered in production): act out what the courier would send.
    defineRoute(
      router,
      registry,
      mount,
      {
        method: 'post',
        path: '/shipments/:id/mock-event',
        access: SHIPPING,
        summary:
          'Test courier only: apply a courier status update to this shipment as if its webhook had arrived.',
        tags,
        params: z.object({ id: Id }),
        body: z.object({ status: z.enum(TRACKING_STATUSES) }).strict(),
        response: z.object({ outcome: z.enum(['processed', 'duplicate', 'ignored']) }),
      },
      async ({ params, body }) => {
        const shipment = await prisma.shipment.findUnique({
          where: { id: params.id },
          select: { courier: true, consignmentId: true, bookingStatus: true },
        });
        if (shipment?.courier !== 'MOCK' || !shipment.consignmentId) {
          throw new AppError(404, 'NOT_FOUND', 'No booked test-courier shipment with that id');
        }
        const outcome = await processTrackingUpdate(
          prisma,
          'MOCK',
          {
            eventId: `sim-${randomUUID()}`,
            consignmentId: shipment.consignmentId,
            status: body.status,
            rawStatus: body.status,
          },
          'simulated',
          logger,
        );
        return { outcome };
      },
    );
  }

  return router;
}

/** Courier callbacks. Public, checked by signature instead of a session. */
export function courierWebhookRouter(
  registry: RouteRegistry,
  prisma: PrismaClient,
  couriers: CourierRegistry,
  logger: Logger,
): Router {
  const router = Router();
  defineRoute(
    router,
    registry,
    '/webhooks',
    {
      method: 'post',
      path: '/courier/:provider',
      access: access.public,
      csrf: false,
      summary:
        'Status updates from a courier. Verified by signature, stored once per event id and processed once; repeats are answered 200 and change nothing.',
      tags: ['webhooks'],
      params: z.object({ provider: z.string().toUpperCase().pipe(Provider) }),
      body: z.unknown(),
      response: z.object({ outcome: z.enum(['processed', 'duplicate', 'ignored']) }),
    },
    async ({ params, body }, { req }) => {
      const adapter = couriers.get(params.provider);
      if (!adapter) throw new AppError(404, 'NOT_FOUND', 'Unknown courier');
      const headers: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        headers[key] = Array.isArray(value) ? value[0] : value;
      }
      const outcome = await handleCourierWebhook(
        prisma,
        adapter,
        { rawBody: rawBodyOf(req), headers, body },
        logger,
      );
      return { outcome };
    },
  );
  return router;
}
